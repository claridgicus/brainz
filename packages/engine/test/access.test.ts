import { describe, expect, it } from "vitest";
import {
  ACCESSOR_MAX_LENGTH,
  ACCESS_THROTTLE_MS,
  AccessThrottle,
  DEFAULT_ACCESSOR,
  NotAccessedSinceError,
  accessIds,
  accessUpsertParams,
  isNotAccessedSince,
  normalizeAccessor,
  notAccessedCutoff,
  parseNotAccessedSince,
} from "../src/index.js";

const NOW = new Date("2026-12-13T12:00:00.000Z");

describe("AccessThrottle", () => {
  it("lets one concept bump once per window per accessor", () => {
    const t = new AccessThrottle();
    const ms = NOW.getTime();
    expect(t.take(["a", "b"], "herdr:x", ms)).toEqual(["a", "b"]);
    expect(t.take(["a", "b"], "herdr:x", ms + ACCESS_THROTTLE_MS - 1)).toEqual([]);
    // Another accessor is not throttled by the first.
    expect(t.take(["a"], "herdr:y", ms + 1)).toEqual(["a"]);
    // After the window the first accessor bumps again.
    expect(t.take(["a"], "herdr:x", ms + ACCESS_THROTTLE_MS)).toEqual(["a"]);
  });

  it("records a reader returning after someone else, so the stored last reader is right", () => {
    const t = new AccessThrottle();
    const ms = NOW.getTime();
    expect(t.take(["a"], "herdr:x", ms)).toEqual(["a"]);
    expect(t.take(["a"], "herdr:y", ms + 1)).toEqual(["a"]);
    // x reads again inside its window: y is the stored reader now, so x must write.
    expect(t.take(["a"], "herdr:x", ms + 2)).toEqual(["a"]);
    // ...and only then is x's repeat throttled.
    expect(t.take(["a"], "herdr:x", ms + 3)).toEqual([]);
  });

  it("forgets a concept so a re-created one bumps at once", () => {
    const t = new AccessThrottle();
    t.take(["a"], "x", 0);
    t.forget("a");
    expect(t.take(["a"], "x", 1)).toEqual(["a"]);
  });

  it("stays bounded, dropping the oldest pairs", () => {
    const t = new AccessThrottle(ACCESS_THROTTLE_MS, 2);
    t.take(["a", "b", "c"], "x", 0);
    // "a" was evicted, so it may bump again; "c" is still remembered.
    expect(t.take(["a", "c"], "x", 1)).toEqual(["a"]);
  });
});

describe("accessUpsertParams", () => {
  it("passes id, at, by and the throttle cutoff", () => {
    expect(accessUpsertParams("a", NOW, "me")).toEqual([
      "a",
      "2026-12-13T12:00:00.000Z",
      "me",
      "2026-12-13T11:50:00.000Z",
    ]);
  });
});

describe("normalizeAccessor", () => {
  it("trims, collapses whitespace, caps and falls back", () => {
    expect(normalizeAccessor("  herdr:radial \n")).toBe("herdr:radial");
    expect(normalizeAccessor("a  b")).toBe("a b");
    expect(normalizeAccessor("")).toBe(DEFAULT_ACCESSOR);
    expect(normalizeAccessor(undefined, "local")).toBe("local");
    expect(normalizeAccessor("x".repeat(500))).toHaveLength(ACCESSOR_MAX_LENGTH);
  });
});

describe("accessIds", () => {
  it("dedupes in first-seen order and drops blanks", () => {
    expect(accessIds(["b", "a", "b", "", "c"])).toEqual(["b", "a", "c"]);
  });
});

describe("parseNotAccessedSince", () => {
  it("accepts a relative day count", () => {
    expect(parseNotAccessedSince("30d", NOW)).toBe("2026-11-13T12:00:00.000Z");
    expect(parseNotAccessedSince(" 7D ", NOW)).toBe("2026-12-06T12:00:00.000Z");
  });

  it("accepts an ISO day (UTC midnight) or date-time", () => {
    expect(parseNotAccessedSince("2026-11-01", NOW)).toBe("2026-11-01T00:00:00.000Z");
    expect(parseNotAccessedSince("2026-11-01T08:30:00+01:00", NOW)).toBe("2026-11-01T07:30:00.000Z");
  });

  it("refuses anything else", () => {
    for (const bad of ["", "soon", "30", "-3d", "2026-13-45", "2026-11-01Tnope", "Thu, 01 Oct 2026 00:00:00"]) {
      expect(() => parseNotAccessedSince(bad, NOW)).toThrow(NotAccessedSinceError);
    }
  });
});

describe("isNotAccessedSince", () => {
  const cutoff = "2026-12-01T00:00:00.000Z";
  it("matches never-accessed and older accesses only", () => {
    expect(isNotAccessedSince({}, cutoff)).toBe(true);
    expect(isNotAccessedSince({ lastAccessedAt: "2026-11-30T23:59:59.999Z" }, cutoff)).toBe(true);
    expect(isNotAccessedSince({ lastAccessedAt: cutoff }, cutoff)).toBe(false);
    expect(isNotAccessedSince({ lastAccessedAt: "2026-12-10T00:00:00.000Z" }, cutoff)).toBe(false);
  });

  it("pairs with notAccessedCutoff for the UI's day filters", () => {
    expect(notAccessedCutoff(7, NOW.getTime())).toBe("2026-12-06T12:00:00.000Z");
  });
});
