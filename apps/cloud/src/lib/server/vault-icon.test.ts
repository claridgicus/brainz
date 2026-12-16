import { describe, expect, it } from "vitest";
import { fetchProjectIcon, iconCandidates, iconHeaders, isPrivateHost, MAX_ICON_BYTES, normalizeWebsite, sanitizeSvg, sniffIcon } from "./vault-icon";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const ICO = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]);

describe("project website", () => {
	it("normalizes a bare host to https and clears on empty", () => {
		expect(normalizeWebsite("example.com")).toEqual({ website: "https://example.com/" });
		expect(normalizeWebsite("  http://Example.com/app#top ")).toEqual({ website: "http://example.com/app" });
		expect(normalizeWebsite("")).toEqual({ website: null });
		expect(normalizeWebsite(null)).toEqual({ website: null });
	});

	it("refuses other schemes, credentials and private hosts", () => {
		for (const bad of ["ftp://example.com", "javascript:alert(1)", "https://user:pw@example.com", "localhost:8080", "http://127.0.0.1", "http://10.1.2.3", "http://192.168.0.1", "http://169.254.169.254", "http://[::1]/", "http://intranet", "https://printer.local"])
			expect(normalizeWebsite(bad), bad).toHaveProperty("error");
	});

	it("knows private hosts", () => {
		expect(isPrivateHost("172.20.0.1")).toBe(true);
		expect(isPrivateHost("172.32.0.1")).toBe(false);
		expect(isPrivateHost("example.com")).toBe(false);
		expect(isPrivateHost("fd00::1")).toBe(true);
	});
});

describe("finding the icon", () => {
	it("prefers SVG, then the largest raster, then /favicon.ico", () => {
		const html = `<html><head>
			<link rel="icon" href="/fav-16.png" sizes="16x16">
			<link rel="apple-touch-icon" href="/touch.png">
			<link rel="mask-icon" href="/mask.svg" color="#000">
			<link rel="icon" type="image/png" sizes="192x192" href="https://cdn.example.com/192.png">
			<link rel='shortcut icon' href='/logo.svg'>
			<link rel="stylesheet" href="/x.css">
		</head></html>`;
		expect(iconCandidates(html, "https://example.com/app/")).toEqual([
			"https://example.com/logo.svg",
			"https://cdn.example.com/192.png",
			"https://example.com/touch.png",
			"https://example.com/fav-16.png",
			"https://example.com/favicon.ico",
		]);
		expect(iconCandidates("", "https://example.com/")).toEqual(["https://example.com/favicon.ico"]);
		expect(iconCandidates(`<link rel="icon" href="javascript:alert(1)">`, "https://example.com/")).toEqual(["https://example.com/favicon.ico"]);
	});

	it("sniffs the bytes, never the header", () => {
		expect(sniffIcon(PNG)).toBe("image/png");
		expect(sniffIcon(ICO)).toBe("image/x-icon");
		expect(sniffIcon(new TextEncoder().encode(`<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>`))).toBe("image/svg+xml");
		expect(sniffIcon(new TextEncoder().encode("<html><body>not an icon</body></html>"))).toBeNull();
	});

	it("makes an SVG inert", () => {
		const evil = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><foreignObject><div/></foreignObject><image href="https://evil.example/x.png"/><a xlink:href="javascript:alert(3)"><circle r="4" onclick="x()"/></a><rect style="fill:url(https://evil.example/p)" fill="url(#g)"/></svg>`;
		const clean = sanitizeSvg(evil)!;
		expect(clean).not.toMatch(/script|onload|onclick|foreignObject|evil\.example|javascript:/i);
		expect(clean).toContain("<circle");
		expect(clean).toContain("url(#g)");
		expect(sanitizeSvg(`<!DOCTYPE svg [<!ENTITY x "y">]><svg/>`)).toBeNull();
	});

	it("reads the page's icon link, checks it and falls back to /favicon.ico", async () => {
		const seen: string[] = [];
		const fetchFn = async (url: string) => {
			seen.push(url);
			if (url === "https://example.com/") return new Response(`<link rel="icon" href="/big.png" sizes="64x64">`, { headers: { "content-type": "text/html" } });
			if (url === "https://example.com/big.png") return new Response("<html>a 404 page served as 200</html>", { headers: { "content-type": "image/png" } });
			if (url === "https://example.com/favicon.ico") return new Response(ICO, { headers: { "content-type": "image/x-icon" } });
			return new Response("nope", { status: 404 });
		};
		const icon = await fetchProjectIcon("https://example.com/", fetchFn);
		expect(icon?.contentType).toBe("image/x-icon");
		expect(seen).toEqual(["https://example.com/", "https://example.com/big.png", "https://example.com/favicon.ico"]);
	});

	it("refuses an icon over the size cap, and finds nothing on a dead site", async () => {
		const big = new Uint8Array(MAX_ICON_BYTES + 10);
		big.set(PNG);
		expect(await fetchProjectIcon("https://example.com/", async (url) => (url.endsWith(".ico") ? new Response(big) : new Response("", { status: 500 })))).toBeNull();
		expect(
			await fetchProjectIcon("https://example.com/", async () => {
				throw new TypeError("network down");
			}),
		).toBeNull();
	});

	it("follows redirects by hand, re-checking every hop", async () => {
		const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
		const seen: string[] = [];
		const via = (routes: Record<string, () => Response>) => async (url: string, init?: RequestInit) => {
			seen.push(url);
			expect(init?.redirect).toBe("manual");
			return (routes[url] ?? (() => new Response("", { status: 404 })))();
		};
		// A public redirect is followed, and the page's links resolve against where it landed.
		const ok = await fetchProjectIcon(
			"https://example.com/",
			via({
				"https://example.com/": () => redirect("https://www.example.com/home"),
				"https://www.example.com/home": () => new Response(`<link rel="icon" href="i.png">`, { headers: { "content-type": "text/html" } }),
				"https://www.example.com/i.png": () => new Response(PNG),
			}),
		);
		expect(ok?.contentType).toBe("image/png");
		// A redirect into a private address is refused, for the page and for an icon.
		seen.length = 0;
		const inward = await fetchProjectIcon(
			"https://example.com/",
			via({
				"https://example.com/": () => redirect("http://169.254.169.254/latest/meta-data/"),
				"https://example.com/favicon.ico": () => redirect("http://127.0.0.1/favicon.ico"),
			}),
		);
		expect(inward).toBeNull();
		expect(seen.some((u) => /169\.254|127\.0\.0\.1/.test(u))).toBe(false);
		// At most three hops.
		seen.length = 0;
		const loop = await fetchProjectIcon(
			"https://example.com/",
			via({
				"https://example.com/": () => new Response("", { status: 500 }),
				"https://example.com/favicon.ico": () => redirect("https://a.example/1"),
				"https://a.example/1": () => redirect("https://a.example/2"),
				"https://a.example/2": () => redirect("https://a.example/3"),
				"https://a.example/3": () => redirect("https://a.example/4"),
				"https://a.example/4": () => new Response(PNG),
			}),
		);
		expect(loop).toBeNull();
		expect(seen).not.toContain("https://a.example/4");
	});

	it("serves icons inert", () => {
		const h = iconHeaders({ contentType: "image/svg+xml", bytes: new Uint8Array() });
		expect(h["content-security-policy"]).toContain("sandbox");
		expect(h["x-content-type-options"]).toBe("nosniff");
	});
});

describe("the icon cache", async () => {
	const { createDb } = await import("./db");
	const { fakeD1, seedOwner } = await import("./fake-d1.testutil");
	const { ICON_RETRY_MS, ICON_TTL_MS, vaultIcon } = await import("./vault-icon");
	const setup = () => {
		const d1 = fakeD1();
		seedOwner(d1, "u1", "v1");
		return { d1, db: createDb(d1 as never) };
	};
	const counting = (body: () => Response) => {
		const fn = async (_url: string) => (fn.calls++, body());
		fn.calls = 0;
		return fn;
	};
	const T = Date.parse("2026-12-16T00:00:00.000Z");

	it("fetches once, then serves the cache until it is a week old", async () => {
		const { db } = setup();
		const f = counting(() => new Response(PNG));
		const v = { id: "v1", website: "https://example.com/" };
		expect((await vaultIcon(db, v, f, T))?.contentType).toBe("image/png");
		const calls = f.calls;
		expect(Array.from((await vaultIcon(db, v, f, T + 1000))!.bytes)).toEqual(Array.from(PNG));
		expect(f.calls).toBe(calls);
		await vaultIcon(db, v, f, T + ICON_TTL_MS + 1);
		expect(f.calls).toBeGreaterThan(calls);
	});

	it("refetches for a changed website, and returns null without one", async () => {
		const { db } = setup();
		const f = counting(() => new Response(PNG));
		await vaultIcon(db, { id: "v1", website: "https://a.example/" }, f, T);
		const calls = f.calls;
		await vaultIcon(db, { id: "v1", website: "https://b.example/" }, f, T + 1000);
		expect(f.calls).toBeGreaterThan(calls);
		expect(await vaultIcon(db, { id: "v1", website: null }, f, T)).toBeNull();
	});

	it("keeps the last good icon when a refresh fails, and remembers a failure for a day", async () => {
		const { db } = setup();
		const v = { id: "v1", website: "https://example.com/" };
		await vaultIcon(db, v, counting(() => new Response(PNG)), T);
		const down = counting(() => new Response("", { status: 503 }));
		expect((await vaultIcon(db, v, down, T + ICON_TTL_MS + 1))?.contentType).toBe("image/png");
		const { db: db2 } = setup();
		const dead = counting(() => new Response("", { status: 404 }));
		expect(await vaultIcon(db2, v, dead, T)).toBeNull();
		const calls = dead.calls;
		expect(await vaultIcon(db2, v, dead, T + ICON_RETRY_MS / 2)).toBeNull();
		expect(dead.calls).toBe(calls);
	});
});
