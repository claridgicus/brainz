/**
 * Vault-scoped keys of a service vault (bearer `bzs_`; SPEC-CLOUD.md "Service
 * provisioning").
 *
 * - GET  (`vaults:read-meta`) — the vault's `bz_` keys, metadata only.
 * - POST (`keys:mint`) `{role: viewer|editor, label}` — mint a `bz_` key bound
 *   to exactly this vault. The plaintext appears ONLY in this response. A
 *   `viewer` key gets the read tools only. Refused (409) while archived.
 */
import { json } from "@sveltejs/kit";
import { serviceVaultKeyCreateRequestSchema } from "@brainz/contracts";
import { eq } from "drizzle-orm";
import { generateApiKey, hashApiKey, keyPrefixOf } from "#lib/server/api-keys.ts";
import { HttpError, parseBody } from "#lib/server/api-util.ts";
import { schema } from "#lib/server/db.ts";
import { requireServiceVault, serviceRoute, serviceVaultKeyToWire } from "#lib/server/service-keys.ts";

export const GET = serviceRoute("keys.list", "vaults:read-meta", async (call, event) => {
  const vault = await requireServiceVault(call, event.params.vaultId!);
  const keys = await call.db
    .select()
    .from(schema.apiKey)
    .where(eq(schema.apiKey.vaultId, vault.id))
    .orderBy(schema.apiKey.createdAt);
  return json({ keys: keys.map(serviceVaultKeyToWire) });
});

export const POST = serviceRoute("keys.mint", "keys:mint", async (call, event) => {
  const vault = await requireServiceVault(call, event.params.vaultId!);
  const body = await parseBody(event, serviceVaultKeyCreateRequestSchema);
  if (vault.archivedAt) throw new HttpError(409, "this vault is archived; unarchive it to mint keys");
  const key = generateApiKey();
  const row: typeof schema.apiKey.$inferSelect = {
    id: crypto.randomUUID(),
    vaultId: vault.id,
    name: body.label,
    keyHash: await hashApiKey(key),
    keyPrefix: keyPrefixOf(key),
    createdAt: new Date(),
    lastUsedAt: null,
    role: body.role,
    mintedBy: call.key.id,
  };
  await call.db.insert(schema.apiKey).values(row);
  call.apiKeyId = row.id;
  return json({ ...serviceVaultKeyToWire(row), key }, { status: 201 });
});
