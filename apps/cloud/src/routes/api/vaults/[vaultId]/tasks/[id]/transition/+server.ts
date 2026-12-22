/**
 * POST /api/vaults/:vaultId/tasks/:id/transition — move a task to another
 * state of the vault's workflow (SPEC.md "Task workflows", transition_task).
 * Body `{to, note?, by?}`; `by` is an advisory label that defaults to the
 * caller (the user's name or the API key's name). The event's `actor` is
 * always the authenticated caller (`user:<id>` / `key:<id>`), never taken from
 * the body, so a move can't be pinned on someone else. Editor+; session or bearer (runners and integrations hold
 * API keys). Answers `{task, from, to}`. A move the workflow doesn't allow ⇒
 * 409 `{error, from, to, allowed}`; unknown id ⇒ 404, not a task ⇒ 400.
 */
import { json } from "@sveltejs/kit";
import { transitionTaskBodySchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const POST = guarded(async (event) => {
  const { vault, accessor, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const body = await parseBody(event, transitionTaskBodySchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const by = body.by?.trim() || accessor;
  const { task, from, to } = await client.transitionTask({
    id: event.params.id!,
    to: body.to,
    ...(body.note !== undefined ? { note: body.note } : {}),
    ...(by ? { by } : {}),
    actor,
  });
  const { body: _body, ...meta } = task;
  return json({ task: meta, from, to });
});
