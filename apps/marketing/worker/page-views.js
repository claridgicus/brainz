/**
 * First-party page-view counting for brownmatter.ai (SPEC-CLOUD "Page-view
 * counting"): one Workers Analytics Engine data point per HTML page served,
 * in place of Cloudflare's third-party Web Analytics beacon. Mirrors
 * apps/cloud/src/lib/server/page-views.ts.
 *
 * A data point holds only:
 *   blobs   [page, country, colo, referrer host]
 *   doubles [status]
 *   indexes [page]
 * `page` is the path of a page that exists (the site is prerendered, so that
 * is a fixed set); anything that is not found is `404`, so arbitrary URL text
 * never reaches the dataset. A 304 (a returning browser revalidating its copy)
 * says nothing about whether the page exists: the asset store answers 304 for
 * a cached 404 page too. So a 304 is counted only once `recordRevalidation`
 * has looked the path up again: the page's path if it exists, else `404`. No cookie, IP address, user agent or query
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
	const page = status === 200 ? clip(new URL(request.url).pathname) : String(status);
	return {
		blobs: [page, cfField(cf, "country"), cfField(cf, "colo"), referrerHost(request.headers.get("referer"))],
		doubles: [response.status],
		indexes: [page],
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
