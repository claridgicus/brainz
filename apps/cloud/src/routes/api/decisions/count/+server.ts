/** GET /api/decisions/count — session only: the nav badge's number (SPEC-CLOUD.md "Decision inbox"). */
import { json } from "@sveltejs/kit";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { countInbox } from "#lib/server/decision-inbox.ts";
import type { InboxDb } from "#lib/server/push.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const db = requirePlatform(event).env.DB as unknown as InboxDb;
  return json({ pending: await countInbox(db, user.id, new Date()) });
});
