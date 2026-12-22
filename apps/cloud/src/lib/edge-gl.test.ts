import { describe, expect, it } from "vitest";
import { packSegments, sameStrokes, setCaps, SlotBuffer, tessellate } from "./edge-gl";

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

	it("gives no geometry for a command it doesn't draw, rather than misreading it", () => {
		expect(tessellate("M0,0l10,0")).toEqual([]);
		expect(tessellate("M0,0H10")).toEqual([]);
		expect(tessellate("M0,0A5,5 0 0 1 10,0")).toEqual([]);
	});
	it("reads the number forms the edge generators write", () => {
		expect(tessellate("M-1.5,2.25L.5,-3e1")).toEqual([[-1.5, 2.25, 0.5, -30]]);
	});
});

describe("packSegments", () => {
	it("packs one instance per segment with its width and colour", () => {
		const out = packSegments([{ d: "M0,0L1,0L1,1", rgba: [1, 0.5, 0, 0.8], width: 2, widthSw: 1.5 }]);
		expect(out).toHaveLength(2 * 11);
		expect(Array.from(out.slice(0, 11))).toEqual([0, 0, 1, 0, 2, 1.5, 1, 0.5, 0, Math.fround(0.8), 0]);
		expect(Array.from(out.slice(11, 15))).toEqual([1, 0, 1, 1]);
	});

	it("packs into the front of a bigger buffer, and reuses cached tessellations", () => {
		const buf = new Float32Array(100).fill(7);
		const cache = new Map<string, Float32Array>();
		const out = packSegments([{ d: "M0,0L1,0", rgba: [1, 1, 1, 1], width: 1 }], cache, buf);
		expect(out).toHaveLength(11);
		expect(out.buffer).toBe(buf.buffer);
		expect(buf[11]).toBe(7);
		expect(Array.from(cache.get("M0,0L1,0")!)).toEqual([0, 0, 1, 0]);
		// A cached path isn't re-read: the cache's geometry is what gets packed.
		cache.set("M0,0L1,0", new Float32Array([5, 5, 6, 6]));
		expect(Array.from(packSegments([{ d: "M0,0L1,0", rgba: [1, 1, 1, 1], width: 1 }], cache).slice(0, 4))).toEqual([5, 5, 6, 6]);
	});
});

describe("sameStrokes", () => {
	const a = { d: "M0,0L1,0", rgba: [1, 0, 0, 1] as [number, number, number, number], width: 1, widthSw: 0.5, round: false };
	it("matches the same paths with the same look", () => {
		expect(sameStrokes([a], [{ ...a, rgba: [1, 0, 0, 1] }])).toBe(true);
	});
	it("notices a moved path, a restyle or a different count", () => {
		expect(sameStrokes([a], [{ ...a, d: "M0,0L2,0" }])).toBe(false);
		expect(sameStrokes([a], [{ ...a, rgba: [1, 0, 0, 0.5] }])).toBe(false);
		expect(sameStrokes([a], [{ ...a, round: true }])).toBe(false);
		expect(sameStrokes([a], [a, a])).toBe(false);
	});
});

describe("round caps", () => {
	it("caps only the ends of each polyline, never a joint", () => {
		const out = packSegments([{ d: "M0,0L1,0L1,1L2,1 M5,5L6,5", rgba: [1, 1, 1, 0.5], width: 1, round: true }]);
		const caps = Array.from({ length: out.length / 11 }, (_, j) => out[j * 11 + 10]);
		expect(caps).toEqual([1, 0, 2, 3]);
	});
	it("butt strokes carry no caps", () => {
		const out = packSegments([{ d: "M0,0L1,0L1,1", rgba: [1, 1, 1, 1], width: 1 }]);
		setCaps(out, 0, 2, false);
		expect([out[10], out[21]]).toEqual([0, 0]);
	});
});

describe("SlotBuffer", () => {
	const red = { rgba: [1, 0, 0, 1] as [number, number, number, number], width: 2 };
	const blue = { rgba: [0, 0, 1, 1] as [number, number, number, number], width: 2 };
	const A = { name: "a" };
	const B = { name: "b" };
	const alpha = (b: SlotBuffer, seg: number) => b.data[seg * 11 + 9];

	it("appends new edges, restyles in place, and moves a changed or raised one to the top", () => {
		const b = new SlotBuffer();
		b.sync([
			{ id: A, d: "M0,0L10,0", style: red, key: "r", seq: 1 },
			{ id: B, d: "M0,5L10,5", style: red, key: "r", seq: 1 },
		]);
		expect(b.hw).toBe(2);
		expect(b.hit(5, 0.5, 1)).toBe(A);
		b.takeDirty();
		// Restyle: same slot, only its range dirty.
		b.sync([
			{ id: A, d: "M0,0L10,0", style: blue, key: "b", seq: 1 },
			{ id: B, d: "M0,5L10,5", style: red, key: "r", seq: 1 },
		]);
		expect(b.hw).toBe(2);
		expect(b.data[8]).toBe(1); // A's blue
		expect(b.takeDirty()).toEqual([0, 11]);
		// A new path: A's old range goes transparent, the new one is appended.
		b.sync([
			{ id: A, d: "M0,0L0,10", style: blue, key: "b", seq: 1 },
			{ id: B, d: "M0,5L10,5", style: red, key: "r", seq: 1 },
		]);
		expect(b.hw).toBe(3);
		expect(alpha(b, 0)).toBe(0);
		expect(b.hit(5, 0.5, 1)).toBeNull(); // the hole is not hit
		expect(b.hit(0.5, 8, 1)).toBe(A);
		// A raise (seq bump): B moves to the top.
		b.sync([
			{ id: A, d: "M0,0L0,10", style: blue, key: "b", seq: 1 },
			{ id: B, d: "M0,5L10,5", style: red, key: "r", seq: 2 },
		]);
		expect(b.hw).toBe(4);
		expect(b.hit(5, 5.5, 1)).toBe(B);
	});

	it("drops removed edges and compacts once holes are half the buffer", () => {
		const b = new SlotBuffer();
		const ids = Array.from({ length: 3000 }, (_, i) => ({ i }));
		b.sync(ids.map((id, i) => ({ id, d: `M${i},0L${i},1`, style: red, key: "r", seq: 1 })));
		expect(b.hw).toBe(3000);
		const keep = ids.slice(0, 1000);
		b.sync(keep.map((id, i) => ({ id, d: `M${i},0L${i},1`, style: red, key: "r", seq: 1 })));
		expect(b.size).toBe(1000);
		expect(b.hw).toBe(1000); // compacted: 2000 holes > half
		expect(b.hit(500, 0.5, 0.2)).toBe(keep[500]);
	});

	it("never picks a drawn-only edge (a cable tie), so hover reaches the strand under it", () => {
		const b = new SlotBuffer();
		const tie = { tie: true };
		b.sync([
			{ id: A, d: "M0,0L10,0", style: red, key: "r", seq: 1 },
			{ id: tie, d: "M5,-1L5,1", style: red, key: "r", seq: 1, pickable: false },
		]);
		expect(b.hit(5, 0, 1)).toBe(A);
		expect(b.hit(5, 0.9, 0.2)).toBeNull();
	});

	it("keeps removed edges drawn until their replacements are all in (keepGone)", () => {
		const b = new SlotBuffer();
		b.sync([{ id: A, d: "M0,0L10,0", style: red, key: "r", seq: 1 }]);
		const next = [{ id: B, d: "M0,5L10,5", style: red, key: "r", seq: 1 }];
		let t = 0;
		// Over budget at once: B isn't in yet, so A still shows.
		expect(b.sync(next, 5, () => (t += 10), true)).toBe(false);
		expect(b.hit(5, 0, 1)).toBe(A);
		expect(b.sync(next, Infinity, () => 0, true)).toBe(true);
		expect(b.hit(5, 0, 1)).toBeNull();
		expect(b.hit(5, 5, 1)).toBe(B);
	});

	it("leaves new path data past the tessellation budget for the next call", () => {
		const b = new SlotBuffer();
		let t = 0;
		const done = b.sync(
			[
				{ id: A, d: "M0,0L10,0", style: red, key: "r", seq: 1 },
				{ id: B, d: "M0,5L10,5", style: red, key: "r", seq: 1 },
			],
			5,
			() => (t += 3),
		);
		expect(done).toBe(false);
		expect(b.size).toBe(1);
	});
});
