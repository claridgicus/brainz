/**
 * PUT|DELETE /api/vaults/:vaultId/tasks/:id/lane — a task's orchestration lane
 * (SPEC.md "Orchestration protocol", SPEC-CLOUD.md "Task event feed").
 * PUT merges `{lane?, state?}` into the lane (set_lane), DELETE clears it and
 * the job-* tags (clear_lane). Editor+; session or bearer (runners hold API
 * keys). Both answer `{task}`. Unknown id ⇒ 404, not a task ⇒ 400.
 */
import { json } from "@sveltejs/kit";
import { setLaneBodySchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const PUT = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const body = await parseBody(event, setLaneBodySchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { task } = await client.setLane({ id: event.params.id!, lane: body.lane, state: body.state });
  const { body: _body, ...meta } = task;
  return json({ task: meta });
});

export const DELETE = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { task } = await client.clearLane({ id: event.params.id! });
  const { body: _body, ...meta } = task;
  return json({ task: meta });
});
