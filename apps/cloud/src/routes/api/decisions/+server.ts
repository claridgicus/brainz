/**
 * GET /api/decisions — session only: the pending decision requests of every
 * vault the user owns or edits, oldest first (SPEC-CLOUD.md "Decision inbox").
 * Answers go to POST /api/vaults/:vaultId/decisions/:id/answer.
 */
import { json } from "@sveltejs/kit";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { loadInbox } from "#lib/server/decision-inbox.ts";
import type { InboxDb } from "#lib/server/push.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const { env } = requirePlatform(event);
  return json(await loadInbox(env.DB as unknown as InboxDb, env.VAULT_DO, user.id, new Date()));
});
