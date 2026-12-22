/**
 * GET /api/vaults/:vaultId/types/:key/violations — the concepts of a type that
 * fail its current typed-field schema (SPEC.md "Typed concept schemas"):
 * reported, never changed; their next write has to satisfy the schema. Any
 * member (viewer+) or bearer key. Unknown type ⇒ 404; a schemaless type ⇒
 * `{count: 0, violations: [], schemaVersion: null}`.
 */
import { json } from "@sveltejs/kit";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.typeViolations(event.params.key!));
});
