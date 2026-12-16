import { describe, expect, it } from "vitest";
import { filterGraphOrphans, orphanIdsOf } from "./orphan-filter";

const graph = {
  nodes: [
    { id: "a", title: "A" },
    { id: "b", title: "B" },
    { id: "lonely", title: "Lonely", orphan: true as const },
    { id: "alone", title: "Alone", orphan: true as const },
    { id: "ghost", title: "Ghost", pending: true as const },
  ],
  edges: [
    { from: "a", to: "b", relation: "relates_to" },
    { from: "a", to: "ghost", relation: "relates_to" },
  ],
  types: [{ key: "feature" }],
};

describe("filterGraphOrphans", () => {
  it("returns the same graph object when off", () => {
    expect(filterGraphOrphans(graph, false)).toBe(graph);
  });

  it("keeps only orphan nodes when on, and no edges to dropped nodes", () => {
    const out = filterGraphOrphans(graph, true);
    expect(out.nodes.map((n) => n.id)).toEqual(["lonely", "alone"]);
    expect(out.edges).toEqual([]);
    expect(out.types).toBe(graph.types);
  });

  it("keeps an edge between two flagged nodes (a stale flag never dangles)", () => {
    const g = {
      nodes: [
        { id: "x", orphan: true as const },
        { id: "y", orphan: true as const },
        { id: "z" },
      ],
      edges: [
        { from: "x", to: "y" },
        { from: "x", to: "z" },
      ],
    };
    expect(filterGraphOrphans(g, true).edges).toEqual([{ from: "x", to: "y" }]);
  });

  it("is empty for a graph without orphans", () => {
    expect(filterGraphOrphans({ nodes: [{ id: "a" }], edges: [] }, true).nodes).toEqual([]);
  });
});

describe("orphanIdsOf", () => {
  it("collects the flagged ids", () => {
    expect([...orphanIdsOf(graph)].sort()).toEqual(["alone", "lonely"]);
  });
});
