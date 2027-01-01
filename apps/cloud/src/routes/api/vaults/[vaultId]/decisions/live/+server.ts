/**
 * GET /api/vaults/:vaultId/decisions/live — a WebSocket that says "changed"
 * when the vault's pending decision requests change (SPEC-CLOUD.md "Decision
 * inbox"). It carries no content: the page refetches through the normal access
 * checks. Session only, editor+, and same-origin only, because browsers send
 * cookies on cross-site WebSocket requests.
 */
import { guarded, HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { openLiveSocket } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  if (event.request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "expected a WebSocket");
  if (event.request.headers.get("origin") !== event.url.origin) throw new HttpError(403, "cross-origin WebSocket refused");
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor", sessionOnly: true });
  return openLiveSocket(requirePlatform(event).env.VAULT_DO, vault.id, actor);
});
