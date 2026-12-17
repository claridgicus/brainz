/**
 * GET/POST /api/account/service-keys — session only (keys can't mint keys).
 * The signed-in account's `bzs_` service keys (SPEC-CLOUD.md "Service
 * provisioning"). POST is the ONLY place a plaintext `bzs_` key appears.
 * At most MAX_SERVICE_KEYS_PER_USER active keys per account.
 */
import { json } from "@sveltejs/kit";
import { serviceKeyCreateRequestSchema } from "@brainz/contracts";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { hashApiKey } from "$lib/server/api-keys";
import { guarded, HttpError, parseBody, requirePlatform } from "$lib/server/api-util";
import { createDb, schema } from "$lib/server/db";
import {
  generateServiceKey,
  MAX_SERVICE_KEYS_PER_USER,
  serviceKeyPrefixOf,
  serviceKeyToWire,
} from "$lib/server/service-keys";
import { requireUser } from "$lib/server/vault-access";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const db = createDb(requirePlatform(event).env.DB);
  const keys = await db
    .select()
    .from(schema.serviceKey)
    .where(eq(schema.serviceKey.userId, user.id))
    .orderBy(desc(schema.serviceKey.createdAt));
  return json({ keys: keys.map(serviceKeyToWire) });
});

export const POST = guarded(async (event) => {
  const user = requireUser(event);
  const body = await parseBody(event, serviceKeyCreateRequestSchema);
  const db = createDb(requirePlatform(event).env.DB);
  const [{ n }] = await db
    .select({ n: count() })
    .from(schema.serviceKey)
    .where(and(eq(schema.serviceKey.userId, user.id), isNull(schema.serviceKey.revokedAt)));
  if (n >= MAX_SERVICE_KEYS_PER_USER) {
    throw new HttpError(
      403,
      `service key limit reached: at most ${MAX_SERVICE_KEYS_PER_USER} active service keys; revoke one first`,
    );
  }
  const key = generateServiceKey();
  const row: typeof schema.serviceKey.$inferSelect = {
    id: crypto.randomUUID(),
    userId: user.id,
    name: body.name,
    keyHash: await hashApiKey(key),
    keyPrefix: serviceKeyPrefixOf(key),
    // Stored in the canonical scope order, deduplicated.
    scopesJson: JSON.stringify([...new Set(body.scopes)].sort()),
    vaultPrefix: body.vaultPrefix ?? null,
    createdAt: new Date(),
    lastUsedAt: null,
    revokedAt: null,
  };
  await db.insert(schema.serviceKey).values(row);
  return json({ ...serviceKeyToWire(row), key }, { status: 201 });
});
