/**
 * UI helpers for "last accessed" (SPEC.md "Last accessed"): the concept
 * panel's line and the board / graph "not accessed in N days" filter. The
 * rule itself (never accessed counts as not accessed) is engine
 * isNotAccessedSince; this only formats and parses UI values.
 */
import { NOT_ACCESSED_DAY_OPTIONS, isNotAccessedSince, notAccessedCutoff } from "@brainz/engine";

export { NOT_ACCESSED_DAY_OPTIONS };

/** Compact age of an ISO instant relative to `nowMs`: "just now", "5m", "3h", "4d", "2mo", "1y". */
export function ageLabel(iso: string, nowMs: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  if (d < 365) return `${Math.floor(d / 30)}mo ago`;
  return `${Math.floor(d / 365)}y ago`;
}

/** The panel's line: "Last accessed 3d ago by herdr:radial", or "Never accessed". */
export function lastAccessedLine(
  meta: { lastAccessedAt?: string; lastAccessedBy?: string },
  nowMs: number,
): string {
  if (!meta.lastAccessedAt) return "Never accessed";
  const age = ageLabel(meta.lastAccessedAt, nowMs);
  const by = meta.lastAccessedBy ? ` by ${meta.lastAccessedBy}` : "";
  return `Last accessed ${age}${by}`;
}

/** Parse the filter's select value ("" = any, else one of NOT_ACCESSED_DAY_OPTIONS). */
export function parseNotAccessedDays(value: string | null | undefined): number | null {
  const n = Number(value);
  return (NOT_ACCESSED_DAY_OPTIONS as readonly number[]).includes(n) ? n : null;
}

/**
 * A predicate for "not accessed in `days` days" (null = no filter). Items
 * without the field (pending graph nodes) are left to the caller.
 */
export function notAccessedFilter(
  days: number | null,
  nowMs: number,
): (meta: { lastAccessedAt?: string }) => boolean {
  if (days === null) return () => true;
  const cutoff = notAccessedCutoff(days, nowMs);
  return (meta) => isNotAccessedSince(meta, cutoff);
}

/**
 * The graph narrowed to concepts not accessed in `days` days (null = the
 * graph unchanged). Pending nodes go too (nothing to have accessed), and
 * only edges between kept nodes stay, so the layout never links to a node
 * it doesn't have. The type registry rides along.
 */
export function filterGraphNotAccessed<
  G extends {
    nodes: { id: string; pending?: true; lastAccessedAt?: string }[];
    edges: { from: string; to: string }[];
  },
>(graph: G, days: number | null, nowMs: number): G {
  if (days === null) return graph;
  const keep = notAccessedFilter(days, nowMs);
  const nodes = graph.nodes.filter((n) => !n.pending && keep(n));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return { ...graph, nodes, edges };
}
