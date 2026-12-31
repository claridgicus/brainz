/**
 * GET /api/vaults/:vaultId/decisions/:id — one decision request and its note
 * body (get_decision; SPEC.md "Decision requests"). Viewer+; session or
 * bearer. Anything but a decision request ⇒ 404.
 */
import { json } from "@sveltejs/kit";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.getDecision({ id: event.params.id! }));
});
