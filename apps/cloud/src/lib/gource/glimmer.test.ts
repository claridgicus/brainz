import { describe, expect, it } from "vitest";
import { GLIMMER_CAP, GLIMMER_MAX, glimmerOf, inDegrees } from "./glimmer";
import { DONE, INTRO_MS, introFrame } from "./intro";

const edge = (from: string, to: string, relation = "related_to") => ({ from, to, relation });

describe("glimmer", () => {
	it("counts distinct concepts referencing each concept", () => {
		const deg = inDegrees([edge("a", "hub"), edge("b", "hub"), edge("a", "hub", "part_of"), edge("hub", "hub"), edge("hub", "a")]);
		expect(deg.get("hub")).toBe(2);
		expect(deg.get("a")).toBe(1);
		expect(deg.get("b")).toBeUndefined();
	});

	it("leaves unreferenced concepts still and grows on a capped log scale", () => {
		expect(glimmerOf("leaf", 0)).toMatchObject({ amp: 0, freq: 0 });
		const one = glimmerOf("x", 1).amp;
		const four = glimmerOf("x", 4).amp;
		const cap = glimmerOf("x", GLIMMER_CAP).amp;
		expect(one).toBeGreaterThan(0);
		expect(four).toBeGreaterThan(one);
		expect(cap).toBeCloseTo(GLIMMER_MAX);
		expect(glimmerOf("x", 10_000).amp).toBeCloseTo(GLIMMER_MAX);
		// Log scale: the first references count most.
		expect(four - one).toBeGreaterThan(glimmerOf("x", 16).amp - glimmerOf("x", 13).amp);
		expect(glimmerOf("x", GLIMMER_CAP).freq).toBeGreaterThan(glimmerOf("x", 1).freq);
	});

	it("gives every concept its own stable phase", () => {
		expect(glimmerOf("a", 3).phase).toBe(glimmerOf("a", 3).phase);
		const phases = new Set(Array.from({ length: 50 }, (_, i) => glimmerOf(`c${i}`, 3).phase.toFixed(3)));
		expect(phases.size).toBeGreaterThan(45);
	});
});

describe("entry intro", () => {
	it("starts with the core and the shells drawn in, and ends settled", () => {
		const f0 = introFrame(0);
		expect(f0.done).toBe(false);
		expect(f0.vault).toBe(0);
		expect(f0.shellAlpha).toEqual([0, 0, 0]);
		expect(f0.edges).toBe(0);
		expect(f0.distance).toBeGreaterThan(1);
		expect(introFrame(INTRO_MS)).toBe(DONE);
		expect(introFrame(INTRO_MS * 5)).toBe(DONE);
	});

	it("assembles core → middle → outer, with the links last", () => {
		const f = introFrame(INTRO_MS * 0.3);
		expect(f.vault).toBe(1);
		expect(f.shellAlpha[0]).toBeGreaterThan(f.shellAlpha[1]);
		expect(f.shellAlpha[1]).toBeGreaterThan(f.shellAlpha[2]);
		expect(f.edges).toBe(0);
		const late = introFrame(INTRO_MS * 0.9);
		expect(late.shellAlpha.every((a) => a > 0.95)).toBe(true);
		expect(late.edges).toBeGreaterThan(0);
		expect(late.edges).toBeLessThan(1);
		// Ease-out: more than half-way at the half-way mark.
		const mid = introFrame(INTRO_MS * (0.1 + 0.21));
		expect(mid.shellAlpha[0]).toBeGreaterThan(0.5);
	});
});
