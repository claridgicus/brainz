/**
 * brownmatter.ai Worker: serves the prerendered site from static assets and
 * counts each HTML page first-party (./page-views.js). wrangler.jsonc runs
 * this Worker first only for page paths; /_app, /fonts and /demos assets are
 * served straight from the asset store.
 */
import { recordPageView, recordRevalidation } from "./page-views.js";

export default {
	/**
	 * @param {Request} request
	 * @param {{ ASSETS: { fetch(request: Request): Promise<Response> }; PAGE_VIEWS?: { writeDataPoint(point: object): void } }} env
	 * @param {{ waitUntil(promise: Promise<unknown>): void }} [ctx]
	 */
	async fetch(request, env, ctx) {
		const response = await env.ASSETS.fetch(request);
		const input = { request, response, cf: /** @type {{ cf?: unknown }} */ (request).cf };
		if (response.status === 304) {
			// Whether a revalidated page exists needs a second asset lookup; it
			// runs after the 304 has gone out.
			const counting = recordRevalidation(env.ASSETS, env.PAGE_VIEWS, input);
			if (ctx) ctx.waitUntil(counting);
			else await counting;
		} else {
			recordPageView(env.PAGE_VIEWS, input);
		}
		return response;
	},
};
