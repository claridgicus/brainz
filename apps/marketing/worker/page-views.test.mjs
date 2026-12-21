import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "./index.js";
import { pageViewPoint, recordPageView, referrerHost } from "./page-views.js";

const html = (status = 200) => new Response("<p>hi</p>", { status, headers: { "content-type": "text/html" } });
const req = (path, init = {}) => new Request(`https://brownmatter.ai${path}`, init);
const cf = { country: "AU", colo: "MEL", city: "Melbourne", asn: 1221 };

function sink() {
	const points = [];
	return { points, dataset: { writeDataPoint: (p) => points.push(p) } };
}

describe("pageViewPoint", () => {
	it("counts an HTML page as its path, status, country, colo and referrer host", () => {
		const point = pageViewPoint({
			request: req("/docs?utm_source=x&email=a@b.example", { headers: { referer: "https://news.example.com/item?id=9" } }),
			response: html(),
			cf,
		});
		assert.deepEqual(point, {
			blobs: ["/docs", "AU", "MEL", "news.example.com"],
			doubles: [200],
			indexes: ["/docs"],
		});
	});

	it("writes no personal data: no query, cookie, IP, user agent or city", () => {
		const point = pageViewPoint({
			request: req("/privacy?email=a@b.example", {
				headers: {
					cookie: "secret=1",
					"cf-connecting-ip": "203.0.113.7",
					"user-agent": "UniqueAgent",
					referer: "https://user:pass@mail.example.com/inbox",
				},
			}),
			response: html(),
			cf,
		});
		const written = JSON.stringify(point);
		for (const secret of ["a@b.example", "secret", "203.0.113.7", "UniqueAgent", "pass", "inbox", "Melbourne", "1221"]) {
			assert.ok(!written.includes(secret), secret);
		}
	});

	it("counts a 304 revalidation as a view of its path, with status 304", () => {
		const notModified = new Response(null, { status: 304, headers: { "content-type": "text/html" } });
		const point = pageViewPoint({ request: req("/docs?v=1"), response: notModified, cf });
		assert.deepEqual(point, { blobs: ["/docs", "AU", "MEL", ""], doubles: [304], indexes: ["/docs"] });
	});

	it("records anything not found as 404, never the requested path", () => {
		const point = pageViewPoint({ request: req("/typo-a@b.example"), response: html(404) });
		assert.deepEqual(point?.blobs, ["404", "", "", ""]);
		assert.deepEqual(point?.doubles, [404]);
	});

	it("does not count assets, redirects, non-GET requests or prefetches", () => {
		const cases = [
			[req("/version.json"), new Response("{}", { headers: { "content-type": "application/json" } })],
			[req("/og.png"), new Response("", { headers: { "content-type": "image/png" } })],
			[req("/docs/"), new Response(null, { status: 307, headers: { location: "/docs" } })],
			[req("/", { method: "HEAD" }), html()],
			[req("/", { headers: { "sec-purpose": "prefetch" } }), html()],
		];
		for (const [request, response] of cases) assert.equal(pageViewPoint({ request, response }), null, request.url);
	});
});

describe("referrerHost", () => {
	it("keeps only an http(s) host name", () => {
		assert.equal(referrerHost("https://www.google.com/search?q=brainz"), "www.google.com");
		assert.equal(referrerHost("android-app://com.slack/"), "");
		assert.equal(referrerHost("nope"), "");
		assert.equal(referrerHost(null), "");
	});
});

describe("recordPageView", () => {
	it("is a no-op without the binding and never throws when it fails", () => {
		assert.doesNotThrow(() => recordPageView(undefined, { request: req("/"), response: html() }));
		const broken = {
			writeDataPoint() {
				throw new Error("down");
			},
		};
		assert.doesNotThrow(() => recordPageView(broken, { request: req("/"), response: html() }));
	});
});

describe("worker", () => {
	it("serves the asset response unchanged and counts the page", async () => {
		const { points, dataset } = sink();
		const page = html();
		const res = await worker.fetch(req("/"), { ASSETS: { fetch: async () => page }, PAGE_VIEWS: dataset });
		assert.equal(res, page);
		assert.equal(points.length, 1);
		assert.equal(points[0].blobs[0], "/");
	});

	it("still serves the page when the binding is missing or broken", async () => {
		const page = html();
		const env = { ASSETS: { fetch: async () => page } };
		assert.equal(await worker.fetch(req("/"), env), page);
		const broken = { writeDataPoint() { throw new Error("down"); } };
		assert.equal(await worker.fetch(req("/"), { ...env, PAGE_VIEWS: broken }), page);
	});
});
