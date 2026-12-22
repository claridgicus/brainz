/**
 * First-party page-view counting (SPEC-CLOUD "Page-view counting"): one
 * Workers Analytics Engine data point per page a visitor opens, in place of
 * Cloudflare's third-party Web Analytics beacon. A full load is counted as
 * this Worker serves the HTML (`recordPageView`); a page change inside the
 * app (SvelteKit's client router fetches no HTML) is counted from the
 * same-origin ping `POST /_pv` the page sends after it navigates
 * (`recordNavPing`, client side in `#lib/page-view-ping.ts`).
 *
 * A data point holds only:
 *   blobs   [page, country, colo, referrer host, kind]
 *   doubles [status]
 *   indexes [page]
 * `page` is the SvelteKit route id (`/(app)/v/[slug]/board`), never the real
 * path, so vault slugs, invite and claim tokens never reach the dataset; an
 * unmatched path is `404`. `kind` is `load` (full load) or `nav` (page
 * change). A ping is written only when it names one of the app's own counted
 * page routes (never `/oauth/*`). No cookie, IP address, user agent, query
 * string, user or vault id is ever written.
 *
 * Counting must never cost a visitor their page: a missing binding is a no-op
 * and any error is swallowed.
 */
import type { AnalyticsEngineDataPoint, AnalyticsEngineDataset } from "@cloudflare/workers-types";
import { readCapped } from "./oauth";

/** Paths that are never pages: REST, MCP, OAuth endpoints and discovery docs. */
const NOT_PAGES = ["/api/", "/mcp", "/oauth/", "/.well-known/"];

/** Is `pathname` in an area that is never counted, by a full load or by a ping? */
function isNeverCounted(pathname: string): boolean {
  return NOT_PAGES.some((prefix) => pathname === prefix.replace(/\/$/, "") || pathname.startsWith(prefix));
}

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
  if (isNeverCounted(new URL(request.url).pathname)) return false;
  return (response.headers.get("content-type") ?? "").includes("text/html");
}

function dataPoint(
  page: string,
  status: number,
  kind: "load" | "nav",
  request: Request,
  cf: unknown,
): AnalyticsEngineDataPoint {
  const name = clip(page);
  return {
    blobs: [name, cfField(cf, "country"), cfField(cf, "colo"), referrerHost(request.headers.get("referer")), kind],
    doubles: [status],
    indexes: [name],
  };
}

/** The data point for a page view, or null when the request is not one. */
export function pageViewPoint(input: PageViewInput): AnalyticsEngineDataPoint | null {
  if (!isPageView(input.request, input.response)) return null;
  return dataPoint(input.routeId ?? "404", input.response.status, "load", input.request, input.cf);
}

/** Path of the page-change ping (client side: `#lib/page-view-ping.ts`). */
export const NAV_PING_PATH = "/_pv";

/** Longest ping body read, in bytes; anything longer is not a ping. */
const MAX_PING_BODY = 512;

/**
 * The route ids of the page files given, without those in a never-counted area
 * (the OAuth consent page). A layout group (`/(app)`) is not part of the URL,
 * so it is ignored when matching the area.
 */
export function countedRouteIds(files: string[]): string[] {
  return files
    .map((file) => file.slice("/src/routes".length, -"/+page.svelte".length) || "/")
    .filter((id) => !isNeverCounted(id.replace(/\/\([^)]+\)/g, "")));
}

/**
 * The app's counted page route ids (`/`, `/login`, `/(app)/v/[slug]/board`,
 * …), read from the route files at build time. Only these are accepted from a
 * ping, so no text a client makes up reaches the dataset.
 */
export const PAGE_ROUTE_IDS: ReadonlySet<string> = new Set(
  countedRouteIds(Object.keys(import.meta.glob("/src/routes/**/+page.svelte"))),
);

export interface NavPingInput {
  request: Request;
  /** The request's `cf` properties (`event.platform.cf`), if any. */
  cf?: unknown;
  /** Route ids a ping may name (default: the app's own counted pages). */
  routes?: ReadonlySet<string>;
}

/**
 * The data point for a page-change ping, or null when it is not a valid one:
 * a same-origin `POST /_pv` whose body is `{"route": <a counted page route id>,
 * "status"?: <100-599>}`. Anything else (another origin, an unknown route, a
 * malformed or oversized body) is dropped.
 */
export async function navPingPoint(input: NavPingInput): Promise<AnalyticsEngineDataPoint | null> {
  const { request } = input;
  if (request.method !== "POST") return null;
  const url = new URL(request.url);
  if (url.pathname !== NAV_PING_PATH || request.headers.get("origin") !== url.origin) return null;
  // The declared size refuses without reading; it can be absent or wrong, so the read is capped too.
  if (Number(request.headers.get("content-length")) > MAX_PING_BODY) return null;
  const text = await readCapped(new Response(request.body), MAX_PING_BODY);
  if (text === null) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const { route, status = 200 } = body as { route?: unknown; status?: unknown };
  if (typeof route !== "string" || !(input.routes ?? PAGE_ROUTE_IDS).has(route)) return null;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return null;
  return dataPoint(route, status, "nav", request, input.cf);
}

/**
 * Counts a page-change ping and answers it: always `204`, whether or not it
 * was valid or recorded, so a client learns nothing from the answer.
 */
export async function recordNavPing(dataset: AnalyticsEngineDataset | undefined, input: NavPingInput): Promise<Response> {
  if (dataset) {
    try {
      const point = await navPingPoint(input);
      if (point) dataset.writeDataPoint(point);
    } catch {
      // Best-effort, like recordPageView.
    }
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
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
