import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TYPE_COLORS } from "#lib/graph-data.ts";
import { DARK, DARK_NODE, gourcePalette, sceneColor, withAlpha } from "./palette";

/** The `:root[data-theme="dark"]` block of app.css, as token → value. */
function darkTokens(): Map<string, string> {
	const css = readFileSync(new URL("../../app.css", import.meta.url), "utf8");
	const start = css.indexOf(':root[data-theme="dark"]');
	expect(start).toBeGreaterThan(-1);
	const block = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
	const out = new Map<string, string>();
	for (const m of block.matchAll(/--([\w-]+):\s*([^;]+);/g)) out.set(m[1]!, m[2]!.trim().toLowerCase());
	return out;
}

describe("gource palette", () => {
	it("mirrors the dark theme's node tokens", () => {
		const tokens = darkTokens();
		for (const [key, value] of Object.entries(DARK_NODE)) expect(tokens.get(`node-${key}`), key).toBe(value);
	});

	it("mirrors the dark theme's other tokens", () => {
		const tokens = darkTokens();
		expect(tokens.get("bg-deep")).toBe(DARK.ground);
		expect(tokens.get("text")).toBe(DARK.text);
		expect(tokens.get("text-dim")).toBe(DARK.dim);
		expect(tokens.get("accent")).toBe(DARK.accent);
		expect(tokens.get("live")).toBe(DARK.live);
		expect(tokens.get("warn")).toBe(DARK.warn);
		expect(tokens.get("st-done")).toBe(DARK.done);
	});

	it("keeps dark tokens for seeded built-ins and passes user colours through", () => {
		const p = gourcePalette([
			{ key: "feature", label: "Feature", color: TYPE_COLORS.feature!, weight: 80, order: 1 },
			{ key: "decision", label: "Decision", color: "#123456", weight: 60, order: 2 },
			{ key: "incident", label: "Incident", color: "#abc", weight: 40, order: 3 },
			{ key: "weird", label: "Weird", color: "var(--x)", weight: 40, order: 4 },
		] as never);
		expect(p.feature).toBe(DARK_NODE.feature);
		expect(p.decision).toBe("#123456");
		expect(p.incident).toBe("#aabbcc");
		expect(p.weird).toBe(DARK_NODE.pending);
		expect(sceneColor("nope", p)).toBe(DARK_NODE.pending);
		expect(sceneColor("constructor", p)).toBe(DARK_NODE.pending);
	});

	it("builds rgba strings", () => {
		expect(withAlpha("#ff0080", 0.5)).toBe("rgba(255,0,128,0.5)");
		expect(withAlpha("#fff", 2)).toBe("rgba(255,255,255,1)");
	});
});
