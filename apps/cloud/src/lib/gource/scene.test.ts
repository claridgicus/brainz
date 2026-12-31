import { describe, expect, it } from "vitest";
import type { ActorState } from "./timeline.js";
import { actorAlpha, actorHome3, axisLabels, discBottomY, followedIds, isBeaming, isPerson, narrowTo, windows } from "./scene.js";

const actor = (over: Partial<ActorState> = {}): ActorState => ({ name: "herdr:x", target: "t", lastAt: 0, lastKind: "edited", holding: new Set(), ...over });

describe("gource scene helpers", () => {
	it("labels a short window by time of day and a long one by date", () => {
		const from = new Date(2026, 11, 15, 9, 0).getTime();
		const short = axisLabels(from, from + 4 * 3_600_000);
		expect(short).toHaveLength(5);
		expect(short[0]).toMatch(/15 Dec 09:00/);
		expect(short.slice(1)).toEqual(["10:00", "11:00", "12:00", "13:00"]);
		const long = axisLabels(from, from + 40 * 86_400_000);
		expect(long[0]).toMatch(/15 Dec/);
		expect(new Set(long).size).toBe(5);
	});

	it("scales pulse/beam/fade windows with the rate, with live floors", () => {
		const live = windows(1);
		expect(live.pulse).toBe(20_000);
		expect(live.fade).toBe(30 * 60_000);
		const fast = windows(3_600_000);
		expect(fast.beam).toBe(3 * 3_600_000 * 1000);
	});

	it("keeps actors holding a task, fades idle ones and beams only at fresh touches", () => {
		const w = { beam: 100, fade: 1000 };
		expect(actorAlpha(actor({ holding: new Set(["t"]) }), 99_999, w)).toBe(1);
		expect(actorAlpha(actor(), 50, w)).toBe(1);
		expect(actorAlpha(actor(), 600, w)).toBeCloseTo(0.5, 5);
		expect(actorAlpha(actor(), 5000, w)).toBe(0);
		expect(isBeaming(actor(), 50, w)).toBe(true);
		expect(isBeaming(actor(), 500, w)).toBe(false);
		expect(isBeaming(actor({ holding: new Set(["t"]) }), 500, w)).toBe(true);
	});

	it("tells agents (runner:lane) from people", () => {
		expect(isPerson("herdr:gource")).toBe(false);
		expect(isPerson("james")).toBe(true);
	});

	it("parks an actor just outside what it touches, further out when idle", () => {
		const t = { x: 0, y: 0, z: 3.3 };
		const busy = actorHome3(t, "herdr:a", false);
		const idle = actorHome3(t, "herdr:a", true);
		expect(Math.hypot(...busy)).toBeGreaterThan(3.3);
		expect(Math.hypot(...idle)).toBeGreaterThan(Math.hypot(...busy));
		expect(actorHome3(t, "herdr:a", false)).toEqual(busy);
		expect(actorHome3(t, "herdr:b", false)).not.toEqual(busy);
	});
});

describe("the vault name under its disc", () => {
	const fov = 42;
	const h = 900;
	const t = Math.tan(((fov / 2) * Math.PI) / 180);
	const centreY = (c: { y: number; z: number }) => ((1 - c.y / -c.z / t) / 2) * h;

	it("puts the disc's bottom edge one projected radius below its centre, on axis", () => {
		const c = { y: 0, z: -10 };
		expect(discBottomY(c, 1, fov, h) - centreY(c)).toBeCloseTo(h / (2 * t * 10));
	});

	it("off axis, uses the view depth, not the straight-line distance (zoomed toward a corner)", () => {
		// The core near the top of the screen after a zoom toward the pointer: 3 units up, 4 deep.
		const c = { y: 3, z: -4 };
		const radiusPx = discBottomY(c, 0.28, fov, h) - centreY(c);
		const byDistance = (0.28 * h) / (2 * t * Math.hypot(3, 4));
		expect(radiusPx).toBeCloseTo((0.28 * h) / (2 * t * 4));
		expect(radiusPx).toBeGreaterThan(byDistance * 1.2);
	});

	it("narrows to what an actor touched or holds, each with its path to the vault", () => {
		const nodes = ["d", "f", "t1", "t2", "f2"].map((id) => ({ id, title: id, type: "task", tags: [], degree: 1 }));
		const edges = [["f", "d"], ["t1", "f"], ["t2", "f"], ["f2", "d"]].map(([from, to]) => ({ from: from!, to: to!, relation: "part_of" }));
		const parent = new Map(edges.map((e) => [e.from, e.to]));
		const stream = [
			{ at: 1, concept: "t1", kind: "taken" as const, actor: "a" },
			{ at: 2, concept: "f2", kind: "edited" as const, actor: "b" },
		];
		const mine = narrowTo(nodes, edges, followedIds(stream, new Map(), parent, "a"));
		expect(mine.nodes.map((n) => n.id)).toEqual(["d", "f", "t1"]);
		expect(mine.edges).toHaveLength(2);
		// A task they held before the history began counts too.
		expect(followedIds(stream, new Map([["t2", "b"]]), parent, "b")).toEqual(["d", "f", "f2", "t2"]);
		expect(followedIds(stream, new Map(), parent, "nobody")).toEqual([]);
	});
});
