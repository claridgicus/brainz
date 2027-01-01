/**
 * GET/POST /api/account/service-keys — session or `bzd_` device token (keys can't mint keys).
 * The signed-in account's `bzs_` service keys (SPEC-CLOUD.md "Service
 * provisioning"). POST (and `:keyId/rotate`) is the ONLY place a plaintext `bzs_` key appears.
 * At most MAX_SERVICE_KEYS_PER_USER active keys per account.
 *
 * Every key needs a `vaultPrefix`, which reserves a slug range for the vaults
 * it provisions (SPEC-CLOUD.md "Service provisioning" → "Reserved prefixes").
 * A mint is a 409 when the prefix overlaps another active key's (either is a
 * prefix of the other) or when one of the account's personal vaults already
 * uses the range. Those checks and the active-key cap run in the insert
 * itself, so concurrent mints can't both win or overshoot the cap.
 */
import { json } from "@sveltejs/kit";
import { serviceKeyCreateRequestSchema } from "@brainz/contracts";
import { and, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { hashApiKey } from "#lib/server/api-keys.ts";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import {
  generateServiceKey,
  MAX_SERVICE_KEYS_PER_USER,
  prefixesOverlap,
  serviceKeyPrefixOf,
  serviceKeyToWire,
} from "#lib/server/service-keys.ts";
import { requireAccount } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const user = await requireAccount(event);
  const db = createDb(requirePlatform(event).env.DB);
  const keys = await db
    .select()
    .from(schema.serviceKey)
    .where(eq(schema.serviceKey.userId, user.id))
    .orderBy(desc(schema.serviceKey.createdAt));
  // The vault keys each one minted that still exist: what a revoke may take with it.
  const minted = await db
    .select({ mintedBy: schema.apiKey.mintedBy, n: count() })
    .from(schema.apiKey)
    .where(
      inArray(
        schema.apiKey.mintedBy,
        db.select({ id: schema.serviceKey.id }).from(schema.serviceKey).where(eq(schema.serviceKey.userId, user.id)),
      ),
    )
    .groupBy(schema.apiKey.mintedBy);
  const counts = new Map(minted.map((m) => [m.mintedBy, m.n]));
  return json({ keys: keys.map((k) => serviceKeyToWire(k, counts.get(k.id) ?? 0)) });
});

export const POST = guarded(async (event) => {
  const user = await requireAccount(event);
  const body = await parseBody(event, serviceKeyCreateRequestSchema);
  const d1 = requirePlatform(event).env.DB;
  const db = createDb(d1);
  const key = generateServiceKey();
  const row: typeof schema.serviceKey.$inferSelect = {
    id: crypto.randomUUID(),
    userId: user.id,
    name: body.name,
    keyHash: await hashApiKey(key),
    keyPrefix: serviceKeyPrefixOf(key),
    previousKeyHash: null,
    previousExpiresAt: null,
    // Stored in the canonical scope order, deduplicated.
    scopesJson: JSON.stringify([...new Set(body.scopes)].sort()),
    vaultPrefix: body.vaultPrefix,
    createdAt: new Date(),
    lastUsedAt: null,
    revokedAt: null,
  };
  const prefix = body.vaultPrefix;
  await d1
    .prepare(
      `INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, vault_prefix, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM service_key WHERE user_id = ? AND revoked_at IS NULL) < ?
         AND NOT EXISTS (
               SELECT 1 FROM service_key
                WHERE user_id = ? AND revoked_at IS NULL
                  AND vault_prefix IS NOT NULL AND vault_prefix <> ''
                  AND (substr(?, 1, length(vault_prefix)) = vault_prefix OR substr(vault_prefix, 1, length(?)) = ?))
         AND NOT EXISTS (
               SELECT 1 FROM vault
                WHERE owner_id = ? AND provisioned_by IS NULL AND substr(slug, 1, length(?)) = ?)`,
    )
    .bind(
      row.id, row.userId, row.name, row.keyHash, row.keyPrefix, row.scopesJson, prefix, row.createdAt.getTime(),
      user.id, MAX_SERVICE_KEYS_PER_USER,
      user.id, prefix, prefix, prefix,
      user.id, prefix, prefix,
    )
    .run();
  const [inserted] = await db.select({ id: schema.serviceKey.id }).from(schema.serviceKey).where(eq(schema.serviceKey.id, row.id));
  if (!inserted) throw await mintRefusal(db, user.id, prefix);
  return json({ ...serviceKeyToWire(row, 0), key }, { status: 201 });
});

/** Why a mint was refused: the active-key cap, the overlapping key, or the personal vaults already in the range (the owner's own). */
async function mintRefusal(db: ReturnType<typeof createDb>, userId: string, prefix: string): Promise<HttpError> {
  const active = await db
    .select({ name: schema.serviceKey.name, vaultPrefix: schema.serviceKey.vaultPrefix })
    .from(schema.serviceKey)
    .where(and(eq(schema.serviceKey.userId, userId), isNull(schema.serviceKey.revokedAt)));
  if (active.length >= MAX_SERVICE_KEYS_PER_USER) {
    return new HttpError(
      403,
      `service key limit reached: at most ${MAX_SERVICE_KEYS_PER_USER} active service keys; revoke one first`,
    );
  }
  const clash = active.find((k) => k.vaultPrefix && prefixesOverlap(k.vaultPrefix, prefix));
  if (clash) {
    return new HttpError(
      409,
      `vault prefix "${prefix}" overlaps "${clash.vaultPrefix}" of the active service key "${clash.name}"; pick a prefix neither starts with, or revoke that key`,
    );
  }
  const personal = await db
    .select({ slug: schema.vault.slug })
    .from(schema.vault)
    .where(and(eq(schema.vault.ownerId, userId), isNull(schema.vault.provisionedBy)));
  const inRange = personal.map((v) => v.slug).filter((slug) => slug.startsWith(prefix)).sort();
  if (inRange.length > 0) {
    return new HttpError(
      409,
      `vault prefix "${prefix}" is already used by your personal vault${inRange.length > 1 ? "s" : ""} ${inRange.slice(0, 5).map((s) => `"${s}"`).join(", ")}${inRange.length > 5 ? ", …" : ""}; pick another prefix`,
    );
  }
  // The range was taken and freed again between the insert and this read: ask for a retry.
  return new HttpError(409, `vault prefix "${prefix}" is not available right now; try again`);
}
