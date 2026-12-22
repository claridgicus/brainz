/**
 * GET/POST /api/vaults/:vaultId/types — the per-vault concept-type registry.
 * GET: list all types (built-in + custom) — any member (viewer+) or bearer key.
 * POST: create a custom type — editor+ (viewers are read-only). Key is slugified
 * server-side; a custom type immediately appears in the graph palette/chips/LOD.
 * An optional `schema` ({fields, body?}) makes it a typed type (SPEC.md "Typed
 * concept schemas"); an invalid schema is 422 with fieldErrors.
 */
import { json } from "@sveltejs/kit";
import { conceptTypeCreateRequestSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.listTypes());
});

export const POST = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const input = await parseBody(event, conceptTypeCreateRequestSchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { type, violations } = await client.createType(input);
  return json({ ...type, ...(violations ? { violations } : {}) }, { status: 201 });
});
