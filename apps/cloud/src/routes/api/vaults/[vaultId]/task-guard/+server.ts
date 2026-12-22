/**
 * GET/PATCH /api/vaults/:vaultId/task-guard — the vault's create_task guard
 * settings (similarity on/off, lexical and semantic thresholds).
 * GET: any member (viewer+) or bearer key. PATCH: editor+ (taskGuardPatchSchema;
 * thresholds are bounded). See SPEC-CLOUD "create_task guard".
 */
import { json } from "@sveltejs/kit";
import { taskGuardPatchSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).taskGuard());
});

export const PATCH = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const patch = await parseBody(event, taskGuardPatchSchema);
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).configureTaskGuard(patch));
});
