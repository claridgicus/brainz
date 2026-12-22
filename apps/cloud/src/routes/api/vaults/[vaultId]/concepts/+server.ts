/**
 * GET/POST /api/vaults/:vaultId/concepts — list (tool-compact metas) and
 * create. Reads: any member (viewer+) or bearer key; writes: editor+ (Wave M
 * role gates — viewers are read-only).
 */
import { json } from "@sveltejs/kit";
import { conceptUpsertRequestSchema } from "@brainz/contracts";
import { showsDone } from "@brainz/engine";
import { HttpError, guarded, parseBody, parseQuery, requirePlatform } from "#lib/server/api-util.ts";
import { listQuerySchema } from "#lib/server/concept-list-query.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { guardNotes, vaultClient } from "#lib/server/vault-client.ts";
import { CLOUD_BASE_COMMIT_UNSUPPORTED } from "#lib/server/mcp.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const { includeDone, ...filter } = parseQuery(event, listQuerySchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  // Done tasks are hidden unless asked for (includeDone, or taskStatus "done").
  return json(await client.list({ ...filter, hideDone: !showsDone({ includeDone, taskStatus: filter.taskStatus }) }));
});

export const POST = guarded(async (event) => {
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const input = await parseBody(event, conceptUpsertRequestSchema);
  if (input.baseCommit !== undefined) throw new HttpError(400, CLOUD_BASE_COMMIT_UNSUPPORTED);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { concept, ...notes } = await client.upsertConcept(input, { actor });
  // The orphan guard's notes ride along (conceptUpsertResponseSchema).
  return json({ ...concept, ...guardNotes(notes) }, { status: 201 });
});
