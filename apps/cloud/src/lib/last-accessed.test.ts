import { describe, expect, it } from "vitest";
import {
  ageLabel,
  filterGraphNotAccessed,
  lastAccessedLine,
  notAccessedFilter,
  parseNotAccessedDays,
} from "./last-accessed";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const DAY = 86_400_000;

describe("ageLabel", () => {
  it("buckets an age", () => {
    expect(ageLabel(ago(10_000), NOW)).toBe("just now");
    expect(ageLabel(ago(5 * 60_000), NOW)).toBe("5m ago");
    expect(ageLabel(ago(3 * 3_600_000), NOW)).toBe("3h ago");
    expect(ageLabel(ago(3 * DAY), NOW)).toBe("3d ago");
    expect(ageLabel(ago(65 * DAY), NOW)).toBe("2mo ago");
    expect(ageLabel(ago(400 * DAY), NOW)).toBe("1y ago");
    expect(ageLabel("nope", NOW)).toBe("");
  });
});

describe("lastAccessedLine", () => {
  it("names the age and the accessor", () => {
    expect(lastAccessedLine({ lastAccessedAt: ago(3 * DAY), lastAccessedBy: "herdr:radial" }, NOW)).toBe(
      "Last accessed 3d ago by herdr:radial",
    );
    expect(lastAccessedLine({ lastAccessedAt: ago(1000) }, NOW)).toBe("Last accessed just now");
    expect(lastAccessedLine({}, NOW)).toBe("Never accessed");
  });
});

describe("not accessed filter", () => {
  it("parses only the offered day counts", () => {
    expect(parseNotAccessedDays("30")).toBe(30);
    expect(parseNotAccessedDays("")).toBeNull();
    expect(parseNotAccessedDays("12")).toBeNull();
    expect(parseNotAccessedDays(null)).toBeNull();
  });

  it("keeps never-accessed and older concepts", () => {
    const keep = notAccessedFilter(7, NOW);
    expect(keep({})).toBe(true);
    expect(keep({ lastAccessedAt: ago(8 * DAY) })).toBe(true);
    expect(keep({ lastAccessedAt: ago(DAY) })).toBe(false);
    expect(notAccessedFilter(null, NOW)({ lastAccessedAt: ago(DAY) })).toBe(true);
  });
});

describe("filterGraphNotAccessed", () => {
  const graph = {
    nodes: [
      { id: "stale", lastAccessedAt: ago(40 * DAY) },
      { id: "fresh", lastAccessedAt: ago(DAY) },
      { id: "never" },
      { id: "ghost", pending: true as const },
    ],
    edges: [
      { from: "stale", to: "never", relation: "related_to" },
      { from: "stale", to: "fresh", relation: "related_to" },
      { from: "never", to: "ghost", relation: "references" },
    ],
    types: [],
  };

  it("keeps stale concepts and the edges between them", () => {
    const out = filterGraphNotAccessed(graph, 30, NOW);
    expect(out.nodes.map((n) => n.id)).toEqual(["stale", "never"]);
    expect(out.edges).toEqual([{ from: "stale", to: "never", relation: "related_to" }]);
    expect(out.types).toBe(graph.types);
  });

  it("returns the graph itself with no filter", () => {
    expect(filterGraphNotAccessed(graph, null, NOW)).toBe(graph);
  });
});
