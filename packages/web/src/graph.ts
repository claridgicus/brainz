import type { GraphNode, GraphPayload } from "@brainz/contracts";
import type { ConceptMeta, Edge } from "@brainz/core";
import { findOrphansFromEdges, isDoneTask } from "@brainz/core";

/** Node in the /api/graph payload. Pending nodes are edge targets with no
 * concept file yet — they get `type: "pending"` and `pending: true`.
 * The shape is owned by @brainz/contracts (`graphNodeSchema`/`graphResponseSchema`). */
export type { GraphNode, GraphPayload };

/** Build the graph payload: one node per concept plus one "pending" node for
 * every edge endpoint that doesn't resolve to a concept. Degree counts every
 * edge touching the node (self-loops count once). Done tasks and their edges
 * are left out unless `includeDone`; orphans (from the full graph) carry
 * `orphan: true` (SPEC.md "Orphan guard"). */
export function buildGraph(
  allConcepts: ConceptMeta[],
  allEdges: Edge[],
  opts: { includeDone?: boolean } = {},
): GraphPayload {
  const orphans = new Set(findOrphansFromEdges(allConcepts, allEdges));
  const done = opts.includeDone ? new Set<string>() : new Set(allConcepts.filter(isDoneTask).map((c) => c.id));
  const concepts = done.size > 0 ? allConcepts.filter((c) => !done.has(c.id)) : allConcepts;
  const edges = done.size > 0 ? allEdges.filter((e) => !done.has(e.from) && !done.has(e.to)) : allEdges;
  const degree = new Map<string, number>();
  const bump = (id: string) => degree.set(id, (degree.get(id) ?? 0) + 1);
  for (const e of edges) {
    bump(e.from);
    if (e.to !== e.from) bump(e.to);
  }

  const known = new Set(concepts.map((c) => c.id));
  const nodes: GraphNode[] = concepts.map((c) => ({
    id: c.id,
    title: c.title,
    type: c.type,
    ...(c.product !== undefined ? { product: c.product } : {}),
    tags: c.tags,
    degree: degree.get(c.id) ?? 0,
    ...(c.createdAt ? { createdAt: c.createdAt } : {}),
    ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
    ...(c.taskStatus !== undefined ? { taskStatus: c.taskStatus } : {}),
    ...(c.takenBy !== undefined ? { takenBy: c.takenBy } : {}),
    ...(orphans.has(c.id) ? { orphan: true as const } : {}),
  }));

  const pendingIds = new Set<string>();
  for (const e of edges) {
    for (const id of [e.from, e.to]) {
      if (!known.has(id)) pendingIds.add(id);
    }
  }
  for (const id of [...pendingIds].sort()) {
    nodes.push({
      id,
      title: id,
      type: "pending",
      tags: [],
      degree: degree.get(id) ?? 0,
      pending: true,
    });
  }

  return { nodes, edges };
}
