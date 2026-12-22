/**
 * GET /api/vaults/:vaultId/task-events — the task event feed (SPEC.md "Task
 * event feed", SPEC-CLOUD.md "Task event feed"). A read: session or bearer,
 * viewers allowed. `since` is an opaque cursor from a previous response
 * (`now` = the head), `limit` 1-500, `tags` comma-separated, `epic` a
 * container id. Unknown epic ⇒ 404, bad query ⇒ 400.
 */
import { json } from "@sveltejs/kit";
import { taskEventsQuerySchema } from "@brainz/contracts";
import { guarded, parseQuery, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const query = parseQuery(event, taskEventsQuerySchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.taskFeed(query));
});
