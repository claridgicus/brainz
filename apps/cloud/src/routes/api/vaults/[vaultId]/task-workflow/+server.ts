/**
 * GET/PUT/DELETE /api/vaults/:vaultId/task-workflow — the vault's task workflow
 * (SPEC.md "Task workflows"): its states, each in an open/taken/done bucket,
 * and the moves allowed between them. GET: any member (viewer+) or bearer key.
 * PUT (taskWorkflowSchema body; an invalid workflow ⇒ 400 `{error,
 * fieldErrors}`) and DELETE (back to open/taken/done): editor+. All answer
 * `{workflow, isDefault}`. The transitions a change causes record the caller as `actor`.
 */
import { json } from "@sveltejs/kit";
import { taskWorkflowSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).taskWorkflow());
});

export const PUT = guarded(async (event) => {
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const workflow = await parseBody(event, taskWorkflowSchema);
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).configureTaskWorkflow(workflow, { actor }));
});

export const DELETE = guarded(async (event) => {
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).configureTaskWorkflow(null, { actor }));
});
