/**
 * Graph-view helpers both viewers draw with (the local viewer and Brainz
 * Cloud), through the `@brainz/engine/graph-view` subpath: dependency-free,
 * no DOM. What only one viewer does (culling, zoom tiers, paint) stays in it.
 */

/** The node fields these helpers read. */
export interface ViewNode {
  id: string;
  /** Concept type, or "pending". */
  type: string;
  /** Linked to nothing (SPEC.md "Orphan guard"). */
  orphan?: boolean;
}

/** The edge fields these helpers read. */
export interface ViewEdge {
  from: string;
  to: string;
}

/** Undirected adjacency map over the edge list. */
export function adjacency(edges: readonly ViewEdge[]): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string): void => {
    let set = adj.get(a);
    if (!set) adj.set(a, (set = new Set()));
    set.add(b);
  };
  for (const e of edges) {
    add(e.from, e.to);
    add(e.to, e.from);
  }
  return adj;
}

/** Ids within `depth` undirected hops of `rootId` (root included). */
export function neighborhood(edges: readonly ViewEdge[], rootId: string, depth: number): Set<string> {
  const adj = adjacency(edges);
  const seen = new Set<string>([rootId]);
  let frontier = [rootId];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const nbr of adj.get(id) ?? []) {
        if (!seen.has(nbr)) {
          seen.add(nbr);
          next.push(nbr);
        }
      }
    }
    frontier = next;
  }
  return seen;
}

export interface FilterOptions {
  /** Node types to keep ("pending" counts as a type). Undefined = keep all. */
  types?: Set<string>;
  /** If set, only nodes in this set survive (focus mode). */
  focus?: Set<string> | null;
  /** "Show orphans": only nodes flagged `orphan`, whatever their type (the type filter is ignored). */
  orphansOnly?: boolean;
}

/** Apply type + focus filters; edges survive only if both endpoints do. */
export function filterGraph<N extends ViewNode, E extends ViewEdge>(
  graph: { nodes: N[]; edges: E[] },
  opts: FilterOptions,
): { nodes: N[]; edges: E[] } {
  const keep = (n: N): boolean => {
    if (opts.orphansOnly) {
      if (n.orphan !== true) return false;
    } else if (opts.types && !opts.types.has(n.type)) return false;
    if (opts.focus && !opts.focus.has(n.id)) return false;
    return true;
  };
  const nodes = graph.nodes.filter(keep);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return { nodes, edges };
}

// Sticky node focus: clicking a node dims all non-neighbors and reveals its
// 1-hop neighbors even when their type is toggled off in the type filter.

/**
 * The focus-reveal set for a focused node: the focused id plus every node one
 * undirected hop away (edges followed in BOTH directions). Empty when nothing
 * is focused; an isolated node reveals only itself.
 */
export function focusRevealSet(focusedId: string | null, edges: readonly ViewEdge[]): Set<string> {
  const set = new Set<string>();
  if (!focusedId) return set;
  set.add(focusedId);
  for (const e of edges) {
    if (e.from === focusedId) set.add(e.to);
    if (e.to === focusedId) set.add(e.from);
  }
  return set;
}

/** Is a node dimmed under focus? Nothing dims with an empty reveal set. */
export function isDimmed(id: string, revealSet: Set<string>): boolean {
  if (revealSet.size === 0) return false;
  return !revealSet.has(id);
}

/**
 * Is an edge dimmed under focus? An edge stays lit only if it connects the
 * focused node to a neighbor (focused id is one endpoint); others dim. Nothing
 * dims when no node is focused.
 */
export function isEdgeDimmed(from: string, to: string, focusedId: string | null): boolean {
  if (!focusedId) return false;
  return from !== focusedId && to !== focusedId;
}
