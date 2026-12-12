/**
 * brownmatter.ai's only Worker code: 301 www.brownmatter.ai to
 * https://brownmatter.ai (path and query kept), so there is exactly one
 * indexable origin. Everything else is the static site.
 */
import { canonicalRedirect } from "./redirect.js";

export default {
	async fetch(request, env) {
		const target = canonicalRedirect(request.url);
		if (target) return Response.redirect(target, 301);
		return env.ASSETS.fetch(request);
	},
};
