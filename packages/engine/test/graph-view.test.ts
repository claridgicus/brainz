import { describe, expect, it } from "vitest";
import {
  filterGraph,
  focusRevealSet,
  isDimmed,
  isEdgeDimmed,
  neighborhood,
  type ViewEdge,
} from "../src/graph-view.js";

const edge = (from: string, to: string, relation = "references") => ({ from, to, relation });

describe("neighborhood", () => {
  const edges = [edge("a", "b"), edge("b", "c"), edge("c", "d"), edge("x", "a")];

  it("is undirected and depth-bounded", () => {
    expect(neighborhood(edges, "a", 1)).toEqual(new Set(["a", "b", "x"]));
    expect(neighborhood(edges, "a", 2)).toEqual(new Set(["a", "b", "x", "c"]));
    expect(neighborhood(edges, "a", 0)).toEqual(new Set(["a"]));
  });
});

describe("filterGraph", () => {
  const graph = {
    nodes: [
      { id: "a", title: "A", type: "concept", tags: [], degree: 1 },
      { id: "b", title: "B", type: "feature", tags: [], degree: 2 },
      { id: "c", title: "C", type: "pending", tags: [], degree: 1, pending: true },
    ],
    edges: [edge("a", "b"), edge("b", "c")],
  };

  it("drops nodes of disabled types and their edges", () => {
    const out = filterGraph(graph, { types: new Set(["concept", "feature"]) });
    expect(out.nodes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(out.edges).toEqual([edge("a", "b")]);
  });

  it("applies focus sets", () => {
    const out = filterGraph(graph, { focus: new Set(["b", "c"]) });
    expect(out.nodes.map((n) => n.id)).toEqual(["b", "c"]);
    expect(out.edges).toEqual([edge("b", "c")]);
  });
});

describe("filterGraph: show orphans", () => {
  it("orphansOnly keeps only orphan nodes, of any type, ignoring the type filter", () => {
    const g = {
      nodes: [
        { id: "a", title: "A", type: "feature", tags: [], degree: 1 },
        { id: "z", title: "Z", type: "glossary", tags: [], degree: 0, orphan: true },
        { id: "s", title: "S", type: "spec", tags: [], degree: 0, orphan: true },
      ],
      edges: [],
    };
    const out = filterGraph(g, { types: new Set(["domain"]), orphansOnly: true });
    expect(out.nodes.map((n) => n.id)).toEqual(["z", "s"]);
    expect(filterGraph(g, { types: new Set(["feature"]) }).nodes.map((n) => n.id)).toEqual(["a"]);
  });
});

describe("sticky click focus", () => {
  // a→b, c→a, b→d; e isolated.
  const edges: ViewEdge[] = [
    { from: "a", to: "b" },
    { from: "c", to: "a" },
    { from: "b", to: "d" },
  ];

  it("focusRevealSet is empty with no focus", () => {
    expect(focusRevealSet(null, edges).size).toBe(0);
  });

  it("focusRevealSet includes focused node + 1-hop neighbors both directions", () => {
    expect([...focusRevealSet("a", edges)].sort()).toEqual(["a", "b", "c"]);
    expect(focusRevealSet("a", edges).has("d")).toBe(false); // 2 hops away
  });

  it("focusRevealSet reveals only itself for an isolated node", () => {
    expect([...focusRevealSet("e", edges)]).toEqual(["e"]);
  });

  it("isDimmed: nothing dims with empty reveal; non-members dim otherwise", () => {
    expect(isDimmed("x", new Set())).toBe(false);
    const reveal = new Set(["a", "b", "c"]);
    expect(isDimmed("a", reveal)).toBe(false);
    expect(isDimmed("z", reveal)).toBe(true);
  });

  it("isEdgeDimmed: only edges touching the focused node stay lit", () => {
    expect(isEdgeDimmed("a", "b", null)).toBe(false); // no focus
    expect(isEdgeDimmed("a", "b", "a")).toBe(false); // touches focus
    expect(isEdgeDimmed("c", "a", "a")).toBe(false); // touches focus (incoming)
    expect(isEdgeDimmed("b", "d", "a")).toBe(true); // does not touch focus
  });
});
