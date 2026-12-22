/**
 * PUT/DELETE /api/prefs/:key — session only: set or clear one view preference
 * of the signed-in account. Keys and value shapes are `PREF_REGISTRY` in
 * @brainz/contracts; writes are rate-limited per account.
 */
import { json } from "@sveltejs/kit";
import { prefPutRequestSchema, type PrefResponse } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { countPrefWrite, deletePref, putPref, type PrefsDb } from "#lib/server/prefs.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const PUT = guarded(async (event) => {
  const user = requireUser(event);
  const db = requirePlatform(event).env.DB as unknown as PrefsDb;
  const key = event.params.key ?? "";
  const body = await parseBody(event, prefPutRequestSchema);
  await countPrefWrite(db, user.id);
  const stored: PrefResponse = await putPref(db, user.id, key, body.value);
  return json(stored);
});

export const DELETE = guarded(async (event) => {
  const user = requireUser(event);
  const db = requirePlatform(event).env.DB as unknown as PrefsDb;
  const key = event.params.key ?? "";
  await countPrefWrite(db, user.id);
  await deletePref(db, user.id, key);
  const body: PrefResponse = { key, value: null, updatedAt: new Date().toISOString() };
  return json(body);
});
