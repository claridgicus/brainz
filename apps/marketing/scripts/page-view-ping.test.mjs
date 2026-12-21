// node --test: the client half of first-party page counting
// (src/lib/page-view-ping.ts, run straight from TypeScript by Node's type stripping).
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { navPingBody, pingPageView } from "../src/lib/page-view-ping.ts";

const at = (path) => ({ url: new URL(`https://brownmatter.ai${path}`), route: { id: null }, params: {} });
const nav = (type, from, to) => ({ type, from, to });

describe("navPingBody", () => {
	it("sends the new page's path, without query or hash", () => {
		assert.equal(navPingBody(nav("link", at("/"), at("/docs?utm=x#a")), 200), JSON.stringify({ path: "/docs" }));
		for (const type of ["popstate", "goto"]) assert.notEqual(navPingBody(nav(type, at("/"), at("/privacy")), 200), null);
	});

	it("skips the first load, same-path changes, error pages and missing targets", () => {
		assert.equal(navPingBody(nav("enter", null, at("/")), 200), null);
		assert.equal(navPingBody(nav("link", at("/docs"), at("/docs#install")), 200), null);
		assert.equal(navPingBody(nav("link", at("/"), at("/typo")), 404), null);
		assert.equal(navPingBody(nav("link", at("/"), null), 200), null);
	});
});

describe("pingPageView", () => {
	const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	afterEach(() => {
		if (original) Object.defineProperty(globalThis, "navigator", original);
	});
	const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true });

	it("beacons the body to /_pv", () => {
		const calls = [];
		setNavigator({ sendBeacon: (...args) => calls.push(args) });
		pingPageView(nav("link", at("/"), at("/support")), 200);
		assert.deepEqual(calls, [["/_pv", JSON.stringify({ path: "/support" })]]);
	});

	it("never throws without beacon support or when it fails", () => {
		setNavigator({});
		assert.doesNotThrow(() => pingPageView(nav("link", at("/"), at("/support")), 200));
		setNavigator({
			sendBeacon() {
				throw new Error("blocked");
			},
		});
		assert.doesNotThrow(() => pingPageView(nav("link", at("/"), at("/support")), 200));
	});
});
