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
 * is a fixed set): a 200, or a 304 when a returning browser revalidates its
 * cached copy. Any other status is written as the status itself (`404`), so
 * arbitrary URL text never reaches the dataset. No cookie, IP address, user agent or query
 * string is ever written.
 */

/** Longest string written per blob. */
const MAX_BLOB = 96;

/**
 * Statuses that mean the page exists, so its path is recorded: 200, and 304
 * Not Modified (a returning visitor's revalidation is still a view of that page).
 */
const PATH_STATUSES = new Set([200, 304]);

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
 * @param {{ request: Request; response: Response; cf?: unknown }} input
 */
export function pageViewPoint({ request, response, cf }) {
	if (!isPageView(request, response)) return null;
	const page = PATH_STATUSES.has(response.status) ? clip(new URL(request.url).pathname) : String(response.status);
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
