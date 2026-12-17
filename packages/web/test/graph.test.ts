import type { ConceptMeta, Edge } from "@brainz/core";
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph.js";
import { filterGraph, graphUrl, neighborhood } from "../frontend/graph-data.js";

const meta = (id: string, type: ConceptMeta["type"] = "concept"): ConceptMeta => ({
  id,
  title: id.toUpperCase(),
  type,
  status: "active",
  tags: ["t"],
  filePath: `/vault/concepts/${id}.md`,
});

const edge = (from: string, to: string, relation = "references"): Edge => ({ from, to, relation });

describe("buildGraph (server)", () => {
  it("drops done tasks and their edges unless includeDone, and flags orphans from the full graph", () => {
    const done = { ...meta("t-done", "task"), taskStatus: "done" as const };
    const concepts = [meta("a"), meta("b", "feature"), meta("only-done"), meta("lone", "glossary"), done];
    const edges = [edge("a", "b"), edge("t-done", "only-done", "realizes")];
    const hidden = buildGraph(concepts, edges);
    expect(hidden.nodes.map((n) => n.id).sort()).toEqual(["a", "b", "lone", "only-done"]);
    expect(hidden.edges).toEqual([edge("a", "b")]);
    // Linked only to a done task: not an orphan (flags come from the full graph).
    expect(hidden.nodes.filter((n) => n.orphan).map((n) => n.id)).toEqual(["lone"]);
    const all = buildGraph(concepts, edges, { includeDone: true });
    expect(all.nodes.map((n) => n.id)).toContain("t-done");
    expect(all.edges).toHaveLength(2);
  });

  it("computes degree and synthesizes pending nodes", () => {
    const concepts = [meta("a"), meta("b", "feature")];
    const edges = [edge("a", "b"), edge("a", "ghost", "depends_on"), edge("b", "ghost")];
    const { nodes, edges: outEdges } = buildGraph(concepts, edges);

    expect(outEdges).toEqual(edges);
    expect(nodes).toHaveLength(3);

    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect(byId.get("a")?.degree).toBe(2);
    expect(byId.get("b")?.degree).toBe(2);

    const ghost = byId.get("ghost");
    expect(ghost).toMatchObject({ id: "ghost", title: "ghost", type: "pending", pending: true, degree: 2 });
  });

  it("passes createdAt/updatedAt through when the note has them", () => {
    const { nodes } = buildGraph([{ ...meta("a"), createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" }, meta("b")], []);
    expect(nodes[0]).toMatchObject({ createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" });
    expect(nodes[1]?.createdAt).toBeUndefined();
  });

  it("counts self-loops once and handles zero-degree nodes", () => {
    const { nodes } = buildGraph([meta("solo"), meta("loop")], [edge("loop", "loop")]);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect(byId.get("solo")?.degree).toBe(0);
    expect(byId.get("loop")?.degree).toBe(1);
  });
});

describe("neighborhood (frontend)", () => {
  const edges = [edge("a", "b"), edge("b", "c"), edge("c", "d"), edge("x", "a")];

  it("is undirected and depth-bounded", () => {
    expect(neighborhood(edges, "a", 1)).toEqual(new Set(["a", "b", "x"]));
    expect(neighborhood(edges, "a", 2)).toEqual(new Set(["a", "b", "x", "c"]));
    expect(neighborhood(edges, "a", 0)).toEqual(new Set(["a"]));
  });
});

describe("filterGraph (frontend)", () => {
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

describe("Show orphans / Show done (frontend)", () => {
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

  it("graphUrl asks for done tasks only when Show done is on", () => {
    expect(graphUrl(false)).toBe("/api/graph");
    expect(graphUrl(true)).toBe("/api/graph?includeDone=true");
  });
});
