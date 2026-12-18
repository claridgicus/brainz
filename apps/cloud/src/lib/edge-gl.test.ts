import { describe, expect, it } from "vitest";
import { packSegments, tessellate } from "./edge-gl";

describe("tessellate", () => {
	it("keeps straight lines and chevrons as their points", () => {
		expect(tessellate("M0,0L10,0")).toEqual([[0, 0, 10, 0]]);
		// straightPath + chevron: two subpaths.
		expect(tessellate("M0,0L10,0M8,-2L10,0L8,2")).toEqual([[0, 0, 10, 0], [8, -2, 10, 0, 8, 2]]);
	});

	it("splits cubic and quadratic curves, ending exactly on the end point", () => {
		const [c] = tessellate("M0,0C0,10 10,10 10,0", 4);
		expect(c).toHaveLength(2 + 4 * 2);
		expect(c!.slice(-2)).toEqual([10, 0]);
		const [q] = tessellate("M0,0Q5,10 10,0", 4);
		expect(q!.slice(-2)).toEqual([10, 0]);
		// The midpoint of the quadratic sits at half its control's height.
		expect(q![4 + 1]).toBeCloseTo(5);
	});

	it("chains several curves and closes with Z", () => {
		const [p] = tessellate("M0,0C1,1 2,1 3,0C4,-1 5,-1 6,0", 2);
		expect(p!.slice(-2)).toEqual([6, 0]);
		const [z] = tessellate("M0,0L4,0L4,4Z");
		expect(z!.slice(-2)).toEqual([0, 0]);
	});

	it("reads the number forms the edge generators write", () => {
		expect(tessellate("M-1.5,2.25L.5,-3e1")).toEqual([[-1.5, 2.25, 0.5, -30]]);
	});
});

describe("packSegments", () => {
	it("packs one instance per segment with its width and colour", () => {
		const out = packSegments([{ d: "M0,0L1,0L1,1", rgba: [1, 0.5, 0, 0.8], width: 2 }]);
		expect(out).toHaveLength(2 * 9);
		expect(Array.from(out.slice(0, 9))).toEqual([0, 0, 1, 0, 2, 1, 0.5, 0, Math.fround(0.8)]);
		expect(Array.from(out.slice(9, 13))).toEqual([1, 0, 1, 1]);
	});
});
