/**
 * Vault-scoped keys of a service vault (bearer `bzs_`; SPEC-CLOUD.md "Service
 * provisioning").
 *
 * - GET  (`vaults:read-meta`) — the vault's `bz_` keys, metadata only.
 * - POST (`keys:mint`) `{role: viewer|editor, label}` — mint a `bz_` key bound
 *   to exactly this vault. The plaintext appears ONLY in this response. A
 *   `viewer` key gets the read tools only. Refused (409) while archived. The
 *   insert re-checks that the service key is still active, its account still
 *   owns the vault, and the vault was neither archived nor renamed (maybe out
 *   of the key's prefix), so a mint in flight can't outlive "revoke its vault
 *   keys too" or the account's removal.
 */
import { json } from "@sveltejs/kit";
import { serviceVaultKeyCreateRequestSchema } from "@brainz/contracts";
import { and, eq, isNull } from "drizzle-orm";
import { generateApiKey, hashApiKey, keyPrefixOf } from "#lib/server/api-keys.ts";
import { HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { schema } from "#lib/server/db.ts";
import { requireServiceVault, serviceRoute, serviceVaultKeyToWire } from "#lib/server/service-keys.ts";

const ARCHIVED_MESSAGE = "this vault is archived; unarchive it to mint keys";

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
  if (vault.archivedAt) throw new HttpError(409, ARCHIVED_MESSAGE);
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
    createdBy: null, // its minter is the service key's account
  };
  const saved = await requirePlatform(event)
    .env.DB.prepare(
      `INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, role, minted_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM service_key WHERE id = ? AND revoked_at IS NULL)
          AND EXISTS (SELECT 1 FROM vault_member WHERE vault_id = ? AND user_id = ? AND role = 'owner')
          AND EXISTS (SELECT 1 FROM vault WHERE id = ? AND slug = ? AND archived_at IS NULL)
       RETURNING id`,
    )
    .bind(row.id, row.vaultId, row.name, row.keyHash, row.keyPrefix, row.createdAt.getTime(), row.role, row.mintedBy, call.key.id, vault.id, call.userId, vault.id, vault.slug)
    .first();
  if (!saved) {
    const now = await requireServiceVault(call, vault.id); // 404 when it may no longer manage the vault
    if (now.archivedAt) throw new HttpError(409, ARCHIVED_MESSAGE);
    const [active] = await call.db
      .select({ id: schema.serviceKey.id })
      .from(schema.serviceKey)
      .where(and(eq(schema.serviceKey.id, call.key.id), isNull(schema.serviceKey.revokedAt)));
    if (!active) throw new HttpError(401, "this service key was revoked");
    throw new HttpError(409, "this vault changed while the key was being created; try again");
  }
  call.apiKeyId = row.id;
  return json({ ...serviceVaultKeyToWire(row), key }, { status: 201 });
});
