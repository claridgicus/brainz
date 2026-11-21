import { createApi } from "$lib/api";
import type { PageServerLoad } from "./$types";

/** What a dashboard vault card shows beyond the vault itself. */
export interface VaultCardStats {
  concepts: number;
  edges: number;
  /** concept count per type, for the type-share strip */
  byType: Record<string, number>;
  /** distinct `takenBy` labels of taken tasks: the agent lanes live in this vault */
  lanes: string[];
}

export const load: PageServerLoad = async ({ fetch }) => {
  const api = createApi(fetch);
  const vaults = await api.listVaults();
  // Per-vault counts for the cards. Best-effort: a failing stats or task call
  // must not break the dashboard, so a vault falls back to zeros / no lanes.
  const rows = await Promise.all(
    vaults.map(async (v) => {
      const [stats, taken] = await Promise.all([
        api.stats(v.id).catch(() => null),
        api.listTasks(v.id, { taskStatus: "taken" }).catch(() => []),
      ]);
      const lanes = [...new Set(taken.map((t) => t.takenBy).filter((x): x is string => !!x))].sort();
      const card: VaultCardStats = {
        concepts: stats?.concepts ?? 0,
        edges: stats?.edges ?? 0,
        byType: stats?.byType ?? {},
        lanes,
      };
      return [v.id, stats?.openTasks ?? 0, card] as const;
    }),
  );
  const openTasks = Object.fromEntries(rows.map(([id, open]) => [id, open]));
  const cards = Object.fromEntries(rows.map(([id, , card]) => [id, card]));
  return { vaults, openTasks, cards };
};
