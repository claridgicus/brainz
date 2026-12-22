/**
 * GET /api/vaults/:vaultId/icon — the project's favicon for the graph's
 * centre node (decision-vault-core-favicon-or-name). Any member (or the
 * vault's bearer key). Fetched from the vault's `website` and cached in D1
 * (#lib/server/vault-icon); 404 without a website or a usable icon, and the
 * centre then shows the vault name. Served inert (CSP sandbox, nosniff).
 */
import { guarded, HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { createDb } from "#lib/server/db.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { iconHeaders, vaultIcon } from "#lib/server/vault-icon.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const db = createDb(requirePlatform(event).env.DB);
  const icon = await vaultIcon(db, vault);
  if (!icon) throw new HttpError(404, "no project icon");
  return new Response(icon.bytes, { headers: iconHeaders(icon) });
});
