/**
 * GET /api/vaults/:vaultId/tasks/:id/decisions — the decisions and
 * constraints a task inherits from itself and its ancestors, with the ones
 * new since it was taken or last acknowledged (SPEC.md "Decision flow",
 * SPEC-CLOUD.md "Decision flow"). Any vault role. Unknown id ⇒ 404, not a
 * task ⇒ 400.
 */
import { json } from "@sveltejs/kit";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.taskDecisions({ id: event.params.id! }));
});
