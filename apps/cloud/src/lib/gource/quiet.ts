// Replay's quiet-time skipping (SPEC-CLOUD "Gource mode", replay): stretches
// of vault history with no births or events are not played as empty time.
// Like Gource's auto-skip, the scene lingers a moment after the last event,
// then jumps to just before the next one; the scrubber compresses the same
// stretches so its histogram isn't mostly empty. Pure and deterministic.

import type { Timeline } from "./timeline";

/** Quiet stretches shorter than this (vault time) always play. */
export const QUIET_GAP_MS = 3_600_000;
/** Real seconds the scene lingers after the last event before it jumps (touches finish pulsing). */
export const SKIP_HOLD_S = 0.8;
/** Real seconds before the next event the jump lands (the next touch is seen arriving). */
export const SKIP_LEAD_S = 0.25;

export interface Gap {
	/** The last event before the quiet stretch (epoch ms). */
	from: number;
	/** The next event after it (or the timeline's end). */
	to: number;
}

/**
 * The quiet stretches of a timeline longer than `minMs`, in time order: the
 * gaps between consecutive stream events, plus the stretch from the last
 * event to the timeline's end (now).
 */
export function quietGaps(timeline: Timeline, minMs = QUIET_GAP_MS): Gap[] {
	const out: Gap[] = [];
	const s = timeline.stream;
	for (let k = 1; k < s.length; k++) {
		const a = s[k - 1]!.at;
		const b = s[k]!.at;
		if (b - a > minMs) out.push({ from: a, to: b });
	}
	const last = s.length > 0 ? s[s.length - 1]!.at : timeline.start;
	if (timeline.end - last > minMs) out.push({ from: last, to: timeline.end });
	return out;
}

/** The gaps clipped to a window [from, to] (parts shorter than `minMs` dropped). */
export function gapsIn(gaps: readonly Gap[], from: number, to: number, minMs = QUIET_GAP_MS): Gap[] {
	const out: Gap[] = [];
	for (const g of gaps) {
		const a = Math.max(from, g.from);
		const b = Math.min(to, g.to);
		if (b - a > minMs) out.push({ from: a, to: b });
	}
	return out;
}

/** Index of the gap containing `t` (from < t < to), or -1. Binary search: gaps are sorted and disjoint. */
export function gapAt(gaps: readonly Gap[], t: number): number {
	let lo = 0;
	let hi = gaps.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const g = gaps[mid]!;
		if (t <= g.from) hi = mid - 1;
		else if (t >= g.to) lo = mid + 1;
		else return mid;
	}
	return -1;
}

/**
 * Where a playing replay jumps to from `t`, or null to keep playing: inside a
 * quiet stretch, once the scene has lingered `SKIP_HOLD_S` past its last
 * event, it lands `SKIP_LEAD_S` before the next one. A stretch short enough
 * to play in the hold and lead anyway is never jumped. `quiet` is the whole
 * stretch's length (for the "3 quiet days" note).
 *
 * @param rate history ms per real ms (`replayRate(speed)`)
 */
export function skipTarget(gaps: readonly Gap[], t: number, rate: number): { to: number; quiet: number } | null {
	const i = gapAt(gaps, t);
	if (i < 0) return null;
	const g = gaps[i]!;
	const hold = SKIP_HOLD_S * 1000 * rate;
	const lead = SKIP_LEAD_S * 1000 * rate;
	if (g.to - g.from <= hold + lead) return null;
	if (t < g.from + hold) return null;
	const to = g.to - lead;
	if (to <= t) return null;
	return { to, quiet: g.to - g.from };
}

/** "3 quiet days", "5 quiet hours", "1 quiet day": the date overlay's note for a jump. */
export function quietLabel(ms: number): string {
	const hours = ms / 3_600_000;
	if (hours < 36) {
		const h = Math.max(1, Math.round(hours));
		return `${h} quiet hour${h === 1 ? "" : "s"}`;
	}
	const d = Math.round(hours / 24);
	return `${d} quiet day${d === 1 ? "" : "s"}`;
}

/**
 * The scrubber's axis over a replay window: linear in time, except that long
 * quiet stretches are collapsed to a narrow fixed band (marked on the track).
 * `toFrac` and `toTime` are inverse piecewise-linear maps.
 */
export interface TrackAxis {
	from: number;
	to: number;
	toFrac(t: number): number;
	toTime(f: number): number;
	/** The collapsed bands, as track fractions. */
	collapsed: Array<{ f0: number; f1: number; ms: number }>;
}

/** A collapsed gap gets at most this share of the track. */
export const COLLAPSED_SHARE = 0.012;
/** All collapsed gaps together get at most this share. */
export const COLLAPSED_TOTAL = 0.3;

export function trackAxis(from: number, to: number, gaps: readonly Gap[]): TrackAxis {
	const span = Math.max(1, to - from);
	// Only stretches that would take more of the track than their band collapse.
	const inWin = gapsIn(gaps, from, to, Math.max(QUIET_GAP_MS, span / 200));
	const share = inWin.length > 0 ? Math.min(COLLAPSED_SHARE, COLLAPSED_TOTAL / inWin.length) : 0;
	const cut = inWin.filter((g) => (g.to - g.from) / span > share);
	const quiet = cut.reduce((s, g) => s + (g.to - g.from), 0);
	const active = span - quiet;
	const activeShare = 1 - share * cut.length;
	// Knots: (time, fraction) pairs, increasing in both.
	const kt: number[] = [from];
	const kf: number[] = [0];
	let f = 0;
	let at = from;
	for (const g of cut) {
		f += active > 0 ? ((g.from - at) / active) * activeShare : 0;
		kt.push(g.from);
		kf.push(f);
		f += share;
		kt.push(g.to);
		kf.push(f);
		at = g.to;
	}
	kt.push(to);
	kf.push(1);
	const interp = (xs: number[], ys: number[], x: number): number => {
		if (x <= xs[0]!) return ys[0]!;
		const n = xs.length - 1;
		if (x >= xs[n]!) return ys[n]!;
		let lo = 0;
		let hi = n;
		while (hi - lo > 1) {
			const mid = (lo + hi) >>> 1;
			if (xs[mid]! <= x) lo = mid;
			else hi = mid;
		}
		const dx = xs[hi]! - xs[lo]!;
		return dx > 0 ? ys[lo]! + ((x - xs[lo]!) / dx) * (ys[hi]! - ys[lo]!) : ys[hi]!;
	};
	const collapsed = cut.map((g) => {
		const f0 = interp(kt, kf, g.from);
		return { f0, f1: f0 + share, ms: g.to - g.from };
	});
	return {
		from,
		to,
		toFrac: (t) => interp(kt, kf, t),
		toTime: (fr) => interp(kf, kt, Math.max(0, Math.min(1, fr))),
		collapsed,
	};
}
