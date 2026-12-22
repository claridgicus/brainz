/**
 * Client half of first-party page-view counting (SPEC-CLOUD "Page-view
 * counting"): SvelteKit's client router changes page without fetching HTML,
 * so the Worker never sees those views. After such a page change the root
 * layout calls `pingPageView`, which sends the new page's route id (never
 * its path, so no vault slug or token) and status to the same-origin
 * `POST /_pv` (`#lib/server/page-views.ts` `recordNavPing`).
 */
import type { AfterNavigate } from "$app/navigation";

/** Path of the ping endpoint (server side: `NAV_PING_PATH`). */
export const NAV_PING_URL = "/_pv";

/**
 * The ping body for a navigation, or null when it is not a page change worth
 * counting: the first load (`enter`, already counted by the Worker), a
 * navigation that stays on the same path (query, hash or form re-render), or
 * one with no matched route.
 */
export function navPingBody(nav: Pick<AfterNavigate, "type" | "from" | "to">, status: number): string | null {
  if (nav.type === "enter" || !nav.to?.route.id) return null;
  if (nav.from && nav.from.url.pathname === nav.to.url.pathname) return null;
  return JSON.stringify({ route: nav.to.route.id, status });
}

/** Sends the ping for `nav`, best-effort (no beacon support or a failure is ignored). */
export function pingPageView(nav: Pick<AfterNavigate, "type" | "from" | "to">, status: number): void {
  const body = navPingBody(nav, status);
  if (!body) return;
  try {
    navigator.sendBeacon?.(NAV_PING_URL, body);
  } catch {
    // Counting never gets in the way of the page.
  }
}
