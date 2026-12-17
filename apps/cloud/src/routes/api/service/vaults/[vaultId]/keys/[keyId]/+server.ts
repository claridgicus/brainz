/**
 * DELETE /api/service/vaults/:vaultId/keys/:keyId (bearer `bzs_`, `keys:mint`)
 * — revoke one of a service vault's `bz_` keys. A key of another vault is a
 * 404, like a missing one.
 */
import { and, eq } from "drizzle-orm";
import { HttpError } from "$lib/server/api-util";
import { schema } from "$lib/server/db";
import { requireServiceVault, serviceRoute } from "$lib/server/service-keys";

export const DELETE = serviceRoute("keys.revoke", "keys:mint", async (call, event) => {
  const vault = await requireServiceVault(call, event.params.vaultId!);
  const where = and(eq(schema.apiKey.id, event.params.keyId!), eq(schema.apiKey.vaultId, vault.id));
  const rows = await call.db.select({ id: schema.apiKey.id }).from(schema.apiKey).where(where).limit(1);
  if (rows.length === 0) throw new HttpError(404, "key not found");
  call.apiKeyId = rows[0].id;
  await call.db.delete(schema.apiKey).where(where);
  return new Response(null, { status: 204 });
});
