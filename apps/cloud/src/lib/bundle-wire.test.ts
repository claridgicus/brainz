import { describe, expect, it } from "vitest";
import { packInputs, packResult, unpackInputs, unpackResult } from "./bundle-wire";
import type { BundleInput, BundleResult } from "./graph-bundle";

describe("bundle wire format", () => {
	it("round-trips bundle inputs, optional fields included", () => {
		const inputs: BundleInput[] = [
			{ key: "a|x|b", a: { x: 1, y: 2, r: 3, group: "@c:one", gx: 4, gy: 5, gR: 6, hub: 2 }, b: { x: -1, y: -2, r: 7, group: "@c:two", gx: 8, gy: 9, gR: 10 }, strands: 3, arrow: true, weight: 5, viaHub: true },
			{ key: "~bubble:@c:one|node:z", a: { x: 0.5, y: 0.25, r: 1, group: "@c:one", gx: 0, gy: 0, gR: 1 }, b: { x: 9, y: 9, r: 1, group: "z", gx: 9, gy: 9, gR: 1, hub: 0 }, strands: 1 },
		];
		const packed = packInputs(inputs);
		expect(packed.groups).toEqual(["@c:one", "@c:two", "z"]);
		expect(unpackInputs(packed)).toEqual(inputs);
	});

	it("round-trips a bundle result", () => {
		const res: BundleResult = {
			paths: new Map([["k1", "M0,0L1,1"], ["k2", "M2,2C3,3 4,4 5,5"]]),
			mids: new Map([["k1", { x: 0.5, y: 0.5 }]]),
			ties: [{ x1: 1, y1: 2, x2: 3, y2: 4 }],
			trunks: [{ x: 7, y: 8, count: 12 }],
			bundles: 2,
		};
		expect(unpackResult(packResult(res))).toEqual(res);
	});
});
