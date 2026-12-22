/**
 * Node-aware 3-way merge (spec-git-native-datamodel section 3, "Conflict
 * policy"; SPEC.md "Node merge"). Pure and Workers-safe: it works on parsed
 * nodes (frontmatter + body), never on git objects or the filesystem.
 *
 * - Frontmatter scalars merge per field: take the side that changed; when
 *   both changed a field to different values, the later write wins. Plain
 *   maps (e.g. `lane`) merge per sub-field the same way.
 * - `tags`, `code_areas` and each `relations` key are 3-way set merges, so
 *   adds and removes from both sides survive.
 * - The body is a diff3 line merge: disjoint hunks auto-merge, overlapping
 *   hunks are a conflict (never conflict markers in a stored node).
 * - Modify/delete: the delete loses; the node survives tagged
 *   `merge-conflict`.
 */

import type { NodeDoc } from "./node.js";

/** Tag added to a node that one side modified while the other deleted it. */
export const MERGE_CONFLICT_TAG = "merge-conflict";

/** A parsed node (frontmatter + body): git-core's `NodeDoc`, under the merge's name. */
export type MergeNode = NodeDoc;

/** A node in a tree: a parsed node plus its path (presentation only). */
export interface MergeTreeNode extends MergeNode {
  path: string;
}

/** One side of a tree merge: nodes keyed by id (never by path). */
export type MergeTreeSide = ReadonlyMap<string, MergeTreeNode>;

export interface MergeOptions {
  /**
   * When each side was written (e.g. its commit time). Decides "the later
   * write wins" for a field both sides changed. Defaults to each node's
   * frontmatter `updatedAt`; a tie or a missing time falls back to a
   * deterministic order of the values, so the merge stays commutative.
   */
  oursTime?: string | Date;
  theirsTime?: string | Date;
  /**
   * The side that wins wherever both changed the same field or lines, in
   * place of "the later write" and of a body conflict. The rest still merges.
   */
  prefer?: "ours" | "theirs";
  /** With `prefer`: a list both sides changed goes whole to that side, instead of merging item by item. */
  wholeLists?: boolean;
}

/** A node the merge could not resolve; bodies (or null when that side has no node). */
export interface MergeConflictNode {
  id: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
}

/** The refused-merge shape (`{conflict: "merge", nodes}`), mirrored in @brainz/contracts. */
export interface MergeConflict {
  conflict: "merge";
  nodes: MergeConflictNode[];
}

export type NodeMergeResult =
  | {
      status: "merged";
      /** The merged node, or null when the merge deletes it. */
      node: MergeNode | null;
      /** True when a modify/delete was resolved by keeping the node (tagged `merge-conflict`). */
      flagged: boolean;
    }
  | {
      status: "conflict";
      conflict: MergeConflictNode;
      /**
       * The frontmatter merged as far as it goes, so a resolver only has to
       * pick the body (`resolve_merge`).
       */
      frontmatter: Record<string, unknown>;
    };

export interface TreeMergeResult {
  /** Every node that merged cleanly (conflicted ids are absent). */
  tree: Map<string, MergeTreeNode>;
  /** Ids kept by a modify/delete and tagged `merge-conflict`. */
  flagged: string[];
  /** Null when the merge is clean; otherwise the conflicted nodes. */
  conflict: MergeConflict | null;
}

export interface LineConflictHunk {
  /** Index of the hunk's first line in base. */
  baseStart: number;
  base: string[];
  ours: string[];
  theirs: string[];
}

export type LineMergeResult =
  | { clean: true; lines: string[] }
  | { clean: false; conflicts: LineConflictHunk[] };

// ---- value helpers ----

const TOP_LEVEL_SET_KEYS = new Set(["tags", "code_areas"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** A canonical string for deep equality and deterministic ordering (Dates as ISO, keys sorted). */
function canon(value: unknown): string {
  return JSON.stringify(normalizeForCanon(value)) ?? "undefined";
}

function normalizeForCanon(value: unknown): unknown {
  if (value instanceof Date) {
    return { $date: Number.isNaN(value.getTime()) ? "invalid" : value.toISOString() };
  }
  if (Array.isArray(value)) return value.map(normalizeForCanon);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = normalizeForCanon(value[key]);
    }
    return out;
  }
  return value;
}

function same(a: unknown, b: unknown): boolean {
  return a === b || canon(a) === canon(b);
}

function sameNode(a: MergeNode, b: MergeNode): boolean {
  return a.body === b.body && same(a.frontmatter, b.frontmatter);
}

function timeOf(value: unknown): number | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.getTime();
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

/** Which side wins a field both sides changed: the later write, else the larger canonical value. */
type Winner = (ours: unknown, theirs: unknown) => unknown;

function laterWriteWins(oursTime: number | undefined, theirsTime: number | undefined): Winner {
  return (ours, theirs) => {
    if (oursTime !== undefined && theirsTime !== undefined && oursTime !== theirsTime) {
      return oursTime > theirsTime ? ours : theirs;
    }
    if (oursTime !== undefined && theirsTime === undefined) return ours;
    if (theirsTime !== undefined && oursTime === undefined) return theirs;
    return canon(ours) >= canon(theirs) ? ours : theirs;
  };
}

/** A frontmatter list as strings (a bare string counts as a one-item list). */
function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter((v) => v.length > 0);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

/**
 * 3-way set merge: an item survives if both sides have it, or one side added
 * it (absent from base). Base items keep base order; additions follow,
 * sorted, so the result does not depend on which side is "ours".
 * Returns undefined for an empty set (the key is dropped).
 */
function mergeSet(base: unknown, ours: unknown, theirs: unknown): unknown {
  if (same(ours, theirs)) return ours;
  if (same(base, ours)) return theirs;
  if (same(base, theirs)) return ours;
  const b = asList(base);
  const o = asList(ours);
  const t = asList(theirs);
  const inB = new Set(b);
  const inO = new Set(o);
  const inT = new Set(t);
  const keep = (x: string): boolean => (inO.has(x) && inT.has(x)) || (!inB.has(x) && (inO.has(x) || inT.has(x)));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of b) {
    if (keep(x) && !seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  const added = [...new Set([...o, ...t])].filter((x) => !inB.has(x) && !seen.has(x)).sort();
  out.push(...added);
  return out.length > 0 ? out : undefined;
}

function mergeRelations(base: unknown, ours: unknown, theirs: unknown): unknown {
  if (same(ours, theirs)) return ours;
  if (same(base, ours)) return theirs;
  if (same(base, theirs)) return ours;
  const b = isPlainObject(base) ? base : {};
  const o = isPlainObject(ours) ? ours : {};
  const t = isPlainObject(theirs) ? theirs : {};
  const out: Record<string, unknown> = {};
  for (const key of orderedKeys(b, o, t)) {
    const merged = mergeSet(b[key], o[key], t[key]);
    if (merged !== undefined && asList(merged).length > 0) out[key] = merged;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Base's key order, then keys new on either side, sorted (side-independent). */
function orderedKeys(...maps: Record<string, unknown>[]): string[] {
  const [base, ...sides] = maps;
  const keys = Object.keys(base);
  const known = new Set(keys);
  const added = new Set<string>();
  for (const side of sides) for (const key of Object.keys(side)) if (!known.has(key)) added.add(key);
  return [...keys, ...[...added].sort()];
}

/** Per-field merge of one frontmatter value. */
function mergeField(base: unknown, ours: unknown, theirs: unknown, winner: Winner): unknown {
  if (same(ours, theirs)) return ours;
  if (same(base, ours)) return theirs;
  if (same(base, theirs)) return ours;
  if (isPlainObject(ours) && isPlainObject(theirs)) {
    return mergeRecord(isPlainObject(base) ? base : {}, ours, theirs, winner, false);
  }
  return winner(ours, theirs);
}

function mergeRecord(
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
  winner: Winner,
  mergeLists: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of orderedKeys(base, ours, theirs)) {
    let merged: unknown;
    if (mergeLists && TOP_LEVEL_SET_KEYS.has(key)) merged = mergeSet(base[key], ours[key], theirs[key]);
    else if (mergeLists && key === "relations") merged = mergeRelations(base[key], ours[key], theirs[key]);
    else merged = mergeField(base[key], ours[key], theirs[key], winner);
    if (merged !== undefined) out[key] = merged;
  }
  return out;
}

function withConflictTag(node: MergeNode): MergeNode {
  const tags = asList(node.frontmatter.tags);
  if (tags.includes(MERGE_CONFLICT_TAG)) return node;
  return { frontmatter: { ...node.frontmatter, tags: [...tags, MERGE_CONFLICT_TAG] }, body: node.body };
}

function nodeId(...nodes: (MergeNode | null)[]): string {
  for (const node of nodes) {
    const id = node?.frontmatter.id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return "";
}

const EMPTY_NODE: MergeNode = { frontmatter: {}, body: "" };

// ---- node merge ----

/**
 * 3-way merge of one node. `null` means the node does not exist on that side
 * (base: added on a side; ours/theirs: deleted). Commutative in ours/theirs
 * for disjoint changes, and `mergeNode(b, x, x)`, `mergeNode(b, x, b)`,
 * `mergeNode(b, b, x)` all return `x`.
 */
export function mergeNode(
  base: MergeNode | null,
  ours: MergeNode | null,
  theirs: MergeNode | null,
  opts: MergeOptions & { id?: string } = {},
): NodeMergeResult {
  if (ours === null && theirs === null) return { status: "merged", node: null, flagged: false };
  if (ours === null || theirs === null) {
    const present = (ours ?? theirs) as MergeNode;
    if (base === null) return { status: "merged", node: present, flagged: false };
    // The other side deleted it: an unchanged node goes; a modified one survives, flagged.
    if (sameNode(base, present)) return { status: "merged", node: null, flagged: false };
    return { status: "merged", node: withConflictTag(present), flagged: true };
  }
  if (sameNode(ours, theirs)) return { status: "merged", node: ours, flagged: false };
  if (base !== null && sameNode(base, ours)) return { status: "merged", node: theirs, flagged: false };
  if (base !== null && sameNode(base, theirs)) return { status: "merged", node: ours, flagged: false };

  const b = base ?? EMPTY_NODE;
  const { prefer } = opts;
  const winner: Winner = prefer
    ? (o, t) => (prefer === "ours" ? o : t)
    : laterWriteWins(
        timeOf(opts.oursTime ?? ours.frontmatter.updatedAt),
        timeOf(opts.theirsTime ?? theirs.frontmatter.updatedAt),
      );
  const mergeLists = !(prefer && opts.wholeLists);
  const frontmatter = mergeRecord(b.frontmatter, ours.frontmatter, theirs.frontmatter, winner, mergeLists);
  const body = mergeLines(b.body.split("\n"), ours.body.split("\n"), theirs.body.split("\n"), prefer);
  if (!body.clean) {
    return {
      status: "conflict",
      conflict: {
        id: opts.id ?? nodeId(ours, theirs, base),
        base: base === null ? null : base.body,
        ours: ours.body,
        theirs: theirs.body,
      },
      frontmatter,
    };
  }
  return { status: "merged", node: { frontmatter, body: body.lines.join("\n") }, flagged: false };
}

/**
 * 3-way merge of node trees keyed by id, so a rename (a path change) on one
 * side merges with an edit on the other. A path both sides moved to
 * different places goes to the later write, like any scalar.
 */
export function mergeTrees(
  base: MergeTreeSide,
  ours: MergeTreeSide,
  theirs: MergeTreeSide,
  opts: MergeOptions = {},
): TreeMergeResult {
  const ids = [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].sort();
  const tree = new Map<string, MergeTreeNode>();
  const flagged: string[] = [];
  const conflicts: MergeConflictNode[] = [];
  for (const id of ids) {
    const b = base.get(id) ?? null;
    const o = ours.get(id) ?? null;
    const t = theirs.get(id) ?? null;
    const result = mergeNode(strip(b), strip(o), strip(t), { ...opts, id });
    if (result.status === "conflict") {
      conflicts.push(result.conflict);
      continue;
    }
    if (result.flagged) flagged.push(id);
    if (result.node === null) continue;
    tree.set(id, { ...result.node, path: mergePath(b, o, t, opts) });
  }
  return { tree, flagged, conflict: conflicts.length > 0 ? { conflict: "merge", nodes: conflicts } : null };
}

function strip(node: MergeTreeNode | null): MergeNode | null {
  return node === null ? null : { frontmatter: node.frontmatter, body: node.body };
}

function mergePath(
  base: MergeTreeNode | null,
  ours: MergeTreeNode | null,
  theirs: MergeTreeNode | null,
  opts: MergeOptions,
): string {
  if (ours === null) return (theirs as MergeTreeNode).path;
  if (theirs === null) return ours.path;
  const winner = laterWriteWins(
    timeOf(opts.oursTime ?? ours.frontmatter.updatedAt),
    timeOf(opts.theirsTime ?? theirs.frontmatter.updatedAt),
  );
  return mergeField(base?.path, ours.path, theirs.path, winner) as string;
}

// ---- line diff and diff3 ----

/**
 * Myers line diff: the matched line pairs `[aIndex, bIndex]` of a shortest
 * edit script from `a` to `b`, in increasing order.
 */
export function diffLines(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  // Only the common prefix is trimmed. Myers' snakes are greedy forward, so
  // an ambiguous run (e.g. a blank line before an appended block) always
  // matches its earliest copy. Trimming the suffix too would align the same
  // insertion differently depending on edits elsewhere, and diff3 would then
  // take an identical insertion from both sides twice.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  const pairs: Array<[number, number]> = [];
  for (let k = 0; k < start; k++) pairs.push([k, k]);
  for (const pair of myers(a, b, start, a.length, start, b.length)) pairs.push(pair);
  return pairs;
}

function myers(
  a: readonly string[],
  b: readonly string[],
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): Array<[number, number]> {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 || m === 0) return [];
  const max = n + m;
  const v = new Int32Array(2 * max + 3);
  const off = max + 1;
  // trace[d] = the v window [-d-1, d+1] as it stood before step d.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m, a0, b0);
    }
  }
  return [];
}

function backtrack(
  trace: Int32Array[],
  depth: number,
  n: number,
  m: number,
  a0: number,
  b0: number,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = depth; d > 0; d--) {
    const vd = trace[d];
    const at = (k: number): number => vd[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      out.push([a0 + x, b0 + y]);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    out.push([a0 + x, b0 + y]);
  }
  return out.reverse();
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/**
 * diff3 merge of line arrays. Lines all three sides agree on (per the
 * base→ours and base→theirs diffs) are stable; each run between them is
 * resolved by taking the side that changed it, or either when both made the
 * same change. A run both sides changed differently is a conflict hunk, or
 * goes to `prefer` when given.
 */
export function mergeLines(
  base: readonly string[],
  ours: readonly string[],
  theirs: readonly string[],
  prefer?: "ours" | "theirs",
): LineMergeResult {
  const toOurs = new Int32Array(base.length).fill(-1);
  const toTheirs = new Int32Array(base.length).fill(-1);
  for (const [i, j] of diffLines(base, ours)) toOurs[i] = j;
  for (const [i, j] of diffLines(base, theirs)) toTheirs[i] = j;

  const lines: string[] = [];
  const conflicts: LineConflictHunk[] = [];
  let io = 0;
  let ia = 0;
  let ib = 0;
  for (;;) {
    let j = io;
    while (j < base.length && !(toOurs[j] >= 0 && toTheirs[j] >= 0)) j++;
    const ea = j < base.length ? toOurs[j] : ours.length;
    const eb = j < base.length ? toTheirs[j] : theirs.length;
    if (j > io || ea > ia || eb > ib) {
      const o = base.slice(io, j);
      const a = ours.slice(ia, ea);
      const t = theirs.slice(ib, eb);
      if (sameLines(a, o)) lines.push(...t);
      else if (sameLines(t, o) || sameLines(a, t)) lines.push(...a);
      else if (prefer) lines.push(...(prefer === "ours" ? a : t));
      else conflicts.push({ baseStart: io, base: o, ours: a, theirs: t });
    }
    if (j >= base.length) break;
    lines.push(base[j]);
    io = j + 1;
    ia = ea + 1;
    ib = eb + 1;
  }
  return conflicts.length > 0 ? { clean: false, conflicts } : { clean: true, lines };
}
