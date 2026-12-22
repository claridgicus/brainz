/**
 * DELETE /api/account/service-keys/:keyId — revoke one of the signed-in
 * account's service keys (session only). Soft: the row keeps its audit trail
 * and authenticates nothing from now on. Vault keys it minted keep working
 * (revoke those per vault). Another account's key is a 404. Idempotent.
 */
import { and, eq } from "drizzle-orm";
import { guarded, HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const DELETE = guarded(async (event) => {
  const user = requireUser(event);
  const db = createDb(requirePlatform(event).env.DB);
  const where = and(eq(schema.serviceKey.id, event.params.keyId!), eq(schema.serviceKey.userId, user.id));
  const rows = await db.select({ revokedAt: schema.serviceKey.revokedAt }).from(schema.serviceKey).where(where).limit(1);
  if (rows.length === 0) throw new HttpError(404, "key not found");
  if (!rows[0].revokedAt) await db.update(schema.serviceKey).set({ revokedAt: new Date() }).where(where);
  return new Response(null, { status: 204 });
});
