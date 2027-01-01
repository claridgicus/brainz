/**
 * POST /api/account/service-keys/:keyId/rotate `{keyPrefix}` — give one of the
 * signed-in account's service keys a new secret (session or `bzd_` device token), shown once in
 * this response. Same key: its id, prefix, scopes, vaults, minted vault keys
 * and activity stay. The previous secret keeps working for
 * SERVICE_KEY_ROTATION_OVERLAP_MS; there is only one, so rotating again ends
 * an earlier overlap at once, and revoking the key refuses both.
 *
 * `keyPrefix` names the secret being replaced and is checked in the UPDATE: of
 * two concurrent rotates (or a double click) one wins and the other is a 409,
 * so the secret in use can't be pushed out by accident.
 */
import { json } from "@sveltejs/kit";
import { serviceKeyRotateRequestSchema } from "@brainz/contracts";
import { and, count, eq } from "drizzle-orm";
import { hashApiKey } from "#lib/server/api-keys.ts";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import {
  generateServiceKey,
  ROTATE_ACTION,
  SERVICE_KEY_ROTATION_OVERLAP_MS,
  serviceKeyPrefixOf,
  serviceKeyToWire,
} from "#lib/server/service-keys.ts";
import { requireAccount } from "#lib/server/vault-access.ts";

export const POST = guarded(async (event) => {
  const user = await requireAccount(event);
  const body = await parseBody(event, serviceKeyRotateRequestSchema);
  const d1 = requirePlatform(event).env.DB;
  const db = createDb(d1);
  const keyId = event.params.keyId!;
  const owned = and(eq(schema.serviceKey.id, keyId), eq(schema.serviceKey.userId, user.id));

  const key = generateServiceKey();
  const keyHash = await hashApiKey(key);
  const now = new Date();
  const eventId = crypto.randomUUID();
  // One batch = one transaction: the swap, and its activity row only if it happened.
  await d1.batch([
    d1
      .prepare(
        `UPDATE service_key
            SET previous_key_hash = key_hash, previous_expires_at = ?, key_hash = ?, key_prefix = ?
          WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND key_prefix = ?`,
      )
      .bind(now.getTime() + SERVICE_KEY_ROTATION_OVERLAP_MS, keyHash, serviceKeyPrefixOf(key), keyId, user.id, body.keyPrefix),
    // No IP: this is the owner's own session, not a call by the key.
    d1
      .prepare(
        `INSERT INTO service_key_event (id, service_key_id, action, outcome, status, created_at)
         SELECT ?, id, ?, 'ok', 200, ? FROM service_key WHERE key_hash = ?`,
      )
      .bind(eventId, ROTATE_ACTION, now.getTime(), keyHash),
  ]);

  const [row] = await db.select().from(schema.serviceKey).where(owned).limit(1);
  if (!row) throw new HttpError(404, "key not found");
  const [rotated] = await db
    .select({ id: schema.serviceKeyEvent.id })
    .from(schema.serviceKeyEvent)
    .where(eq(schema.serviceKeyEvent.id, eventId));
  if (!rotated) {
    throw new HttpError(
      409,
      row.revokedAt
        ? "this service key is revoked; create a new one"
        : "this service key was rotated meanwhile; reload to see its current secret's prefix",
    );
  }
  const [{ n }] = await db.select({ n: count() }).from(schema.apiKey).where(eq(schema.apiKey.mintedBy, keyId));
  return json({ ...serviceKeyToWire(row, n), key });
});
