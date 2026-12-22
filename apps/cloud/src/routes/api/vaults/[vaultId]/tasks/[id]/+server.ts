/**
 * PATCH /api/vaults/:vaultId/tasks/:id — a Kanban card move.
 * `action`: take (claim), complete (done + outcome), reopen (back to open),
 * transition (to a workflow state; the move is recorded with the user's name).
 * Every action's `transition` event carries the signed-in user as `actor`.
 * Session-auth only: board mutations are human/UI actions.
 */
import { json } from "@sveltejs/kit";
import { taskMoveRequestSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const PATCH = guarded(async (event) => {
  // Wave M: card moves are writes — editor+ (viewers are read-only).
  const { vault, accessor, actor } = await requireVaultAccess(event, event.params.vaultId!, {
    sessionOnly: true,
    role: "editor",
  });
  const move = await parseBody(event, taskMoveRequestSchema);
  const id = event.params.id!;
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);

  if (move.action === "take") {
    const { task } = await client.takeTask({ id, takenBy: move.takenBy, actor });
    return json(task);
  }
  if (move.action === "complete") {
    const { task } = await client.completeTask({ id, outcome: move.outcome, actor });
    return json(task);
  }
  if (move.action === "transition") {
    // A drag between Status columns of a custom workflow (SPEC.md "Task workflows").
    const { task } = await client.transitionTask({
      id,
      to: move.to,
      ...(move.note !== undefined ? { note: move.note } : {}),
      ...(accessor ? { by: accessor } : {}),
      actor,
    });
    const { body: _body, ...meta } = task;
    return json(meta);
  }
  const { task } = await client.reopenTask({ id, actor });
  return json(task);
});
