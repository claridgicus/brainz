/** The one canonical, indexable origin of the marketing site. */
export const CANONICAL_HOST = "brownmatter.ai";

/**
 * The 301 target for a request on www.brownmatter.ai (same path and query on
 * https://brownmatter.ai), else null. Kept out of the Worker entry module:
 * the runtime only allows handlers as that module's exports.
 */
export function canonicalRedirect(requestUrl) {
	const url = new URL(requestUrl);
	if (url.hostname !== `www.${CANONICAL_HOST}`) return null;
	url.hostname = CANONICAL_HOST;
	url.protocol = "https:";
	url.port = "";
	return url.toString();
}
