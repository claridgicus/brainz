import { redirect } from "@sveltejs/kit";
import { countInbox } from "#lib/server/decision-inbox.ts";
import type { InboxDb } from "#lib/server/push.ts";
import { loadPrefs, type PrefsDb } from "#lib/server/prefs.ts";
import type { LayoutServerLoad } from "./$types";

/** Session guard for the whole (app) group: anonymous visitors go to /login
 * and come back to where they were headed via ?next=. Also hands the account's
 * view preferences to the prefs store (null when D1 can't be read: the page
 * still renders, on the browser's cached copy), and the nav badge its count. */
export const load: LayoutServerLoad = async ({ locals, url, platform }) => {
  // `url` is read only for anonymous visitors, so a signed-in client navigation
  // doesn't re-run this load (or re-query the prefs).
  const user = locals.user;
  if (!user) {
    redirect(302, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  }
  let prefs: Record<string, unknown> | null = null;
  try {
    if (platform?.env.DB) prefs = await loadPrefs(platform.env.DB as unknown as PrefsDb, user.id);
  } catch (err) {
    console.error("prefs load failed:", err);
  }
  // The badge is never worth a failed page.
  let pendingDecisions = 0;
  try {
    if (platform?.env.DB) pendingDecisions = await countInbox(platform.env.DB as unknown as InboxDb, user.id, new Date());
  } catch (err) {
    console.error("decision count failed:", err);
  }
  return { user, prefs, pendingDecisions };
};
