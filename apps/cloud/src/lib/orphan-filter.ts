/**
 * The "Show orphans" filter (SPEC.md "Orphan guard"). The server marks each
 * graph node linked to nothing (in the full graph, done tasks exempt) with
 * `orphan: true`; these helpers only narrow what a view shows to them.
 */

/** Ids of the orphan nodes in a graph payload. */
export function orphanIdsOf(graph: { nodes: { id: string; orphan?: true }[] }): Set<string> {
  return new Set(graph.nodes.filter((n) => n.orphan === true).map((n) => n.id));
}

/**
 * The graph narrowed to its orphan nodes (`on` false = the graph unchanged,
 * same object). Only edges between kept nodes stay, so a layout never links
 * to a node it doesn't have (orphans have none, but a stale flag could). The
 * type registry and any other fields ride along.
 */
export function filterGraphOrphans<
  G extends { nodes: { id: string; orphan?: true }[]; edges: { from: string; to: string }[] },
>(graph: G, on: boolean): G {
  if (!on) return graph;
  const nodes = graph.nodes.filter((n) => n.orphan === true);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return { ...graph, nodes, edges };
}

/** The distinct node types of a graph, sorted (the types "Show orphans" must keep visible). */
export function orphanTypesOf(graph: { nodes: { type: string }[] }): string[] {
  return [...new Set(graph.nodes.map((n) => n.type))].sort();
}
