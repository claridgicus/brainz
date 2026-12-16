import { describe, expect, it } from "vitest";
import { DEFAULT_SHARE, parseShare, rateLabel, replayRate, shareQuery, wantsGource, windowOf } from "./share";

const q = (s: string) => new URLSearchParams(s);

describe("gource share URL", () => {
	it("round-trips a replay", () => {
		const s = { mode: "replay" as const, from: Date.parse("2026-11-01T00:00:00Z"), to: Date.parse("2026-12-01T00:00:00Z"), t: Date.parse("2026-11-15T12:00:00Z"), speed: 1000 as const, follow: "herdr:gource" };
		const query = shareQuery(s);
		expect(query).toBe("view=gource&mode=replay&from=2026-11-01T00%3A00%3A00.000Z&to=2026-12-01T00%3A00%3A00.000Z&t=2026-11-15T12%3A00%3A00.000Z&speed=1000&follow=herdr%3Agource");
		expect(wantsGource(q(query))).toBe(true);
		expect(parseShare(q(query))).toEqual(s);
	});

	it("omits defaults and falls back on junk", () => {
		expect(shareQuery(DEFAULT_SHARE)).toBe("view=gource");
		expect(parseShare(q("mode=bogus&speed=7&from=nope&follow=%20"))).toEqual(DEFAULT_SHARE);
		expect(wantsGource(q("view=radial"))).toBe(false);
	});

	it("orders the window and clamps the playhead into it", () => {
		const s = parseShare(q("mode=replay&from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z&t=2026-12-05T00:00:00Z"));
		expect(s.from).toBe(Date.parse("2026-12-01T00:00:00Z"));
		expect(s.to).toBe(Date.parse("2026-12-02T00:00:00Z"));
		expect(s.t).toBe(s.to);
	});

	it("scales speeds to an hour of history per second at 1×", () => {
		expect(replayRate(1)).toBe(3600);
		expect(rateLabel(1)).toBe("1 h/s");
		expect(rateLabel(10)).toBe("10 h/s");
		expect(rateLabel(100)).toBe("4.2 d/s");
		expect(rateLabel(1000)).toBe("42 d/s");
	});

	it("clamps a window to the timeline", () => {
		expect(windowOf({ ...DEFAULT_SHARE, from: 0, to: 99 }, 10, 50)).toEqual({ from: 10, to: 50 });
		expect(windowOf(DEFAULT_SHARE, 10, 50)).toEqual({ from: 10, to: 50 });
		expect(windowOf({ ...DEFAULT_SHARE, from: 40, to: 20 }, 10, 50)).toEqual({ from: 40, to: 40 });
	});
});
