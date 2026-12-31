/**
 * Task event feed and lane state (SPEC.md "Task event feed" and
 * "Orchestration protocol").
 *
 * The feed reuses burndown's task history log: the lifecycle events burndown
 * replays ({@link TASK_EVENT_KINDS}) plus feed-only kinds that burndown never
 * reads (`edited`, `decision`, `lane`, `transition`, `decision_answered`). Both stores append them in the same
 * write that records the lifecycle diff, and page them with an opaque,
 * monotonic cursor over their append order.
 *
 * Pure and Workers-safe: no clock reads, no fs, no node-only APIs.
 */
import { MEMBERSHIP_RELATIONS, TASK_EVENT_KINDS, UnknownScopeError, scopeClosure } from "./burndown.js";
import type { TaskEvent } from "./burndown.js";
import type { Edge, TaskLane, TaskRef } from "./types.js";

// -------------------------------------------------------------------- kinds

/** Feed-only kinds: recorded in the task history log, ignored by burndown. */
export const TASK_FEED_EXTRA_KINDS = ["edited", "decision", "lane", "transition", "decision_answered"] as const;
/** Every kind the feed returns: burndown's lifecycle kinds plus the feed-only ones. */
export const TASK_FEED_KINDS = [...TASK_EVENT_KINDS, ...TASK_FEED_EXTRA_KINDS] as const;
export type TaskFeedKind = (typeof TASK_FEED_KINDS)[number];

/** What happened to a decision linked to a task. */
export const DECISION_CHANGES = ["created", "edited", "linked", "unlinked", "deleted"] as const;
export type DecisionChange = (typeof DECISION_CHANGES)[number];

/** Concept types whose edits reach the tasks they are linked to. */
export const DECISION_TYPES: readonly string[] = ["decision", "constraint"];

/** Task fields an `edited` event can name (lifecycle fields have their own kinds). */
export const TASK_EDIT_FIELDS = [
  "title",
  "body",
  "type",
  "status",
  "product",
  "codeAreas",
  "startDate",
  "endDate",
  "relations",
  "refs",
] as const;
export type TaskEditField = (typeof TASK_EDIT_FIELDS)[number];

/**
 * Fields a `decision` edited event can name: a task's plus `tags`. A task's
 * tag changes are already scope events; a decision has no lifecycle, so a
 * tag flip (`pending` → `approved`) is an edit its linked tasks must see.
 */
export const DECISION_EDIT_FIELDS = [...TASK_EDIT_FIELDS, "tags"] as const;
export type DecisionEditField = (typeof DECISION_EDIT_FIELDS)[number];

/**
 * One feed event. Lifecycle kinds carry burndown's {@link TaskEvent} fields;
 * `edited` names the changed `fields`; `decision` names the decision
 * (`concept`), what happened to it (`change`), for `edited` its `fields` and,
 * when it reached the task through a scope it is linked to, that scope (`via`);
 * `lane` carries the task's new lane (null = cleared); `transition` the
 * workflow states it moved between (`from` / `to`), who moved it (`by`) and
 * their `note` (SPEC.md "Task workflows"); `decision_answered` the request
 * (`concept`), its answer (`option` or `text`, `note`), who answered (`by`)
 * and who had asked (`askedBy`).
 */
export interface TaskFeedEvent extends Omit<TaskEvent, "kind"> {
  kind: TaskFeedKind;
  fields?: string[];
  concept?: string;
  change?: DecisionChange;
  /**
   * `decision` fanned out to a task in scope (SPEC.md "Decision flow"): the
   * scope concept (feature, epic, domain…) the decision is linked to.
   */
  via?: string;
  lane?: TaskLane | null;
  /** `transition`: the state the task left (absent when it was just created). */
  from?: string;
  /** `transition`: the state it entered. */
  to?: string;
  /** `transition`: why, as given to transition_task. */
  note?: string;
  /**
   * `transition`: the authenticated caller who made the move (a cloud session
   * user `user:<id>` or API key `key:<id>`), set by the host and never taken
   * from the request. `by` is the caller's own, advisory label.
   */
  actor?: string;
  /** `decision_answered` (SPEC.md "Decision requests"): the chosen option's id. */
  option?: string;
  /** `decision_answered`: the free-text answer. */
  text?: string;
  /** `decision_answered`: who asked. */
  askedBy?: string;
}

const LIFECYCLE = new Set<string>(TASK_EVENT_KINDS);
const FEED_KINDS = new Set<string>(TASK_FEED_KINDS);

/** True for the kinds burndown replays (the rest are feed-only). */
export function isLifecycleEvent(e: { kind: string }): e is TaskEvent {
  return LIFECYCLE.has(e.kind);
}

/** True for any kind the feed knows. */
export function isTaskFeedKind(kind: string): kind is TaskFeedKind {
  return FEED_KINDS.has(kind);
}

// --------------------------------------------------------------------- lane

/** Lane states a runner sets; each is the tag `job-<state>` on the task. */
export const LANE_STATES = ["running", "review", "stuck", "pr"] as const;
export type LaneState = (typeof LANE_STATES)[number];
/** The tags that encode a lane state. */
export const LANE_STATE_TAGS: readonly string[] = LANE_STATES.map((s) => `job-${s}`);

const LANE_TEXT_KEYS = ["branch", "worktree", "runner", "machine", "terminal", "head", "updatedAt"] as const;
const LANE_MAX = 500;

function laneText(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v ? v.slice(0, LANE_MAX) : undefined;
}

function laneSub<K extends string>(value: unknown, keys: readonly K[]): Partial<Record<K, string>> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) {
    const v = laneText((value as Record<string, unknown>)[k]);
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A lane from frontmatter / JSON: known keys only, non-empty strings (capped),
 * `review` / `gate` sub-maps; undefined when nothing is left.
 */
export function normalizeLane(value: unknown): TaskLane | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const src = value as Record<string, unknown>;
  const lane: TaskLane = {};
  for (const k of LANE_TEXT_KEYS) {
    const v = laneText(src[k]);
    if (v !== undefined) lane[k] = v;
  }
  const review = laneSub(src.review, ["verdict", "sha"] as const);
  if (review) lane.review = review;
  const gate = laneSub(src.gate, ["status", "sha"] as const);
  if (gate) lane.gate = gate;
  return Object.keys(lane).length > 0 ? lane : undefined;
}

/** A set_lane patch: a string sets a field, null clears it, absent keeps it. */
export interface TaskLanePatch {
  branch?: string | null;
  worktree?: string | null;
  runner?: string | null;
  machine?: string | null;
  terminal?: string | null;
  head?: string | null;
  review?: { verdict?: string | null; sha?: string | null } | null;
  gate?: { status?: string | null; sha?: string | null } | null;
}

function mergeSub(
  cur: Record<string, string> | undefined,
  patch: Record<string, string | null | undefined> | null | undefined,
): Record<string, string> | undefined {
  if (patch === null) return undefined;
  if (patch === undefined) return cur;
  const out: Record<string, string> = { ...(cur ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Merge a set_lane patch into the current lane and stamp `updatedAt` (the heartbeat). */
export function applyLanePatch(current: TaskLane | undefined, patch: TaskLanePatch, now: string): TaskLane {
  const merged: Record<string, unknown> = { ...(current ?? {}) };
  for (const k of ["branch", "worktree", "runner", "machine", "terminal", "head"] as const) {
    const v = patch[k];
    if (v === null) delete merged[k];
    else if (v !== undefined) merged[k] = v;
  }
  merged.review = mergeSub(current?.review, patch.review);
  merged.gate = mergeSub(current?.gate, patch.gate);
  merged.updatedAt = now;
  return normalizeLane(merged) ?? { updatedAt: now };
}

/**
 * The task's tags with its lane state set: every `job-<state>` tag removed,
 * then `job-<state>` added (none when `state` is null). Other tags keep their order.
 */
export function laneStateTags(tags: readonly string[], state: LaneState | null): string[] {
  const out = tags.filter((t) => !LANE_STATE_TAGS.includes(t));
  if (state) out.push(`job-${state}`);
  return out;
}

/** The lane state a task's tags encode (the first `job-<state>` tag), else null. */
export function laneStateOf(tags: readonly string[]): LaneState | null {
  for (const t of tags) {
    const i = LANE_STATE_TAGS.indexOf(t);
    if (i >= 0) return LANE_STATES[i]!;
  }
  return null;
}

/**
 * When a claim last showed life: the later of `takenAt` and the lane's
 * heartbeat (`lane.updatedAt`, stamped by every set_lane). A claim TTL is
 * measured from this, so a runner that heartbeats keeps its lease.
 */
export function claimHeartbeat(takenAt: string | undefined, lane: TaskLane | undefined): string | undefined {
  const a = takenAt ? Date.parse(takenAt) : Number.NaN;
  const b = lane?.updatedAt ? Date.parse(lane.updatedAt) : Number.NaN;
  if (Number.isNaN(a)) return Number.isNaN(b) ? takenAt : lane!.updatedAt;
  if (Number.isNaN(b)) return takenAt;
  return b > a ? lane!.updatedAt : takenAt;
}

/** A lane that holds nothing but its heartbeat: what clear_lane leaves on a taken task. */
export function isHeartbeatOnlyLane(lane: TaskLane | undefined): boolean {
  const n = lane ? normalizeLane(lane) : undefined;
  return n?.updatedAt !== undefined && Object.keys(n).length === 1;
}

/**
 * The lane clear_lane leaves (SPEC.md "Lane fields"): nothing, except that a
 * `taken` task keeps its last heartbeat, so clearing the lane never ends the
 * holder's lease early.
 */
export function clearedLane(taskStatus: string | undefined, lane: TaskLane | undefined): TaskLane | undefined {
  return taskStatus === "taken" && lane?.updatedAt ? { updatedAt: lane.updatedAt } : undefined;
}

/**
 * A task's lane as read: a bare heartbeat belongs to a claim, so it reads as
 * no lane once the task is not `taken`.
 */
export function laneAsRead(taskStatus: string | undefined, lane: TaskLane | undefined): TaskLane | undefined {
  return taskStatus !== "taken" && isHeartbeatOnlyLane(lane) ? undefined : lane;
}

/** A task claim is reclaimable (stale) once its heartbeat is older than this. */
export const TASK_CLAIM_TTL_MS = 30 * 60 * 1000;

/**
 * Is a `taken` claim live at `now` (ms)? Its heartbeat ({@link claimHeartbeat})
 * is within {@link TASK_CLAIM_TTL_MS}. A claim with no readable heartbeat (no
 * `takenAt`, no `lane.updatedAt`) shows no life, so it is not fresh. The
 * cloud's `staleClaim` / reclaim rule ({@link isClaimStale}) and every "live"
 * pulse in the UI use this one rule.
 */
export function isClaimFresh(
  takenAt: string | undefined,
  lane: TaskLane | undefined,
  now: number,
  ttlMs: number = TASK_CLAIM_TTL_MS,
): boolean {
  const beat = claimHeartbeat(takenAt, lane);
  const t = beat ? Date.parse(beat) : Number.NaN;
  // Exclusive, like the server's stale rule (stale once now - t >= ttl).
  return !Number.isNaN(t) && now - t < ttlMs;
}

/**
 * Is a `taken` claim stale (reclaimable) at `now`? Exactly when it is not
 * {@link isClaimFresh}: past the TTL, or with no heartbeat at all.
 */
export function isClaimStale(
  takenAt: string | undefined,
  lane: TaskLane | undefined,
  now: number,
  ttlMs: number = TASK_CLAIM_TTL_MS,
): boolean {
  return !isClaimFresh(takenAt, lane, now, ttlMs);
}

function laneKey(lane: TaskLane | undefined): string {
  if (!lane) return "";
  const n = normalizeLane(lane);
  if (!n) return "";
  const sorted = (o: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, typeof o[k] === "object" && o[k] ? sorted(o[k] as Record<string, unknown>) : o[k]]),
    );
  return JSON.stringify(sorted(n as Record<string, unknown>));
}

// ------------------------------------------------------------ edit snapshots

/** The edit-relevant state of a task or decision at one moment. */
export interface FeedSnapshot {
  id: string;
  type: string;
  title: string;
  body: string;
  status: string;
  product?: string;
  codeAreas: string[];
  /** Sorted tags (compared for decisions only; a task's are scope events). */
  tags: string[];
  startDate?: string;
  endDate?: string;
  /** Outgoing non-membership edges as `relation>to`, sorted (memberships are scope events). */
  relations: string[];
  /** Linked decisions/constraints (for a task) or linked tasks (for a decision), either direction, sorted. */
  links: string[];
  lane?: TaskLane;
  /** A task's effective workflow state. */
  state?: string;
  refs?: TaskRef[];
}

/** The concept fields a feed snapshot reads. ConceptMeta satisfies it. */
export interface FeedConcept {
  id: string;
  type: string;
  title: string;
  status: string;
  product?: string;
  tags?: string[];
  codeAreas?: string[];
  startDate?: string;
  endDate?: string;
  lane?: TaskLane;
  state?: string;
  refs?: TaskRef[];
}

function isDecisionType(type: string | undefined): boolean {
  return type !== undefined && DECISION_TYPES.includes(type);
}

/**
 * Snapshot a task or decision/constraint for feed diffing; null for any other
 * type. `edges` must hold the concept's outgoing AND incoming edges;
 * `typeOf` resolves the other end's type (undefined = unknown / pending).
 */
export function feedSnapshot(
  concept: FeedConcept,
  body: string,
  edges: readonly Edge[],
  typeOf: (id: string) => string | undefined,
): FeedSnapshot | null {
  const isTask = concept.type === "task";
  if (!isTask && !isDecisionType(concept.type)) return null;
  const relations = new Set<string>();
  const links = new Set<string>();
  for (const e of edges) {
    if (e.from === concept.id && e.to !== concept.id && !MEMBERSHIP_RELATIONS.includes(e.relation)) {
      relations.add(`${e.relation}>${e.to}`);
    }
    const other = e.from === concept.id ? e.to : e.to === concept.id ? e.from : undefined;
    if (other === undefined || other === concept.id) continue;
    const t = typeOf(other);
    if (isTask ? isDecisionType(t) : t === "task") links.add(other);
  }
  const snap: FeedSnapshot = {
    id: concept.id,
    type: concept.type,
    title: concept.title,
    body,
    status: concept.status,
    codeAreas: [...(concept.codeAreas ?? [])],
    tags: [...(concept.tags ?? [])].sort(),
    relations: [...relations].sort(),
    links: [...links].sort(),
  };
  if (concept.product !== undefined) snap.product = concept.product;
  if (concept.startDate !== undefined) snap.startDate = concept.startDate;
  if (concept.endDate !== undefined) snap.endDate = concept.endDate;
  if (concept.lane !== undefined) snap.lane = concept.lane;
  if (isTask && concept.state !== undefined) snap.state = concept.state;
  if (isTask && concept.refs !== undefined && concept.refs.length > 0) snap.refs = concept.refs;
  return snap;
}

function changedFields(
  prev: FeedSnapshot,
  next: FeedSnapshot,
  fields: readonly DecisionEditField[] = TASK_EDIT_FIELDS,
): DecisionEditField[] {
  const out: DecisionEditField[] = [];
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const f of fields) {
    if (!same(prev[f], next[f])) out.push(f);
  }
  return out;
}

/**
 * The fields an edit changed between two snapshots of the same concept (a
 * decision/constraint's include `tags`); empty unless both exist.
 */
export function feedEditedFields(prev: FeedSnapshot | null, next: FeedSnapshot | null): string[] {
  if (!prev || !next) return [];
  return changedFields(prev, next, isDecisionType(next.type) ? DECISION_EDIT_FIELDS : TASK_EDIT_FIELDS);
}

/**
 * The feed-only events that turn `prev` into `next` (either may be null). A
 * task gets `edited` (changed fields), `lane` (lane set/changed/cleared) and
 * `decision` linked/unlinked for decisions linked or unlinked from its side.
 * A decision/constraint gets one `decision` event per task it is linked to:
 * created / edited (with fields) / linked / unlinked / deleted. A task's
 * creation and deletion are lifecycle events ({@link diffTaskEvents}), not
 * repeated here.
 */
export function diffFeedEvents(
  prev: FeedSnapshot | null,
  next: FeedSnapshot | null,
  at: string,
  ctx: TransitionContext = {},
): TaskFeedEvent[] {
  const out: TaskFeedEvent[] = [];
  const prevTask = prev?.type === "task" ? prev : null;
  const nextTask = next?.type === "task" ? next : null;
  if (nextTask) {
    const task = nextTask.id;
    if (prevTask) {
      const fields = changedFields(prevTask, nextTask);
      if (fields.length > 0) out.push({ at, task, kind: "edited", fields });
    }
    // A state change is a transition whichever path made it (transition_task,
    // take/complete/reopen moving the bucket, an upsert): never on creation,
    // which is the `created` lifecycle event.
    if (prevTask && prevTask.state !== nextTask.state && nextTask.state !== undefined) {
      out.push({
        at,
        task,
        kind: "transition",
        ...(prevTask.state !== undefined ? { from: prevTask.state } : {}),
        to: nextTask.state,
        ...(ctx.by ? { by: ctx.by } : {}),
        ...(ctx.note ? { note: ctx.note } : {}),
        ...(ctx.actor ? { actor: ctx.actor } : {}),
      });
    }
    if (laneKey(prevTask?.lane) !== laneKey(nextTask.lane)) {
      // A lane cut down to its heartbeat was cleared; dropping that heartbeat later is no news.
      const bare = isHeartbeatOnlyLane(nextTask.lane);
      const wasBare = isHeartbeatOnlyLane(prevTask?.lane);
      const cleared = bare && prevTask?.lane !== undefined && !wasBare;
      if (nextTask.lane || !wasBare) out.push({ at, task, kind: "lane", lane: cleared ? null : (nextTask.lane ?? null) });
    }
    const before = new Set(prevTask?.links ?? []);
    const after = new Set(nextTask.links);
    for (const d of nextTask.links) {
      if (!before.has(d)) out.push({ at, task, kind: "decision", concept: d, change: "linked" });
    }
    for (const d of prevTask?.links ?? []) {
      if (!after.has(d)) out.push({ at, task, kind: "decision", concept: d, change: "unlinked" });
    }
  }

  const prevDec = prev && isDecisionType(prev.type) ? prev : null;
  const nextDec = next && isDecisionType(next.type) ? next : null;
  if (prevDec || nextDec) {
    const concept = (nextDec ?? prevDec)!.id;
    const before = new Set(prevDec?.links ?? []);
    const after = new Set(nextDec?.links ?? []);
    const fields = prevDec && nextDec ? changedFields(prevDec, nextDec, DECISION_EDIT_FIELDS) : [];
    for (const task of nextDec?.links ?? []) {
      if (!before.has(task)) {
        out.push({ at, task, kind: "decision", concept, change: prevDec ? "linked" : "created" });
      } else if (fields.length > 0) {
        out.push({ at, task, kind: "decision", concept, change: "edited", fields });
      }
    }
    for (const task of prevDec?.links ?? []) {
      if (!after.has(task)) {
        out.push({ at, task, kind: "decision", concept, change: nextDec ? "unlinked" : "deleted" });
      }
    }
  }
  return out;
}

/** Who made a write and why: stamped on the `transition` event it records. */
export interface TransitionContext {
  /** Who the caller says made it: advisory, shown as the mover. */
  by?: string;
  note?: string;
  /** The authenticated caller, set by the host (never from a request body). */
  actor?: string;
}

// ------------------------------------------------------------------- cursor

export const TASK_FEED_DEFAULT_LIMIT = 100;
export const TASK_FEED_MAX_LIMIT = 500;
/** Most log entries one feed call scans (a filtered read pages through long gaps). */
export const TASK_FEED_MAX_SCAN = 5000;

/** Where a cursor points: the store kind and the append position after the last event read. */
export interface FeedCursor {
  /** `do` = cloud VaultDO table (position = seq); `log` = local jsonl (position = byte offset). */
  store: "do" | "log";
  pos: number;
  /** `log`: a check of the line that ends at `pos`, so a rewritten log is detected. */
  check?: string;
}

const CURSOR_RE = /^tf1\.(do|log)\.([0-9a-z]+)(?:\.([0-9a-z]+))?$/;

/** Encode a cursor. Opaque to clients: they only store and send it back. */
export function encodeFeedCursor(c: FeedCursor): string {
  return `tf1.${c.store}.${Math.max(0, Math.floor(c.pos)).toString(36)}${c.check ? `.${c.check}` : ""}`;
}

/** Decode a cursor; null when it is not one this version wrote. */
export function decodeFeedCursor(raw: string): FeedCursor | null {
  const m = CURSOR_RE.exec(raw.trim());
  if (!m) return null;
  const pos = Number.parseInt(m[2]!, 36);
  if (!Number.isSafeInteger(pos) || pos < 0) return null;
  const store = m[1] as FeedCursor["store"];
  // Each store's own shape only, exactly as encodeFeedCursor writes it: a
  // VaultDO cursor never has a check; a log cursor has one at every position
  // but 0. Anything else (tf1.do.1.extra) is not a cursor and answers reset.
  if (store === "do" ? m[3] !== undefined : (pos === 0) !== (m[3] === undefined)) return null;
  return { store, pos, ...(m[3] ? { check: m[3] } : {}) };
}

/**
 * A cursor into a feed derived from commits (git-native stores): the commit
 * whose events were read and how many of them. `consumed` undefined = all of
 * the commit's events. `sha` null = before the first commit.
 */
export interface GitFeedCursor {
  sha: string | null;
  consumed?: number;
}

const GIT_CURSOR_RE = /^tf2\.(root|[0-9a-f]{40})(?:\.([0-9a-z]+))?$/;

/** Encode a commit cursor: `tf2.<sha>`, `tf2.<sha>.<n>` (n events of that commit read), or `tf2.root`. */
export function encodeGitFeedCursor(c: GitFeedCursor): string {
  if (c.sha === null) return "tf2.root";
  return c.consumed === undefined ? `tf2.${c.sha}` : `tf2.${c.sha}.${Math.max(0, Math.floor(c.consumed)).toString(36)}`;
}

/** Decode a commit cursor; null when it is not one (a `tf1.` cursor included: those answer reset). */
export function decodeGitFeedCursor(raw: string): GitFeedCursor | null {
  const m = GIT_CURSOR_RE.exec(raw.trim());
  if (!m) return null;
  if (m[1] === "root") return m[2] === undefined ? { sha: null } : null;
  if (m[2] === undefined) return { sha: m[1] };
  const n = Number.parseInt(m[2], 36);
  return Number.isSafeInteger(n) && n >= 0 ? { sha: m[1], consumed: n } : null;
}

/** FNV-1a 32-bit of a log line, base 36: the `log` cursor's rewrite check. */
export function feedLineCheck(line: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < line.length; i++) {
    h ^= line.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

// ------------------------------------------------------------------ filters

/** Feed filters (AND-ed): any of `tags`, inside `epic`'s closure. */
export interface TaskFeedFilter {
  tags?: string[];
  epic?: string;
}

/**
 * A predicate for feed events. An event matches `tags` when its task has one
 * of them now, or the event adds/removes one of them (`scope: "tag:<t>"`); it
 * matches `epic` when its task is in the epic's closure now, or the event
 * moves the task into/out of the closure: its scope is in the closure now, or
 * was inside it when the event was recorded (`within`, the scope's ancestors
 * then, see {@link scopeAncestors}), so a removal stays visible after its
 * scope later leaves the epic. An unknown epic id throws
 * {@link UnknownScopeError}.
 */
export function taskFeedFilter(
  filter: TaskFeedFilter,
  concepts: readonly { id: string; tags: string[] }[],
  edges: readonly Edge[],
): (e: TaskFeedEvent, within?: readonly string[]) => boolean {
  const tags = (filter.tags ?? []).filter((t) => t.length > 0);
  const byId = new Map(concepts.map((c) => [c.id, c]));
  let closure: Set<string> | null = null;
  if (filter.epic) {
    if (!byId.has(filter.epic)) throw new UnknownScopeError(`unknown epic: "${filter.epic}"`);
    closure = scopeClosure(filter.epic, edges);
  }
  if (tags.length === 0 && !closure) return () => true;
  const tagScopes = new Set(tags.map((t) => `tag:${t}`));
  return (e, within) => {
    const task = byId.get(e.task);
    if (tags.length > 0) {
      const hit = (task?.tags ?? []).some((t) => tags.includes(t)) || (e.scope !== undefined && tagScopes.has(e.scope));
      if (!hit) return false;
    }
    if (closure) {
      const inside = closure;
      const hit =
        inside.has(e.task) ||
        (e.scope !== undefined && inside.has(e.scope)) ||
        (within ?? []).some((id) => inside.has(id));
      if (!hit) return false;
    }
    return true;
  };
}

/**
 * The concepts a membership scope sits inside: every concept reached from
 * `scope` over outgoing part_of/realizes edges (a feature's epic, that epic's
 * domain, …), cycle-safe, at most 6 hops like {@link scopeClosure}. A store
 * records them on a `scope_added` / `scope_removed` event as `within`, so an
 * epic-filtered feed still shows the event after the scope moves out of the
 * epic. A `tag:` scope has none.
 */
export function scopeAncestors(scope: string, edges: readonly Edge[]): string[] {
  if (scope.startsWith("tag:")) return [];
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (!MEMBERSHIP_RELATIONS.includes(e.relation)) continue;
    const list = out.get(e.from);
    if (list) list.push(e.to);
    else out.set(e.from, [e.to]);
  }
  const seen = new Set<string>([scope]);
  const found: string[] = [];
  let frontier = [scope];
  for (let hop = 0; hop < 6 && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const to of out.get(id) ?? []) {
        if (seen.has(to)) continue;
        seen.add(to);
        found.push(to);
        next.push(to);
      }
    }
    frontier = next;
  }
  return found;
}

// ------------------------------------------------------------------- paging

/** One log entry: the event and the append position right after it. */
export interface FeedEntry {
  pos: number;
  event: TaskFeedEvent;
  /**
   * Recorded but not news: history a store reconstructed from a task's
   * fields while writing (pre-log completions and the like). Skipped by the
   * feed like `backfilled`, still read by burndown.
   */
  hidden?: boolean;
  /** `scope_added` / `scope_removed`: the scope's ancestors when it was recorded ({@link scopeAncestors}). */
  within?: string[];
}

/**
 * Pick one page from log entries that follow the cursor, in append order:
 * up to `limit` matching events, scanning at most `maxScan` entries. Backfilled
 * (synthesized pre-log) events never reach the feed but still advance the
 * cursor. `lastPos` is the position after the last entry scanned (undefined =
 * nothing scanned); `hasMore` is true when entries remain after it.
 */
export function selectFeedPage(
  entries: readonly FeedEntry[],
  limit: number,
  match: (e: TaskFeedEvent, within?: readonly string[]) => boolean,
  maxScan = TASK_FEED_MAX_SCAN,
): { events: TaskFeedEvent[]; lastPos: number | undefined; hasMore: boolean } {
  const events: TaskFeedEvent[] = [];
  let lastPos: number | undefined;
  let i = 0;
  for (; i < entries.length && i < maxScan && events.length < limit; i++) {
    const { pos, event, hidden, within } = entries[i]!;
    lastPos = pos;
    if (hidden || event.backfilled || !isTaskFeedKind(event.kind)) continue;
    if (match(event, within)) events.push(event);
  }
  return { events, lastPos, hasMore: i < entries.length };
}

/** Clamp a requested page size to 1..{@link TASK_FEED_MAX_LIMIT} (default {@link TASK_FEED_DEFAULT_LIMIT}). */
export function feedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return TASK_FEED_DEFAULT_LIMIT;
  return Math.min(TASK_FEED_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** A feed page as both stores return it (contracts `taskFeedResultSchema`). */
export interface TaskFeedResult {
  events: TaskFeedEvent[];
  /** Send back as `since` to continue after these events. */
  cursor: string;
  /** More log entries follow `cursor`: call again without waiting. */
  hasMore: boolean;
  /**
   * The `since` cursor was unknown, rewritten or older than the retained log:
   * no events are returned and `cursor` is the head. Reconcile from
   * list_tasks, then continue from `cursor`.
   */
  reset?: true;
}

/** Feed query options (both stores). `since: "now"` returns the head cursor and no events. */
export interface TaskFeedOptions extends TaskFeedFilter {
  since?: string;
  limit?: number;
}
