import type { GraphNode } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { gapAt, gapsIn, QUIET_GAP_MS, quietGaps, quietLabel, SKIP_HOLD_S, SKIP_LEAD_S, skipTarget, trackAxis, type Gap } from "./quiet";
import { buildTimeline, density } from "./timeline";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const H = 3_600_000;
const D = 24 * H;
const node = (id: string, createdAt: number): GraphNode => ({ id, title: id, type: "task", tags: [], degree: 1, createdAt: new Date(createdAt).toISOString() });

/** Births at T0, T0+10min, then three quiet days, then T0+3d+1h; now = T0+3d+3h. */
const timeline = () =>
	buildTimeline({
		nodes: [node("a", T0), node("b", T0 + 10 * 60_000), node("c", T0 + 3 * D + H)],
		parent: new Map(),
		events: [],
		now: T0 + 3 * D + 3 * H,
	});

describe("quiet stretches", () => {
	it("finds gaps longer than an hour, including the tail up to now", () => {
		const gaps = quietGaps(timeline());
		expect(gaps).toEqual([
			{ from: T0 + 10 * 60_000, to: T0 + 3 * D + H },
			{ from: T0 + 3 * D + H, to: T0 + 3 * D + 3 * H },
		]);
		expect(quietGaps(timeline(), 3 * H)).toHaveLength(1);
	});

	it("clips gaps to a window and finds the one containing t", () => {
		const gaps: Gap[] = [
			{ from: 0, to: 10 * H },
			{ from: 20 * H, to: 30 * H },
		];
		expect(gapsIn(gaps, 5 * H, 25 * H)).toEqual([
			{ from: 5 * H, to: 10 * H },
			{ from: 20 * H, to: 25 * H },
		]);
		expect(gapsIn(gaps, 9.5 * H, 25 * H, QUIET_GAP_MS)).toEqual([{ from: 20 * H, to: 25 * H }]);
		expect(gapAt(gaps, 5 * H)).toBe(0);
		expect(gapAt(gaps, 25 * H)).toBe(1);
		expect(gapAt(gaps, 15 * H)).toBe(-1);
		expect(gapAt(gaps, 10 * H)).toBe(-1); // an event's own moment isn't quiet
	});

	it("lingers after the last event, then jumps to just before the next", () => {
		const gaps: Gap[] = [{ from: 0, to: 10 * D }];
		const rate = 100 * 3600; // 100×: 100 hours of history a second
		const hold = SKIP_HOLD_S * 1000 * rate;
		const lead = SKIP_LEAD_S * 1000 * rate;
		expect(skipTarget(gaps, hold / 2, rate)).toBeNull();
		expect(skipTarget(gaps, hold + 1, rate)).toEqual({ to: 10 * D - lead, quiet: 10 * D });
		// Already past the landing point: keep playing.
		expect(skipTarget(gaps, 10 * D - lead / 2, rate)).toBeNull();
		// Outside any gap: nothing.
		expect(skipTarget(gaps, 11 * D, rate)).toBeNull();
	});

	it("never jumps a stretch that plays in the hold and lead anyway", () => {
		const rate = 1000 * 3600; // 1000×: ~42 days a second
		const gaps: Gap[] = [{ from: 0, to: 20 * D }];
		expect(skipTarget(gaps, 10 * D, rate)).toBeNull();
	});

	it("labels a jump in hours or days", () => {
		expect(quietLabel(3 * D)).toBe("3 quiet days");
		expect(quietLabel(1 * D + 13 * H)).toBe("2 quiet days");
		expect(quietLabel(36 * H)).toBe("2 quiet days");
		expect(quietLabel(5 * H)).toBe("5 quiet hours");
		expect(quietLabel(H)).toBe("1 quiet hour");
		expect(quietLabel(20 * H + 1)).toBe("20 quiet hours");
		expect(quietLabel(26 * H)).toBe("26 quiet hours");
	});
});

describe("the scrubber's compressed axis", () => {
	it("is linear without long quiet stretches", () => {
		const a = trackAxis(0, 100 * H, []);
		expect(a.toFrac(50 * H)).toBeCloseTo(0.5);
		expect(a.toTime(0.25)).toBeCloseTo(25 * H);
		expect(a.collapsed).toEqual([]);
	});

	it("collapses a long quiet stretch to a narrow band and round-trips", () => {
		const from = 0;
		const to = 10 * D;
		const a = trackAxis(from, to, [{ from: 1 * D, to: 9 * D }]);
		expect(a.collapsed).toHaveLength(1);
		const band = a.collapsed[0]!;
		expect(band.f1 - band.f0).toBeLessThan(0.02);
		expect(band.ms).toBe(8 * D);
		// The two active days share the rest of the track, evenly.
		expect(a.toFrac(1 * D)).toBeCloseTo(band.f0);
		expect(a.toFrac(9 * D)).toBeCloseTo(band.f1);
		expect(a.toFrac(to)).toBe(1);
		expect(band.f0).toBeCloseTo((1 - (band.f1 - band.f0)) / 2, 5);
		for (const t of [0, 0.5 * D, 1 * D, 5 * D, 9 * D, 9.5 * D, 10 * D]) expect(a.toTime(a.toFrac(t))).toBeCloseTo(t, -3);
		// Monotonic.
		let prev = -1;
		for (let f = 0; f <= 1; f += 0.01) {
			const t = a.toTime(f);
			expect(t).toBeGreaterThanOrEqual(prev);
			prev = t;
		}
	});

	it("leaves short gaps at their linear width", () => {
		const a = trackAxis(0, 100 * H, [{ from: 10 * H, to: 11.2 * H }]);
		expect(a.collapsed).toEqual([]);
	});

	it("bins the histogram on the compressed axis, inside the window", () => {
		const tl = timeline();
		const axis = trackAxis(tl.start, tl.end, quietGaps(tl));
		const { counts } = density(tl, 100, axis);
		expect(counts.reduce((s, n) => s + n, 0)).toBe(3);
		// Linear, the first two births (10 minutes apart in 75 hours) share the first bin;
		// with the quiet days collapsed, the active minutes spread across the track.
		expect(density(tl, 100).counts[0]).toBe(2);
		expect(counts[0]).toBe(1);
		expect(counts.findIndex((n, i) => i > 0 && n > 0)).toBeGreaterThan(50);
		const windowed = density(tl, 100, trackAxis(tl.start + 5 * 60_000, tl.end, []));
		expect(windowed.counts.reduce((s, n) => s + n, 0)).toBe(2);
	});
});
