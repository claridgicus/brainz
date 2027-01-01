/**
 * PUT /api/decisions/later — session only: hide a pending request from the
 * caller's own inbox until a time, or put it on hold with `until: "release"`;
 * `until: null` shows it again (SPEC-CLOUD.md "Decision inbox"). 404 when it isn't one they may answer.
 */
import { inboxLaterRequestSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { setLater } from "#lib/server/decision-inbox.ts";
import type { InboxDb } from "#lib/server/push.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const PUT = guarded(async (event) => {
  const user = requireUser(event);
  const body = await parseBody(event, inboxLaterRequestSchema);
  await setLater(requirePlatform(event).env.DB as unknown as InboxDb, user.id, body, new Date());
  return new Response(null, { status: 204 });
});
