/**
 * GET/POST /api/vaults/:vaultId/concepts — list (tool-compact metas) and
 * create. Reads: any member (viewer+) or bearer key; writes: editor+ (Wave M
 * role gates — viewers are read-only).
 */
import { json } from "@sveltejs/kit";
import { conceptUpsertRequestSchema } from "@brainz/contracts";
import { showsDone } from "@brainz/engine";
import { guarded, parseBody, parseQuery, requirePlatform } from "$lib/server/api-util";
import { listQuerySchema } from "$lib/server/concept-list-query";
import { requireVaultAccess } from "$lib/server/vault-access";
import { guardNotes, vaultClient } from "$lib/server/vault-client";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const { includeDone, ...filter } = parseQuery(event, listQuerySchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  // Done tasks are hidden unless asked for (includeDone, or taskStatus "done").
  return json(await client.list({ ...filter, hideDone: !showsDone({ includeDone, taskStatus: filter.taskStatus }) }));
});

export const POST = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const input = await parseBody(event, conceptUpsertRequestSchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { concept, ...notes } = await client.upsertConcept(input);
  // The orphan guard's notes ride along (conceptUpsertResponseSchema).
  return json({ ...concept, ...guardNotes(notes) }, { status: 201 });
});
