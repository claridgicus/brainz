/**
 * GET/POST /api/vaults/:vaultId/tasks — list task concepts and create a task.
 * POST runs the create_task guard (SPEC.md "create_task guard"): 201 created
 * or forced, 200 merged (duplicateOf), 409 with the conflict (exists | similar).
 */
import { json } from "@sveltejs/kit";
import { taskCreateRequestSchema, tasksQuerySchema } from "@brainz/contracts";
import { createTaskResultFields } from "@brainz/engine";
import { guarded, HttpError, parseBody, parseQuery, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const { taskStatus, state, domain, includeDone } = parseQuery(event, tasksQuerySchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  // No taskStatus or state: open and taken, plus done only with includeDone (SPEC.md "Done tasks are hidden").
  return json(await client.listTasks({ taskStatus, state, domain, includeDone: includeDone === true }));
});

export const POST = guarded(async (event) => {
  // Board mutations are session-auth (creating work is a human/UI action);
  // Wave M: task creation is a write — editor+ (viewers are read-only).
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, {
    sessionOnly: true,
    role: "editor",
  });
  const input = await parseBody(event, taskCreateRequestSchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const outcome = await client.createTask(input, { actor });
  if (!outcome.ok) {
    if ("conflict" in outcome) return json(outcome.conflict, { status: 409 });
    // The task type's schema refused the fields/body (SPEC.md "Typed concept schemas").
    if ("fields" in outcome) return json(outcome.fields, { status: 422 });
    throw new HttpError(outcome.status, outcome.invalid);
  }
  return json(
    {
      ...outcome.task,
      ...createTaskResultFields(outcome),
    },
    { status: outcome.resolution === "merged" ? 200 : 201 },
  );
});
