/**
 * The local copy the board and briefing shots are filmed on: the snapshot's
 * concepts written into a fresh vault on the demos compose stack through
 * the REST API, as any client would write them.
 *
 * The orphan guard (SPEC.md "Orphan guard") refuses a new concept that
 * links to nothing that exists, so `seedPlan` orders the writes: a walk of
 * the snapshot's links from its best-connected concept, each concept
 * written with its outgoing relations once it has an edge to one already
 * written (its own relation to it, or that one's relation to it, which a
 * pending link becomes when it lands). Concepts the walk can't reach (a
 * component with no link to the rest) are left out and named.
 *
 * Only the copy is touched: claims still held are restamped to just before
 * the film's `now` so the board's live-lane badges pulse as they did when
 * the work was live (a claim days old reads as stale). Bodies aren't in the
 * snapshot (reading them stamps "last accessed" on the real vault).
 */

/** The concept fields the REST upsert takes, copied from the snapshot's metadata. */
const COPIED = [
  "title", "type", "status", "product", "tags", "codeAreas",
  "taskStatus", "takenBy", "takenAt", "doneAt", "startDate", "endDate", "estimate",
] as const;

export interface SeedInput {
  readonly concepts: ReadonlyArray<Record<string, unknown>>;
  readonly graph: { readonly edges: ReadonlyArray<{ readonly from?: unknown; readonly to?: unknown; readonly relation?: unknown }> };
}

export interface SeedPlan {
  /** Upsert bodies, in the order to write them. */
  readonly writes: ReadonlyArray<Record<string, unknown> & { readonly id: string }>;
  /** Concepts left out: no link reaches them from the rest. */
  readonly unreached: ReadonlyArray<string>;
}

/** How long before `now` a restamped live claim was taken, ms: fresh, not stale. */
export const FRESH_CLAIM_MS = 20 * 60_000;

export const seedPlan = (input: SeedInput, now: Date): SeedPlan => {
  const byId = new Map(input.concepts.map((c) => [String(c.id), c]));
  const out = new Map<string, Array<{ to: string; relation: string }>>();
  const neighbours = new Map<string, Set<string>>();
  for (const edge of input.graph.edges) {
    const from = String(edge.from);
    const to = String(edge.to);
    if (from === to || !byId.has(from) || !byId.has(to)) continue;
    out.set(from, [...(out.get(from) ?? []), { to, relation: String(edge.relation ?? "related_to") }]);
    for (const [a, b] of [[from, to], [to, from]] as const) {
      neighbours.set(a, (neighbours.get(a) ?? new Set()).add(b));
    }
  }
  const degree = (id: string) => neighbours.get(id)?.size ?? 0;
  const ids = [...byId.keys()].sort((a, b) => degree(b) - degree(a) || a.localeCompare(b));
  const start = ids[0];
  const order: string[] = [];
  if (start !== undefined) {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      const id = queue.shift()!;
      order.push(id);
      const next = [...(neighbours.get(id) ?? [])].filter((n) => !seen.has(n)).sort((a, b) => degree(b) - degree(a) || a.localeCompare(b));
      for (const n of next) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  const reached = new Set(order);
  const fresh = new Date(now.getTime() - FRESH_CLAIM_MS).toISOString();
  const writes = order.map((id) => {
    const concept = byId.get(id)!;
    const write: Record<string, unknown> & { id: string } = { id, body: "" };
    for (const field of COPIED) if (concept[field] !== undefined && concept[field] !== null) write[field] = concept[field];
    if (write.taskStatus === "taken" && write.takenBy !== undefined) write.takenAt = fresh;
    const relations: Record<string, string[]> = {};
    for (const { to, relation } of out.get(id) ?? []) relations[relation] = [...(relations[relation] ?? []), to];
    if (Object.keys(relations).length > 0) write.relations = relations;
    return write;
  });
  return { writes, unreached: ids.filter((id) => !reached.has(id)).sort() };
};
