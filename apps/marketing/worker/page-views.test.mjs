import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "./index.js";
import { navPingPoint, pageViewPoint, recordNavPing, recordPageView, recordRevalidation, referrerHost } from "./page-views.js";

const html = (status = 200) => new Response("<p>hi</p>", { status, headers: { "content-type": "text/html" } });
const req = (path, init = {}) => new Request(`https://brownmatter.ai${path}`, init);
const notModified = () => new Response(null, { status: 304, headers: { "content-type": "text/html", etag: '"abc"' } });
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
			blobs: ["/docs", "AU", "MEL", "news.example.com", "load"],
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

	it("does not count a 304 on its own, so it can never write the path of a missing page", () => {
		assert.equal(pageViewPoint({ request: req("/typo-a@b.example"), response: notModified() }), null);
	});

	it("records anything not found as 404, never the requested path", () => {
		const point = pageViewPoint({ request: req("/typo-a@b.example"), response: html(404) });
		assert.deepEqual(point?.blobs, ["404", "", "", "", "load"]);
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

describe("recordRevalidation", () => {
	/** An asset store that answers 304 to a conditional request, else `status` (like 404-page handling). */
	function assets(status) {
		const seen = [];
		return {
			seen,
			fetch: async (request) => {
				seen.push(request);
				if (request.headers.has("if-none-match")) return notModified();
				return new Response("<p>page</p>", { status, headers: { "content-type": "text/html" } });
			},
		};
	}
	const revalidate = (path) => req(path, { headers: { "if-none-match": '"abc"', "if-modified-since": "Mon, 01 Dec 2026 00:00:00 GMT" } });

	it("counts a 304 for a page that exists as a view of its path, with status 304", async () => {
		const { points, dataset } = sink();
		const store = assets(200);
		await recordRevalidation(store, dataset, { request: revalidate("/docs?v=1"), response: notModified(), cf });
		assert.deepEqual(points, [{ blobs: ["/docs", "AU", "MEL", "", "load"], doubles: [304], indexes: ["/docs"] }]);
		assert.equal(store.seen.length, 1);
		assert.equal(store.seen[0].headers.get("if-none-match"), null);
		assert.equal(store.seen[0].headers.get("if-modified-since"), null);
	});

	it("records a 304 revalidating the 404 page as 404, never the requested path", async () => {
		const { points, dataset } = sink();
		await recordRevalidation(assets(404), dataset, { request: revalidate("/typo-a@b.example"), response: notModified() });
		assert.equal(points.length, 1);
		assert.deepEqual(points[0].blobs, ["404", "", "", "", "load"]);
		assert.deepEqual(points[0].indexes, ["404"]);
		assert.ok(!JSON.stringify(points).includes("typo"));
	});

	it("does nothing without the binding, for non-304s, and never throws", async () => {
		const store = assets(200);
		await recordRevalidation(store, undefined, { request: revalidate("/"), response: notModified() });
		const { points, dataset } = sink();
		await recordRevalidation(store, dataset, { request: req("/"), response: html() });
		assert.equal(store.seen.length, 0);
		assert.equal(points.length, 0);
		const down = { fetch: async () => { throw new Error("down"); } };
		await assert.doesNotReject(recordRevalidation(down, dataset, { request: revalidate("/"), response: notModified() }));
	});
});

describe("worker", () => {
	it("serves a 304 unchanged and counts it after a lookup, via waitUntil", async () => {
		const { points, dataset } = sink();
		const sent = notModified();
		const pending = [];
		const env = {
			ASSETS: { fetch: async (r) => (r.headers.has("if-none-match") ? sent : html()) },
			PAGE_VIEWS: dataset,
		};
		const res = await worker.fetch(req("/docs", { headers: { "if-none-match": '"abc"' } }), env, { waitUntil: (p) => pending.push(p) });
		assert.equal(res, sent);
		assert.equal(pending.length, 1);
		await Promise.all(pending);
		assert.deepEqual(points.map((p) => p.blobs[0]), ["/docs"]);
	});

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

const ORIGIN = "https://brownmatter.ai";
const PAGES = new Set(["/", "/docs", "/privacy"]);
/** An asset store serving PAGES as HTML, everything else as the 404 page. */
const assets = {
	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (PAGES.has(pathname)) return html();
		if (pathname === "/og.png") return new Response("", { headers: { "content-type": "image/png" } });
		return html(404);
	},
};

function ping(body, headers = { origin: ORIGIN }, path = "/_pv") {
	return new Request(`${ORIGIN}${path}`, {
		method: "POST",
		headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

describe("navPingPoint", () => {
	it("counts a page change as its path, country, colo, referrer host and kind nav", async () => {
		const point = await navPingPoint({
			request: ping({ path: "/docs" }, { origin: ORIGIN, referer: `${ORIGIN}/docs`, cookie: "x=secret" }),
			cf,
			assets,
		});
		assert.deepEqual(point, {
			blobs: ["/docs", "AU", "MEL", "brownmatter.ai", "nav"],
			doubles: [200],
			indexes: ["/docs"],
		});
	});

	it("drops a path that is not an HTML page the site serves", async () => {
		for (const path of ["/typo-a@b.example", "/og.png", "/_pv", "docs", "//evil.example/docs", "/docs?email=a@b.example", "/docs#x", 7, null]) {
			assert.equal(await navPingPoint({ request: ping({ path }), assets }), null, String(path));
		}
	});

	it("drops a cross-origin, origin-less, malformed, oversized or non-POST ping", async () => {
		const path = "/docs";
		assert.equal(await navPingPoint({ request: ping({ path }, { origin: "https://evil.example" }), assets }), null);
		assert.equal(await navPingPoint({ request: ping({ path }, {}), assets }), null);
		assert.equal(await navPingPoint({ request: ping("{oops"), assets }), null);
		assert.equal(await navPingPoint({ request: ping("null"), assets }), null);
		assert.equal(await navPingPoint({ request: ping({ path, pad: "x".repeat(600) }), assets }), null);
		assert.equal(await navPingPoint({ request: new Request(`${ORIGIN}/_pv`, { headers: { origin: ORIGIN } }), assets }), null);
	});

	/** An endless body, and what was read of it. */
	function endlessPing(headers = {}) {
		const seen = { pulled: 0, cancelled: false };
		const body = new ReadableStream(
			{
				pull(ctrl) {
					seen.pulled++;
					ctrl.enqueue(new Uint8Array(256).fill(32));
				},
				cancel() {
					seen.cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const init = { method: "POST", headers: { origin: ORIGIN, ...headers }, body, duplex: "half" };
		return { seen, request: new Request(`${ORIGIN}/_pv`, init) };
	}

	it("refuses a body declared over 512 bytes without reading it", async () => {
		const { seen, request } = endlessPing({ "content-length": "513" });
		assert.equal(await navPingPoint({ request, assets }), null);
		assert.equal(seen.pulled, 0);
	});

	it("stops reading past 512 bytes when the size is undeclared, understated or not a number", async () => {
		for (const headers of [{}, { "content-length": "20" }, { "content-length": "abc" }]) {
			const { seen, request } = endlessPing(headers);
			assert.equal(await navPingPoint({ request, assets }), null);
			assert.deepEqual(seen, { pulled: 3, cancelled: true });
		}
	});

	it("counts a ping whose declared size is not a number", async () => {
		const request = ping({ path: "/docs" }, { origin: ORIGIN, "content-length": "abc" });
		assert.equal(request.headers.get("content-length"), "abc");
		assert.notEqual(await navPingPoint({ request, assets }), null);
	});

	it("limits bytes, not characters: 512 bytes pass, 513 do not", async () => {
		const sized = (bytes) => {
			const empty = JSON.stringify({ path: "/docs", pad: "" }).length;
			const room = bytes - empty;
			return JSON.stringify({ path: "/docs", pad: "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2) });
		};
		for (const n of [512, 513]) assert.equal(new TextEncoder().encode(sized(n)).length, n);
		assert.notEqual(await navPingPoint({ request: ping(sized(512)), assets }), null);
		assert.equal(await navPingPoint({ request: ping(sized(513)), assets }), null);
	});
});

describe("recordNavPing", () => {
	it("writes valid pings only and always answers 204", async () => {
		const { points, dataset } = sink();
		const good = await recordNavPing(dataset, { request: ping({ path: "/privacy" }), assets });
		const bad = await recordNavPing(dataset, { request: ping({ path: "/nope" }), assets });
		assert.deepEqual([good.status, bad.status], [204, 204]);
		assert.equal(points.length, 1);
	});

	it("answers 204 without the binding or when it fails", async () => {
		assert.equal((await recordNavPing(undefined, { request: ping({ path: "/" }), assets })).status, 204);
		const broken = { writeDataPoint() { throw new Error("down"); } };
		assert.equal((await recordNavPing(broken, { request: ping({ path: "/" }), assets })).status, 204);
	});
});

describe("worker ping", () => {
	it("answers POST /_pv itself and counts the page change", async () => {
		const { points, dataset } = sink();
		const res = await worker.fetch(ping({ path: "/docs" }), { ASSETS: assets, PAGE_VIEWS: dataset });
		assert.equal(res.status, 204);
		assert.deepEqual(points.map((p) => [p.blobs[0], p.blobs[4]]), [["/docs", "nav"]]);
	});
});
