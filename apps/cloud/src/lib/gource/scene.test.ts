import { describe, expect, it } from "vitest";
import type { ActorState } from "./timeline";
import { actorAlpha, actorHome3, axisLabels, isBeaming, isPerson, windows } from "./scene";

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
