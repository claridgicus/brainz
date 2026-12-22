/**
 * Client half of brownmatter.ai's first-party page-view counting (SPEC-CLOUD
 * "Page-view counting"): SvelteKit's client router changes page without
 * fetching HTML, so the Worker never sees those views. After such a page
 * change the root layout calls `pingPageView`, which sends the new page's
 * path to the same-origin `POST /_pv` (worker/page-views.js `recordNavPing`;
 * the Worker writes it only if the path is a page the site serves).
 */
import type { AfterNavigate } from "$app/navigation";

/** Path of the ping endpoint (Worker side: `NAV_PING_PATH`). */
export const NAV_PING_URL = "/_pv";

type Nav = Pick<AfterNavigate, "type" | "from" | "to">;

/**
 * The ping body for a navigation, or null when it is not a page change worth
 * counting: the first load (`enter`, already counted by the Worker), a
 * navigation that stays on the same path (hash or query), or one that did
 * not land on a page (`status` other than 200).
 */
export function navPingBody(nav: Nav, status: number): string | null {
	if (nav.type === "enter" || !nav.to || status !== 200) return null;
	if (nav.from && nav.from.url.pathname === nav.to.url.pathname) return null;
	return JSON.stringify({ path: nav.to.url.pathname });
}

/** Sends the ping for `nav`, best-effort (no beacon support or a failure is ignored). */
export function pingPageView(nav: Nav, status: number): void {
	const body = navPingBody(nav, status);
	if (!body) return;
	try {
		navigator.sendBeacon?.(NAV_PING_URL, body);
	} catch {
		// Counting never gets in the way of the page.
	}
}
