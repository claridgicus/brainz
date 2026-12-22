import type { ConceptTypeEntry } from "@brainz/contracts";
import { createApi } from "#lib/api.ts";
import type { PageServerLoad } from "./$types";

/** What a dashboard vault card shows beyond the vault itself. */
export interface VaultCardStats {
  /** false when the stats call failed: the card says so instead of showing zeros */
  available: boolean;
  concepts: number;
  edges: number;
  openTasks: number;
  /** concept count per type, for the type-share strip */
  byType: Record<string, number>;
  /** the vault's type registry, so the strip paints with the vault's own colours */
  types: ConceptTypeEntry[] | null;
  /** distinct `takenBy` labels of fresh (not stale) claims: the agent lanes live now */
  lanes: string[];
}

export const load: PageServerLoad = async ({ fetch }) => {
  const api = createApi(fetch);
  const vaults = await api.listVaults();
  // Per-vault counts for the cards. Each call is best-effort: a failure never
  // breaks the dashboard, and a failed stats call marks the card unavailable.
  const rows = await Promise.all(
    vaults.map(async (v) => {
      const [stats, taken, types] = await Promise.all([
        api.stats(v.id).catch(() => null),
        api.listTasks(v.id, { taskStatus: "taken" }).catch(() => []),
        api.listTypes(v.id).catch(() => null),
      ]);
      const lanes = [
        ...new Set(taken.filter((t) => t.staleClaim !== true).map((t) => t.takenBy).filter((x): x is string => !!x)),
      ].sort();
      const card: VaultCardStats = {
        available: stats !== null,
        concepts: stats?.concepts ?? 0,
        edges: stats?.edges ?? 0,
        openTasks: stats?.openTasks ?? 0,
        byType: stats?.byType ?? {},
        types,
        lanes,
      };
      return [v.id, card] as const;
    }),
  );
  const cards: Record<string, VaultCardStats> = Object.fromEntries(rows);
  const openTasks: Record<string, number> = Object.fromEntries(rows.map(([id, c]) => [id, c.openTasks]));
  return { vaults, openTasks, cards };
};
