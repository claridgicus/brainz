/**
 * GET /api/account/service-keys/:keyId/events — a service key's audit log,
 * newest first, the last 100 calls, each with its vault's current slug
 * (session only; another account's key is a 404).
 */
import { json } from "@sveltejs/kit";
import { and, desc, eq } from "drizzle-orm";
import { guarded, HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import { requireUser } from "#lib/server/vault-access.ts";

const SERVICE_KEY_EVENT_PAGE = 100;

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const db = createDb(requirePlatform(event).env.DB);
  const owned = await db
    .select({ id: schema.serviceKey.id })
    .from(schema.serviceKey)
    .where(and(eq(schema.serviceKey.id, event.params.keyId!), eq(schema.serviceKey.userId, user.id)))
    .limit(1);
  if (owned.length === 0) throw new HttpError(404, "key not found");
  const rows = await db
    .select({ e: schema.serviceKeyEvent, vaultSlug: schema.vault.slug })
    .from(schema.serviceKeyEvent)
    .leftJoin(schema.vault, eq(schema.serviceKeyEvent.vaultId, schema.vault.id))
    .where(eq(schema.serviceKeyEvent.serviceKeyId, owned[0].id))
    .orderBy(desc(schema.serviceKeyEvent.createdAt))
    .limit(SERVICE_KEY_EVENT_PAGE);
  return json({
    events: rows.map(({ e, vaultSlug }) => ({
      id: e.id,
      action: e.action,
      outcome: e.outcome,
      status: e.status ?? null,
      vaultId: e.vaultId ?? null,
      vaultSlug: vaultSlug ?? null,
      apiKeyId: e.apiKeyId ?? null,
      ip: e.ip ?? null,
      createdAt: e.createdAt.toISOString(),
    })),
  });
});
