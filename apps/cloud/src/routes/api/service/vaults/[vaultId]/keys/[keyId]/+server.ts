/**
 * DELETE /api/service/vaults/:vaultId/keys/:keyId (bearer `bzs_`, `keys:mint`)
 * — revoke a `bz_` key this service key minted (`api_key.minted_by`). A key
 * of another vault is a 404, like a missing one; a key the owner made in the
 * dashboard, or another service key minted, is a 403 (revoke it from the
 * dashboard, with the owner's session).
 */
import { and, eq } from "drizzle-orm";
import { HttpError } from "#lib/server/api-util.ts";
import { schema } from "#lib/server/db.ts";
import { requireServiceVault, serviceRoute } from "#lib/server/service-keys.ts";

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
  if (rows[0].mintedBy !== call.key.id) {
    throw new HttpError(403, "forbidden: a service key may only revoke keys it minted; revoke this one from the dashboard");
  }
  await call.db.delete(schema.apiKey).where(and(where, eq(schema.apiKey.mintedBy, call.key.id)));
  return new Response(null, { status: 204 });
});
