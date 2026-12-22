/**
 * First-party page-view counting for brownmatter.ai (SPEC-CLOUD "Page-view
 * counting"): one Workers Analytics Engine data point per page a visitor
 * opens, in place of Cloudflare's third-party Web Analytics beacon. Mirrors
 * apps/cloud/src/lib/server/page-views.ts. A full load is counted as the
 * Worker serves the HTML; a page change inside the site (SvelteKit's client
 * router fetches no HTML) from the same-origin ping `POST /_pv` the page
 * sends after it navigates (src/lib/page-view-ping.ts).
 *
 * A data point holds only:
 *   blobs   [page, country, colo, referrer host, kind]
 *   doubles [status]
 *   indexes [page]
 * `page` is the path of a page that exists (the site is prerendered, so that
 * is a fixed set); anything that is not found is `404`, so arbitrary URL text
 * never reaches the dataset. A 304 (a returning browser revalidating its copy)
 * says nothing about whether the page exists: the asset store answers 304 for
 * a cached 404 page too. So a 304 is counted only once `recordRevalidation`
 * has looked the path up again: the page's path if it exists, else `404`. A
 * ping is written only for a path the asset store serves as an HTML page.
 * `kind` is `load` or `nav`. No cookie, IP address, user agent or query
 * string is ever written.
 */

/** Longest string written per blob. */
const MAX_BLOB = 96;

/** @param {string} value */
function clip(value) {
	return value.length > MAX_BLOB ? value.slice(0, MAX_BLOB) : value;
}

/** @param {unknown} cf @param {"country" | "colo"} key */
function cfField(cf, key) {
	if (!cf || typeof cf !== "object") return "";
	const value = /** @type {Record<string, unknown>} */ (cf)[key];
	return typeof value === "string" ? clip(value) : "";
}

/**
 * The referring site's host name only (no path, query or credentials); "" when absent.
 * @param {string | null} referer
 */
export function referrerHost(referer) {
	if (!referer) return "";
	try {
		const url = new URL(referer);
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		return clip(url.hostname);
	} catch {
		return "";
	}
}

/**
 * Is this request/response pair a page view worth counting?
 * @param {Request} request @param {Response} response
 */
export function isPageView(request, response) {
	if (request.method !== "GET") return false;
	const purpose = request.headers.get("sec-purpose") ?? request.headers.get("purpose") ?? "";
	if (purpose.includes("prefetch") || purpose.includes("prerender")) return false;
	return (response.headers.get("content-type") ?? "").includes("text/html");
}

/**
 * The data point for a page view, or null when the request is not one.
 * `pageStatus` is the status the page itself has (200 = it exists) when
 * `response` is a 304; without it a 304 is not counted, so a revalidated
 * 404 page can never write its requested path.
 * @param {{ request: Request; response: Response; cf?: unknown; pageStatus?: number }} input
 */
export function pageViewPoint({ request, response, cf, pageStatus }) {
	if (!isPageView(request, response)) return null;
	const status = response.status === 304 ? pageStatus : response.status;
	if (status === undefined) return null;
	const page = status === 200 ? new URL(request.url).pathname : String(status);
	return dataPoint(page, response.status, "load", request, cf);
}

/**
 * @param {string} page @param {number} status @param {"load" | "nav"} kind
 * @param {Request} request @param {unknown} cf
 */
function dataPoint(page, status, kind, request, cf) {
	const name = clip(page);
	return {
		blobs: [name, cfField(cf, "country"), cfField(cf, "colo"), referrerHost(request.headers.get("referer")), kind],
		doubles: [status],
		indexes: [name],
	};
}

/**
 * Writes the page view to `dataset`. Never throws; no binding = nothing recorded.
 * @param {{ writeDataPoint(point: object): void } | undefined} dataset
 * @param {{ request: Request; response: Response; cf?: unknown }} input
 */
export function recordPageView(dataset, input) {
	if (!dataset) return;
	try {
		const point = pageViewPoint(input);
		if (point) dataset.writeDataPoint(point);
	} catch {
		// Counting is best-effort; the page goes out regardless.
	}
}

/** Request headers that make the asset store answer 304 instead of the page. */
const CONDITIONAL_HEADERS = ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range", "range"];

/**
 * Counts a 304 revalidation: looks the path up again without the conditional
 * headers to learn whether the page exists, then records it like any page view
 * (the page's path if it exists, else its status; doubles keep 304). Only for a
 * 304 page view with a binding. Never throws.
 * @param {{ fetch(request: Request): Promise<Response> }} assets
 * @param {{ writeDataPoint(point: object): void } | undefined} dataset
 * @param {{ request: Request; response: Response; cf?: unknown }} input
 */
export async function recordRevalidation(assets, dataset, input) {
	if (!dataset || input.response.status !== 304) return;
	try {
		if (!isPageView(input.request, input.response)) return;
		const headers = new Headers(input.request.headers);
		for (const name of CONDITIONAL_HEADERS) headers.delete(name);
		const full = await assets.fetch(new Request(input.request.url, { method: "GET", headers }));
		await full.body?.cancel();
		const point = pageViewPoint({ ...input, pageStatus: full.status });
		if (point) dataset.writeDataPoint(point);
	} catch {
		// Counting is best-effort; the 304 went out regardless.
	}
}

/** Path of the page-change ping (client side: src/lib/page-view-ping.ts). */
export const NAV_PING_PATH = "/_pv";

/** Longest ping body read, in bytes; anything longer is not a ping. */
const MAX_PING_BODY = 512;

/**
 * The request's body as text, or null when it is over `maxBytes`. A declared
 * size over the limit is refused without reading; it can be absent, malformed
 * or wrong, so the read itself also stops at the limit. brainz-cloud has the
 * same rules in `apps/cloud/src/lib/server/read-capped.ts`, which this Worker
 * can't import. Change the two together.
 * @param {Request} request @param {number} maxBytes
 */
async function readCapped(request, maxBytes) {
	if (Number(request.headers.get("content-length")) > maxBytes) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => {});
			return null;
		}
		text += decoder.decode(value, { stream: true });
	}
}

/**
 * The data point for a page-change ping, or null when it is not a valid one:
 * a same-origin `POST /_pv` whose body is `{"path": "/…"}` naming a page the
 * asset store serves (200, text/html). Anything else is dropped.
 * @param {{ request: Request; cf?: unknown; assets: { fetch(request: Request): Promise<Response> } }} input
 */
export async function navPingPoint({ request, cf, assets }) {
	if (request.method !== "POST") return null;
	const url = new URL(request.url);
	if (url.pathname !== NAV_PING_PATH || request.headers.get("origin") !== url.origin) return null;
	const text = await readCapped(request, MAX_PING_BODY);
	if (text === null) return null;
	/** @type {unknown} */
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		return null;
	}
	if (!body || typeof body !== "object") return null;
	const path = /** @type {{ path?: unknown }} */ (body).path;
	if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.length > MAX_BLOB) return null;
	const target = new URL(path, url.origin);
	if (target.origin !== url.origin || target.pathname !== path || path === NAV_PING_PATH) return null;
	const page = await assets.fetch(new Request(target, { method: "HEAD" }));
	if (page.status !== 200 || !(page.headers.get("content-type") ?? "").includes("text/html")) return null;
	return dataPoint(path, 200, "nav", request, cf);
}

/**
 * Counts a page-change ping and answers it: always `204`, whether or not it
 * was valid or recorded.
 * @param {{ writeDataPoint(point: object): void } | undefined} dataset
 * @param {{ request: Request; cf?: unknown; assets: { fetch(request: Request): Promise<Response> } }} input
 */
export async function recordNavPing(dataset, input) {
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
