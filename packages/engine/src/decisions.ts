/**
 * Decision flow (SPEC.md "Decision flow"): the decisions and constraints that
 * reach a task through the graph, which of them are new since the task was
 * taken (or its decisions acknowledged), and the feed events that carry a
 * decision to every open or taken task in the scope it is linked to.
 *
 * - **Inherited decisions.** A task inherits every `decision` / `constraint`
 *   linked (either direction, any relation) to the task itself or to an
 *   ancestor up its part_of / realizes chain (feature → epic → domain),
 *   walked breadth-first, cycle-safe, at most {@link DECISION_FLOW_MAX_HOPS}
 *   hops. Each entry names the concept it came through (`from`). A decision
 *   superseded by another (`A supersedes B` or `B superseded_by A`) is folded
 *   under its newest successor.
 * - **New since.** A task's mark is the later of its `takenAt` and its last
 *   acknowledgement (`ack_decisions`). A decision is new when it was written
 *   after the mark, or a feed event delivered it to the task after the mark.
 * - **Fan-out.** When a decision is linked to, unlinked from or edited on a
 *   scope concept (anything but a task or another decision), every open or
 *   taken task in that scope's closure gets a `decision` feed event naming
 *   the scope (`via`). A concept that gains a part_of / realizes edge brings
 *   the decisions above it to the live tasks below it the same way
 *   ({@link inheritedByMoveEvents}; cloud only).
 * - **Pending decision requests** decide nothing yet: hosts pass their type as
 *   `PENDING_DECISION_TYPE` (engine `decisionFlowType`), which is neither a
 *   decision nor a scope here. Answering one reads as a decision created.
 *
 * Pure and Workers-safe: no clock reads, no fs, no node-only APIs.
 */
import { MEMBERSHIP_RELATIONS, scopeClosure } from "./burndown.js";
import { PENDING_DECISION_TYPE } from "./decision-request.js";
import type { DecisionChange, TaskFeedEvent } from "./task-feed.js";
import { DECISION_TYPES } from "./task-feed.js";
import type { Edge } from "./types.js";

/** Most part_of / realizes hops walked up from a task. */
export const DECISION_FLOW_MAX_HOPS = 6;
/** Most inherited decisions returned for one task (the rest are counted in `total`). */
export const DECISION_FLOW_MAX = 30;
/** Most tasks whose decisions get_context adds a section for. */
export const DECISION_FLOW_CONTEXT_TASKS = 3;

/** The concept fields decision flow reads. ConceptMeta satisfies it. */
export interface DecisionFlowConcept {
  id: string;
  title: string;
  type: string;
  status: string;
  taskStatus?: string;
  takenAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** One decision or constraint a task inherits. */
export interface InheritedDecision {
  id: string;
  title: string;
  type: string;
  status: string;
  /** The concept it reaches the task through: the task itself or one of its ancestors. */
  from: string;
  /** The relation of the edge between `from` and the decision (either direction). */
  relation: string;
  /** part_of / realizes hops from the task to `from` (0 = the task). */
  depth: number;
  /** When the decision was last written (updatedAt, else createdAt). */
  at?: string;
  /** Superseded decisions folded under this one. */
  supersedes?: string[];
  /** Written, or delivered to the task, after its mark (takenAt / last ack). */
  new?: true;
}

/** A task's inherited decisions. */
export interface DecisionFlow {
  /** Newest first, at most {@link DECISION_FLOW_MAX} (more when more are new). */
  decisions: InheritedDecision[];
  /** How many there are in all (before the cap). */
  total: number;
  /** How many are new in all, when `decisions` was cut below that. */
  newTotal?: number;
}

export function isDecisionType(type: string | undefined): boolean {
  return type !== undefined && DECISION_TYPES.includes(type);
}

function decisionAt(c: DecisionFlowConcept): string | undefined {
  return c.updatedAt ?? c.createdAt;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * The graph indexed once for many tasks (list_tasks counts every task):
 * outgoing membership edges, every edge by endpoint, and supersede links.
 */
export class DecisionGraph {
  readonly #getMeta: (id: string) => DecisionFlowConcept | null | undefined;
  readonly #up = new Map<string, string[]>();
  readonly #touching = new Map<string, Edge[]>();
  /** predecessor → successors (both supersede spellings). */
  readonly #successors = new Map<string, string[]>();

  constructor(edges: readonly Edge[], getMeta: (id: string) => DecisionFlowConcept | null | undefined) {
    this.#getMeta = getMeta;
    // part_of targets before realizes, then edge order (like nearestContainer).
    for (const rel of MEMBERSHIP_RELATIONS) {
      for (const e of edges) if (e.relation === rel) push(this.#up, e.from, e.to);
    }
    for (const e of edges) {
      if (e.from === e.to) continue;
      push(this.#touching, e.from, e);
      push(this.#touching, e.to, e);
      if (e.relation === "supersedes") push(this.#successors, e.to, e.from);
      else if (e.relation === "superseded_by") push(this.#successors, e.from, e.to);
    }
  }

  #meta(id: string): DecisionFlowConcept | null {
    return this.#getMeta(id) ?? null;
  }

  #isDecision(id: string): boolean {
    return isDecisionType(this.#meta(id)?.type);
  }

  /** The task and its ancestors with their depth, nearest first (decisions are never walked through). */
  ancestors(taskId: string): Array<{ id: string; depth: number }> {
    const out = [{ id: taskId, depth: 0 }];
    const seen = new Set([taskId]);
    let frontier = [taskId];
    for (let hop = 1; hop <= DECISION_FLOW_MAX_HOPS && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const from of frontier) {
        for (const to of this.#up.get(from) ?? []) {
          if (seen.has(to)) continue;
          seen.add(to);
          if (!this.#meta(to) || this.#isDecision(to) || this.#meta(to)?.type === PENDING_DECISION_TYPE) continue;
          out.push({ id: to, depth: hop });
          next.push(to);
        }
      }
      frontier = next;
    }
    return out;
  }

  /** The newest successor of a superseded decision (itself when it has none, or in a cycle). */
  #head(id: string): string {
    let cur = id;
    const seen = new Set([id]);
    for (let i = 0; i < 32; i++) {
      const next = (this.#successors.get(cur) ?? [])
        .filter((s) => this.#isDecision(s))
        .sort()[0];
      if (next === undefined) return cur;
      if (seen.has(next)) return id; // a supersede cycle: keep the decision as it is
      seen.add(next);
      cur = next;
    }
    return id;
  }

  /** The decisions and constraints `taskId` inherits (empty for an unknown id). */
  inherited(taskId: string, max = DECISION_FLOW_MAX): DecisionFlow {
    if (!this.#meta(taskId)) return { decisions: [], total: 0 };
    const found = new Map<string, InheritedDecision>();
    const order: string[] = [];
    for (const { id: node, depth } of this.ancestors(taskId)) {
      for (const e of this.#touching.get(node) ?? []) {
        const other = e.from === node ? e.to : e.from;
        if (found.has(other)) continue;
        const meta = this.#meta(other);
        if (!meta || !isDecisionType(meta.type)) continue;
        found.set(other, this.#entry(meta, node, e.relation, depth));
        order.push(other);
      }
    }
    // Fold superseded decisions under their newest successor.
    const result = new Map<string, InheritedDecision>();
    for (const id of order) {
      const entry = found.get(id)!;
      const head = this.#head(id);
      if (head === id) {
        const existing = result.get(id);
        if (existing) {
          // Reached first as a successor; keep its fold, take the nearer path.
          if (entry.depth < existing.depth) {
            result.set(id, { ...entry, ...(existing.supersedes ? { supersedes: existing.supersedes } : {}) });
          }
        } else {
          result.set(id, entry);
        }
        continue;
      }
      let target = result.get(head);
      if (!target) {
        const meta = this.#meta(head)!;
        const viaFound = found.get(head);
        target = viaFound ?? this.#entry(meta, entry.from, entry.relation, entry.depth);
        result.set(head, target);
      }
      const folded = new Set(target.supersedes ?? []);
      folded.add(id);
      for (const s of entry.supersedes ?? []) folded.add(s);
      target.supersedes = [...folded].sort();
    }
    const decisions = [...result.values()].sort(compareDecisions);
    return { decisions: decisions.slice(0, Math.max(0, max)), total: decisions.length };
  }

  #entry(meta: DecisionFlowConcept, from: string, relation: string, depth: number): InheritedDecision {
    const at = decisionAt(meta);
    return {
      id: meta.id,
      title: meta.title,
      type: meta.type,
      status: meta.status,
      from,
      relation,
      depth,
      ...(at !== undefined ? { at } : {}),
    };
  }
}

/** Newest first (undated last), then nearest, then id. */
function compareDecisions(a: InheritedDecision, b: InheritedDecision): number {
  if (a.at !== b.at) {
    if (a.at === undefined) return 1;
    if (b.at === undefined) return -1;
    return a.at < b.at ? 1 : -1;
  }
  return a.depth - b.depth || a.id.localeCompare(b.id);
}

/** One-shot {@link DecisionGraph.inherited}. */
export function inheritedDecisions(
  taskId: string,
  edges: readonly Edge[],
  getMeta: (id: string) => DecisionFlowConcept | null | undefined,
  max = DECISION_FLOW_MAX,
): DecisionFlow {
  return new DecisionGraph(edges, getMeta).inherited(taskId, max);
}

// ------------------------------------------------------------------ new since

/**
 * A task's "new since" mark: the later of `takenAt` and its last
 * acknowledgement. Undefined for a done task, or one never taken nor acked.
 */
export function decisionsMark(
  task: { taskStatus?: string; takenAt?: string },
  ackedAt: string | undefined,
): string | undefined {
  if (task.taskStatus === "done") return undefined;
  const taken = task.taskStatus === "taken" ? task.takenAt : undefined;
  if (taken === undefined) return ackedAt;
  if (ackedAt === undefined) return taken;
  return Date.parse(ackedAt) > Date.parse(taken) ? ackedAt : taken;
}

function after(at: string | undefined, mark: number): boolean {
  if (at === undefined) return false;
  const t = Date.parse(at);
  return !Number.isNaN(t) && t > mark;
}

/**
 * Flag the decisions that are new since `mark`: written after it, or (when
 * the store keeps a feed) delivered to the task after it (`deliveredAt`:
 * decision id → latest `decision` event time for this task). A folded
 * successor is new when it or anything it folds was delivered. Returns the
 * flagged list and the new ids in its order.
 */
export function markNewDecisions(
  decisions: readonly InheritedDecision[],
  mark: string | undefined,
  deliveredAt?: ReadonlyMap<string, string>,
): { decisions: InheritedDecision[]; since: string[] } {
  const m = mark === undefined ? Number.NaN : Date.parse(mark);
  if (Number.isNaN(m)) return { decisions: decisions.map(({ new: _n, ...d }) => d), since: [] };
  const since: string[] = [];
  const out = decisions.map(({ new: _n, ...d }) => {
    const ids = [d.id, ...(d.supersedes ?? [])];
    const fresh = after(d.at, m) || ids.some((id) => after(deliveredAt?.get(id), m));
    if (!fresh) return d;
    since.push(d.id);
    return { ...d, new: true as const };
  });
  return { decisions: out, since };
}

/**
 * Cap a flagged list at `max` without losing a new decision: every `new` one
 * is kept, even when there are more than `max` of them (ack_decisions marks
 * them all read, so all must have been listed); the rest fill the remaining
 * places, order unchanged. Callers mark the full list
 * ({@link DecisionGraph.inherited} with no cap) first, so a new decision that
 * sorts low (an old decision linked late) is still listed and flagged.
 */
export function capDecisions<T extends { new?: true }>(decisions: readonly T[], max = DECISION_FLOW_MAX): T[] {
  return trimDecisions(decisions, Math.max(max, decisions.filter((d) => d.new).length));
}

/** Exactly `max` decisions at most, new ones first in line, order unchanged (a token budget's hard cut). */
function trimDecisions<T extends { new?: true }>(decisions: readonly T[], max: number): T[] {
  if (decisions.length <= max) return [...decisions];
  const keep = new Set<T>();
  for (const d of decisions) if (d.new && keep.size < max) keep.add(d);
  for (const d of decisions) {
    if (keep.size >= max) break;
    keep.add(d);
  }
  return decisions.filter((d) => keep.has(d));
}

/** Events a store delivered, as the latest delivery time per decision (for {@link markNewDecisions}). */
export function latestDeliveries(
  events: Iterable<{ concept?: string; change?: string; at: string }>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (!e.concept || e.change === "unlinked" || e.change === "deleted") continue;
    const cur = out.get(e.concept);
    if (cur === undefined || Date.parse(e.at) > Date.parse(cur)) out.set(e.concept, e.at);
  }
  return out;
}

// -------------------------------------------------------------- the briefing

/**
 * The markdown section listing a task's decisions (empty string when it has
 * none): one line per decision with where it came from, newest first.
 */
export function decisionsSection(
  flow: DecisionFlow,
  titleOf: (id: string) => string | undefined,
  heading = "Decisions (inherited)",
): string {
  if (flow.decisions.length === 0) return "";
  const lines = flow.decisions.map((d) => {
    const where =
      d.depth === 0
        ? `on this task (${d.relation})`
        : `via ${titleOf(d.from) ?? d.from} (\`${d.from}\`, ${d.relation})`;
    const day = d.at ? `, ${d.at.slice(0, 10)}` : "";
    const flag = d.new ? " **NEW**" : "";
    const folded = d.supersedes?.length ? `\n  - supersedes ${d.supersedes.map((s) => `\`${s}\``).join(", ")}` : "";
    return `- ${d.title} (\`${d.id}\`, ${d.type}${day}): ${where}${flag}${folded}`;
  });
  const shownNew = flow.decisions.filter((d) => d.new).length;
  const newCount = Math.max(shownNew, flow.newTotal ?? 0);
  const cutNew = newCount > shownNew ? ` (${newCount - shownNew} of them new)` : "";
  const more = flow.total > flow.decisions.length ? `\n\n…and ${flow.total - flow.decisions.length} more${cutNew}.` : "";
  const ack =
    newCount > 0 ? `\n\n${newCount} new since this task was taken or last acknowledged (ack_decisions marks them read).` : "";
  return `## ${heading}\n\n${lines.join("\n")}${more}${ack}`;
}

/** Approximate tokens of a briefing part (chars / 4, as assembleContext counts). */
function tokensOf(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Fit decisions sections into a briefing's token budget: together they get
 * at most half of `tokenBudget` (the rest is left for the briefing), each an
 * equal share. A section over its share drops decisions from the end, keeping
 * new ones first; its "…and N more" line counts what
 * was cut. Returns the joined sections, the tokens they use (separators
 * included), the budget left for the briefing, and whether anything was cut.
 */
export function fitDecisionsSections(
  flows: ReadonlyArray<{ flow: DecisionFlow; heading?: string }>,
  titleOf: (id: string) => string | undefined,
  tokenBudget: number,
): { section: string; tokens: number; remaining: number; truncated: boolean } {
  const live = flows.filter((f) => f.flow.decisions.length > 0);
  if (live.length === 0) return { section: "", tokens: 0, remaining: tokenBudget, truncated: false };
  const share = Math.floor(Math.max(0, tokenBudget) / 2 / live.length);
  let truncated = false;
  const parts: string[] = [];
  // A host's title lookup may be a query: once per concept.
  const titles = new Map<string, string | undefined>();
  const title = (id: string): string | undefined => {
    if (!titles.has(id)) titles.set(id, titleOf(id));
    return titles.get(id);
  };
  for (const { flow, heading } of live) {
    const newTotal = flow.decisions.filter((d) => d.new).length;
    let section = decisionsSection(flow, title, heading);
    // Measured with the separator that follows it, so the shares add up to the half.
    const fits = (text: string): boolean => tokensOf(`${text}\n\n`) <= share;
    if (!fits(section)) {
      truncated = true;
      // The most decisions that fit: each one dropped shortens the section, so halve the range.
      section = "";
      for (let lo = 1, hi = flow.decisions.length - 1; lo <= hi; ) {
        const k = (lo + hi) >> 1;
        const cut = decisionsSection({ decisions: trimDecisions(flow.decisions, k), total: flow.total, newTotal }, title, heading);
        if (fits(cut)) {
          section = cut;
          lo = k + 1;
        } else hi = k - 1;
      }
    }
    if (section) parts.push(section);
  }
  const section = parts.join("\n\n");
  // The briefing follows after a "\n\n" separator.
  const tokens = section ? tokensOf(`${section}\n\n`) : 0;
  return { section, tokens, remaining: Math.max(0, tokenBudget - tokens), truncated };
}

/** Prepend a decisions section to a briefing (unchanged when the section is empty). */
export function withDecisionsSection(markdown: string, section: string): string {
  if (!section) return markdown;
  return markdown ? `${section}\n\n${markdown}` : section;
}

// ----------------------------------------------------------------- fan-out

/**
 * A concept's scope links as `scope>decision` pairs: edges (either
 * direction) between an existing decision/constraint and an existing scope
 * concept (any type but task, decision or constraint). `edges` must hold the
 * concept's outgoing AND incoming edges. Sorted.
 */
export function decisionScopeLinks(
  id: string,
  edges: readonly Edge[],
  typeOf: (id: string) => string | undefined,
): string[] {
  const own = typeOf(id);
  if (own === undefined || own === "task" || own === PENDING_DECISION_TYPE) return [];
  const ownIsDecision = isDecisionType(own);
  const out = new Set<string>();
  for (const e of edges) {
    const other = e.from === id ? e.to : e.to === id ? e.from : undefined;
    if (other === undefined || other === id) continue;
    const t = typeOf(other);
    if (t === undefined || t === "task" || t === PENDING_DECISION_TYPE) continue;
    if (ownIsDecision && !isDecisionType(t)) out.add(`${other}>${id}`);
    else if (!ownIsDecision && isDecisionType(t)) out.add(`${id}>${other}`);
  }
  return [...out].sort();
}

/** One written concept's decision-scope state, before or after a write. */
export interface ScopeLinkState {
  /** {@link decisionScopeLinks} of the concept. */
  links: string[];
  /** The concept is a decision/constraint (it exists in this state). */
  isDecision: boolean;
}

/**
 * The `decision` feed events one write fans out to tasks in scope: for each
 * `scope>decision` pair added (created / linked), removed (unlinked /
 * deleted) or, when the written concept is a decision whose fields changed
 * (`editedFields`), kept (edited). `tasksIn(scope)` lists the open or taken
 * tasks in the scope's closure. A (task, decision) pair already in
 * `existing` (this write's direct-link events) is skipped, and each pair is
 * emitted once.
 */
export function fanOutDecisionEvents(
  prev: ScopeLinkState | null,
  next: ScopeLinkState | null,
  at: string,
  tasksIn: (scope: string) => readonly string[],
  opts: { editedFields?: readonly string[]; existing?: readonly TaskFeedEvent[] } = {},
): TaskFeedEvent[] {
  const before = new Set(prev?.links ?? []);
  const afterSet = new Set(next?.links ?? []);
  const changes: Array<{ pair: string; change: DecisionChange }> = [];
  const decisionCreated = !prev?.isDecision && !!next?.isDecision;
  const decisionDeleted = !!prev?.isDecision && !next?.isDecision;
  for (const pair of next?.links ?? []) {
    if (!before.has(pair)) changes.push({ pair, change: decisionCreated ? "created" : "linked" });
    else if (next?.isDecision && opts.editedFields && opts.editedFields.length > 0) {
      changes.push({ pair, change: "edited" });
    }
  }
  for (const pair of prev?.links ?? []) {
    if (!afterSet.has(pair)) changes.push({ pair, change: decisionDeleted ? "deleted" : "unlinked" });
  }
  const done = new Set((opts.existing ?? []).filter((e) => e.kind === "decision").map((e) => `${e.task}|${e.concept}`));
  const out: TaskFeedEvent[] = [];
  for (const { pair, change } of changes) {
    const cut = pair.indexOf(">");
    const scope = pair.slice(0, cut);
    const concept = pair.slice(cut + 1);
    for (const task of tasksIn(scope)) {
      const key = `${task}|${concept}`;
      if (done.has(key)) continue;
      done.add(key);
      out.push({
        at,
        task,
        kind: "decision",
        concept,
        change,
        via: scope,
        ...(change === "edited" ? { fields: [...opts.editedFields!] } : {}),
      });
    }
  }
  return out;
}

/** A written concept before or after a write, as {@link inheritedByMoveEvents} reads it (null = it didn't exist). */
export interface MovedConcept {
  meta: DecisionFlowConcept;
  /** Its outgoing edges. */
  edges: readonly Edge[];
}

function membershipTargets(c: MovedConcept | null): Set<string> {
  return new Set((c?.edges ?? []).filter((e) => MEMBERSHIP_RELATIONS.includes(e.relation)).map((e) => `${e.relation}>${e.to}`));
}

/**
 * Could this write bring a task new inherited decisions through membership?
 * The concept gained a part_of / realizes edge, or began to pass its own on
 * (it was created, or stopped being a decision).
 */
export function membershipGrew(before: MovedConcept | null, after: MovedConcept | null): boolean {
  if (!after || isDecisionType(after.meta.type)) return false;
  const next = membershipTargets(after);
  if (!before || isDecisionType(before.meta.type)) return next.size > 0;
  const prev = membershipTargets(before);
  return [...next].some((t) => !prev.has(t));
}

/**
 * The `decision` events of a write that moved concepts in the part_of /
 * realizes tree: one `linked` event, `via` the ancestor it comes through, for
 * each decision an open or taken task inherits now and did not before. So a
 * decision that starts governing a task because the task (or its feature)
 * joined an epic is delivered like one linked to the epic afterwards. `moved`
 * holds the concepts that changed; `edges` and `metaOf` are the graph after
 * the write. A (task, decision) pair in `existing` (this write's other
 * decision events) is skipped, and so is a task the write created: it was
 * never without them. A decision no longer inherited makes no event.
 */
export function inheritedByMoveEvents(args: {
  moved: ReadonlyMap<string, { before: MovedConcept | null; after: MovedConcept | null }>;
  edges: readonly Edge[];
  metaOf: (id: string) => DecisionFlowConcept | null | undefined;
  at: string;
  existing?: readonly TaskFeedEvent[];
}): TaskFeedEvent[] {
  const { moved, edges, metaOf, at } = args;
  const grew = [...moved].filter(([, m]) => membershipGrew(m.before, m.after)).map(([id]) => id);
  if (grew.length === 0) return [];
  const tasks = new Set<string>();
  for (const id of grew) {
    for (const t of scopeClosure(id, edges)) {
      const meta = metaOf(t);
      if (meta?.type !== "task" || (meta.taskStatus ?? "open") === "done") continue;
      const own = moved.get(t);
      if (own && own.before?.meta.type !== "task") continue;
      tasks.add(t);
    }
  }
  if (tasks.size === 0) return [];
  const now = new DecisionGraph(edges, metaOf);
  const was = new DecisionGraph(
    [...edges.filter((e) => !moved.has(e.from)), ...[...moved.values()].flatMap((m) => m.before?.edges ?? [])],
    (id) => (moved.has(id) ? moved.get(id)!.before?.meta : metaOf(id)),
  );
  const seen = new Set((args.existing ?? []).filter((e) => e.kind === "decision").map((e) => `${e.task}|${e.concept}`));
  const out: TaskFeedEvent[] = [];
  for (const task of [...tasks].sort()) {
    const had = new Set(was.inherited(task, Number.POSITIVE_INFINITY).decisions.map((d) => d.id));
    for (const d of now.inherited(task, Number.POSITIVE_INFINITY).decisions) {
      if (had.has(d.id) || seen.has(`${task}|${d.id}`)) continue;
      out.push({ at, task, kind: "decision", concept: d.id, change: "linked", ...(d.from !== task ? { via: d.from } : {}) });
    }
  }
  return out;
}

/**
 * The open or taken tasks in a scope's closure (the scope plus everything
 * part_of / realizes it, transitively): the fan-out audience.
 */
export function liveTasksInScope(
  scope: string,
  edges: readonly Edge[],
  taskStatusOf: (id: string) => string | undefined | null,
): string[] {
  const out: string[] = [];
  for (const id of scopeClosure(scope, edges)) {
    if (id === scope) continue;
    const s = taskStatusOf(id);
    if (s === null) continue; // not a task
    if ((s ?? "open") === "done") continue;
    out.push(id);
  }
  return out.sort();
}

// -------------------------------------------------------------- write nudges

/** The ack side table both hosts create: one row per task, the latest acknowledgement. */
export const DECISION_ACK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS decision_ack (
  task TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  by TEXT NOT NULL
)`;

/** Matches a complete_task outcome that records a decision ("decided …", "James chose …"). */
export const DECISION_OUTCOME_RE = /\b(decided|decides|chose|chosen)\b/i;

/** A scope a nudge suggests linking a decision to. */
export interface ScopeSuggestion {
  id: string;
  title: string;
  type: string;
}

/** Warning on an upsert_concept that wrote a decision/constraint linked to nothing. */
export function unlinkedDecisionWarning(id: string, type: string, suggestions: readonly ScopeSuggestion[]): string {
  const hint =
    suggestions.length > 0
      ? ` Likely scopes: ${suggestions.map((s) => `${s.id} (${s.type})`).join(", ")}.`
      : "";
  return (
    `${id} is a ${type} linked to nothing, so no task inherits it. Linked to the task, feature, epic or ` +
    `domain it governs (relations {"governs": ["<id>"]}, or link_concepts), it reaches every open and ` +
    `taken task in that scope.${hint}`
  );
}

/** Warning on a complete_task whose outcome reads like a decision. */
export function outcomeDecisionWarning(suggestions: readonly ScopeSuggestion[]): string {
  const where =
    suggestions.length > 0
      ? suggestions.map((s) => `${s.id} (${s.type})`).join(" or ")
      : "the feature or epic it governs";
  return (
    "This outcome reads like a decision. An outcome reaches no other task; a `decision` concept " +
    `linked to ${where} reaches every open and taken task there.`
  );
}

/** Concept types a nudge suggests as scopes, nearest kind first. */
export const SCOPE_SUGGESTION_TYPES: readonly string[] = ["feature", "epic", "story", "domain", "task"];

/** A completed task's own ancestors as scope suggestions (nearest first, at most 3, not the task). */
export function taskScopeSuggestions(graph: DecisionGraph, taskId: string, metaOf: (id: string) => DecisionFlowConcept | null | undefined): ScopeSuggestion[] {
  return graph
    .ancestors(taskId)
    .filter((a) => a.depth > 0)
    .slice(0, 3)
    .map((a) => metaOf(a.id))
    .filter((m): m is DecisionFlowConcept => !!m)
    .map((m) => ({ id: m.id, title: m.title, type: m.type }));
}
