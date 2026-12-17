/**
 * brownmatter.ai Worker: serves the prerendered site from static assets and
 * counts each HTML page first-party (./page-views.js). wrangler.jsonc runs
 * this Worker first only for page paths; /_app, /fonts and /demos assets are
 * served straight from the asset store.
 */
import { recordPageView } from "./page-views.js";

export default {
	/**
	 * @param {Request} request
	 * @param {{ ASSETS: { fetch(request: Request): Promise<Response> }; PAGE_VIEWS?: { writeDataPoint(point: object): void } }} env
	 */
	async fetch(request, env) {
		const response = await env.ASSETS.fetch(request);
		recordPageView(env.PAGE_VIEWS, {
			request,
			response,
			cf: /** @type {{ cf?: unknown }} */ (request).cf,
		});
		return response;
	},
};
