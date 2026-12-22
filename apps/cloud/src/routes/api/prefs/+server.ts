/**
 * GET /api/prefs — session only: every view preference of the signed-in
 * account (SPEC-CLOUD.md "View preferences").
 */
import { json } from "@sveltejs/kit";
import type { PrefsResponse } from "@brainz/contracts";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { loadPrefs, type PrefsDb } from "#lib/server/prefs.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const db = requirePlatform(event).env.DB as unknown as PrefsDb;
  const body: PrefsResponse = { prefs: await loadPrefs(db, user.id) };
  return json(body);
});
