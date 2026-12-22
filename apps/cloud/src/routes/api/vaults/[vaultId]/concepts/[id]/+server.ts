/**
 * GET/PUT/DELETE /api/vaults/:vaultId/concepts/:id.
 * GET: any member (viewer+) or bearer key; PUT/DELETE: editor+ (Wave M).
 */
import { json } from "@sveltejs/kit";
import { conceptUpsertRequestSchema } from "@brainz/contracts";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { guardNotes, vaultClient } from "#lib/server/vault-client.ts";
import { CLOUD_BASE_COMMIT_UNSUPPORTED } from "#lib/server/mcp.ts";

export const GET = guarded(async (event) => {
  const { vault, accessor } = await requireVaultAccess(event, event.params.vaultId!);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  // Opening a concept (the UI panel, a bearer-key read) records an access
  // (SPEC.md "Last accessed"); the response carries the one before it.
  const { concept } = await client.getConcept(event.params.id!, { accessedBy: accessor });
  if (!concept) throw new HttpError(404, `no concept with id "${event.params.id}"`);
  // apiConceptSchema is strict: meta + timestamps + body (no neighbors/filePath).
  const { neighbors: _neighbors, ...wire } = concept;
  return json(wire);
});

export const PUT = guarded(async (event) => {
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const input = await parseBody(event, conceptUpsertRequestSchema);
  if (input.baseCommit !== undefined) throw new HttpError(400, CLOUD_BASE_COMMIT_UNSUPPORTED);
  if (input.id !== undefined && input.id !== event.params.id) {
    throw new HttpError(400, "body id does not match the URL");
  }
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { concept, ...notes } = await client.upsertConcept({ ...input, id: event.params.id! }, { actor });
  // The orphan guard's notes ride along (conceptUpsertResponseSchema).
  return json({ ...concept, ...guardNotes(notes) });
});

export const DELETE = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  // ?reparentTo=<id>: link the neighbours this delete would orphan to that concept (SPEC.md "Orphan guard").
  const reparentTo = event.url.searchParams.get("reparentTo") ?? undefined;
  const { deleted } = await client.deleteConcept(event.params.id!, reparentTo ? { reparentTo } : {});
  if (!deleted) throw new HttpError(404, `no concept with id "${event.params.id}"`);
  return new Response(null, { status: 204 });
});
