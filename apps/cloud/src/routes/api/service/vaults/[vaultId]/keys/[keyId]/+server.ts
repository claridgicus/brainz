/**
 * DELETE /api/service/vaults/:vaultId/keys/:keyId (bearer `bzs_`, `keys:mint`)
 * — revoke a `bz_` key this service key minted (`api_key.minted_by`), or one a
 * since REVOKED service key of the same account minted, so a replacement key
 * can clean up after the one it replaces. A key of another vault is a 404,
 * like a missing one; a key the owner made in the dashboard, or another
 * active service key minted, is a 403 (revoke it from the dashboard, with the
 * owner's session).
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { HttpError } from "#lib/server/api-util.ts";
import { schema } from "#lib/server/db.ts";
import { requireServiceVault, serviceRoute, type ServiceCall } from "#lib/server/service-keys.ts";

export const DELETE = serviceRoute("keys.revoke", "keys:mint", async (call, event) => {
  const vault = await requireServiceVault(call, event.params.vaultId!);
  const where = and(eq(schema.apiKey.id, event.params.keyId!), eq(schema.apiKey.vaultId, vault.id));
  const rows = await call.db
    .select({ id: schema.apiKey.id, mintedBy: schema.apiKey.mintedBy })
    .from(schema.apiKey)
    .where(where)
    .limit(1);
  if (rows.length === 0) throw new HttpError(404, "key not found");
  call.apiKeyId = rows[0].id;
  const { mintedBy } = rows[0];
  if (mintedBy !== call.key.id && !(await isRevokedSibling(call, mintedBy))) {
    throw new HttpError(
      403,
      "forbidden: a service key may only revoke keys it minted, or keys a revoked service key of the account minted; revoke this one from the dashboard",
    );
  }
  await call.db.delete(schema.apiKey).where(where);
  return new Response(null, { status: 204 });
});

/** Was the key minted by a service key of the same account that is now revoked? Revocation is final, so the answer can't go stale. */
async function isRevokedSibling(call: ServiceCall, mintedBy: string | null): Promise<boolean> {
  if (mintedBy === null) return false;
  const rows = await call.db
    .select({ id: schema.serviceKey.id })
    .from(schema.serviceKey)
    .where(
      and(
        eq(schema.serviceKey.id, mintedBy),
        eq(schema.serviceKey.userId, call.userId),
        isNotNull(schema.serviceKey.revokedAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
