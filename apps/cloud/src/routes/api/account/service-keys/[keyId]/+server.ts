/**
 * DELETE /api/account/service-keys/:keyId[?mintedKeys=revoke] — revoke one of
 * the signed-in account's service keys (session only). Soft: the row keeps its
 * audit trail and authenticates nothing from now on. The vault keys it minted
 * keep working unless `mintedKeys=revoke`, which deletes them in the same
 * transaction. Another account's key is a 404. Idempotent: on a key revoked
 * earlier, `mintedKeys=revoke` still deletes what it left behind.
 */
import { serviceKeyRevokeQuerySchema } from "@brainz/contracts";
import { and, eq, isNull } from "drizzle-orm";
import { guarded, HttpError, parseQuery, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const DELETE = guarded(async (event) => {
  const user = requireUser(event);
  const { mintedKeys } = parseQuery(event, serviceKeyRevokeQuerySchema);
  const db = createDb(requirePlatform(event).env.DB);
  const keyId = event.params.keyId!;
  const where = and(eq(schema.serviceKey.id, keyId), eq(schema.serviceKey.userId, user.id));
  const rows = await db.select({ id: schema.serviceKey.id }).from(schema.serviceKey).where(where).limit(1);
  if (rows.length === 0) throw new HttpError(404, "key not found");
  const revoke = db
    .update(schema.serviceKey)
    .set({ revokedAt: new Date() })
    .where(and(where, isNull(schema.serviceKey.revokedAt)));
  if (mintedKeys === "revoke") {
    // One batch = one transaction; a mint in flight re-checks the key in its
    // own insert, so none can slip in after the delete.
    await db.batch([revoke, db.delete(schema.apiKey).where(eq(schema.apiKey.mintedBy, keyId))]);
  } else {
    await revoke;
  }
  return new Response(null, { status: 204 });
});
