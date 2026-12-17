/**
 * First-party page-view counting (SPEC-CLOUD "Page-view counting"): one
 * Workers Analytics Engine data point per HTML page this Worker serves, in
 * place of Cloudflare's third-party Web Analytics beacon.
 *
 * A data point holds only:
 *   blobs   [page, country, colo, referrer host]
 *   doubles [status]
 *   indexes [page]
 * `page` is the SvelteKit route id (`/(app)/v/[slug]/board`), never the real
 * path, so vault slugs, invite and claim tokens never reach the dataset; an
 * unmatched path is `404`. No cookie, IP address, user agent, query string,
 * user or vault id is ever written.
 *
 * Counting must never cost a visitor their page: a missing binding is a no-op
 * and any error is swallowed.
 */
import type { AnalyticsEngineDataPoint, AnalyticsEngineDataset } from "@cloudflare/workers-types";

/** Paths that are never pages: REST, MCP, OAuth endpoints and discovery docs. */
const NOT_PAGES = ["/api/", "/mcp", "/oauth/", "/.well-known/"];

/** Longest string written per blob (Analytics Engine caps all blobs at 16 KB). */
const MAX_BLOB = 96;

export interface PageViewInput {
  request: Request;
  response: Response;
  /** SvelteKit `event.route.id`; null when no route matched. */
  routeId: string | null;
  /** The request's `cf` properties (`event.platform.cf`), if any. */
  cf?: unknown;
}

function clip(value: string): string {
  return value.length > MAX_BLOB ? value.slice(0, MAX_BLOB) : value;
}

function cfField(cf: unknown, key: "country" | "colo"): string {
  if (!cf || typeof cf !== "object") return "";
  const value = (cf as Record<string, unknown>)[key];
  return typeof value === "string" ? clip(value) : "";
}

/** The referring site's host name only (no path, query or credentials); "" when absent. */
export function referrerHost(referer: string | null): string {
  if (!referer) return "";
  try {
    const url = new URL(referer);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return clip(url.hostname);
  } catch {
    return "";
  }
}

/** Is this request/response pair a page view worth counting? */
export function isPageView(request: Request, response: Response): boolean {
  if (request.method !== "GET") return false;
  // Speculative loads are not views.
  const purpose = request.headers.get("sec-purpose") ?? request.headers.get("purpose") ?? "";
  if (purpose.includes("prefetch") || purpose.includes("prerender")) return false;
  const { pathname } = new URL(request.url);
  if (NOT_PAGES.some((prefix) => pathname === prefix.replace(/\/$/, "") || pathname.startsWith(prefix))) {
    return false;
  }
  return (response.headers.get("content-type") ?? "").includes("text/html");
}

/** The data point for a page view, or null when the request is not one. */
export function pageViewPoint(input: PageViewInput): AnalyticsEngineDataPoint | null {
  if (!isPageView(input.request, input.response)) return null;
  const page = clip(input.routeId ?? "404");
  return {
    blobs: [
      page,
      cfField(input.cf, "country"),
      cfField(input.cf, "colo"),
      referrerHost(input.request.headers.get("referer")),
    ],
    doubles: [input.response.status],
    indexes: [page],
  };
}

/** Writes the page view to `dataset`. Never throws; no binding = nothing recorded. */
export function recordPageView(dataset: AnalyticsEngineDataset | undefined, input: PageViewInput): void {
  if (!dataset) return;
  try {
    const point = pageViewPoint(input);
    if (point) dataset.writeDataPoint(point);
  } catch {
    // Counting is best-effort; the response goes out regardless.
  }
}
