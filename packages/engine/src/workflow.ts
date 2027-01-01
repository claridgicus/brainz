/**
 * Custom task workflows (SPEC.md "Task workflows"): a vault's own ordered task
 * states, each mapped to one of the core lifecycle buckets (`open` / `taken` /
 * `done`), the transitions allowed between them, and the typed `refs` a task
 * carries to things outside the vault (work items, PRs, previews, URLs).
 *
 * The bucket is what everything else reads (take_task, complete_task,
 * burndown, the board's hide-done, orchestration), so a custom state never
 * changes how those behave: `taskStatus` is always the bucket of the task's
 * state. A task's stored state is kept only while it agrees with its bucket;
 * otherwise it reads as the bucket's first state ({@link effectiveTaskState}).
 *
 * Pure and Workers-safe: no clock reads, no fs, no node-only APIs.
 */
import { TASK_STATUSES } from "./types.js";
import type { TaskRef, TaskRefKind, TaskStatus } from "./types.js";

export const TASK_BUCKETS: readonly TaskStatus[] = TASK_STATUSES;
export const TASK_REF_KINDS: readonly TaskRefKind[] = ["workitem", "pr", "preview", "url"];

/** One workflow state: its id, an optional display label, and its lifecycle bucket. */
export interface WorkflowState {
  id: string;
  label?: string;
  bucket: TaskStatus;
}

/**
 * A vault's task workflow: its states in display order and, optionally, the
 * moves allowed from each state. Without `transitions` any state can move to
 * any other; with it, a state the map doesn't name has no moves out. An empty
 * map is refused (it would block every move while reading like "no rules"):
 * leave `transitions` out to allow every move, or list each state with `[]`.
 */
export interface TaskWorkflow {
  states: WorkflowState[];
  transitions?: Record<string, string[]>;
}

/** Today's workflow, the default for every vault: one state per bucket, any move allowed. */
export const DEFAULT_TASK_WORKFLOW: TaskWorkflow = {
  states: [
    { id: "open", bucket: "open" },
    { id: "taken", bucket: "taken" },
    { id: "done", bucket: "done" },
  ],
};

/** The name a typed-field schema uses for the vault's state list (`x-enumFrom`). */
export const TASK_STATES_ENUM = "taskStates";

/** Limits on a workflow config. */
export const WORKFLOW_MAX_STATES = 30;
const STATE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const LABEL_MAX = 60;
/** Limits on a task's refs. */
export const TASK_REFS_MAX = 20;
const REF_TEXT_MAX = 2000;

/** One problem with a field value, in the typed-field validator's shape. */
export interface FieldError {
  /** JSON-pointer-ish path, e.g. `state`, `refs/0/url`, `states/2/bucket`. */
  path: string;
  /** What failed: `enum`, `type`, `required`, `format`, `maxItems`, `uniqueItems`, … */
  keyword: string;
  message: string;
}

/** A workflow config that failed to validate. */
export class WorkflowConfigError extends Error {
  constructor(readonly fieldErrors: FieldError[]) {
    super(`invalid task workflow: ${fieldErrors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);
    this.name = "WorkflowConfigError";
  }
}

/** Task fields that failed to validate against the vault's workflow. */
export class TaskFieldsError extends Error {
  constructor(readonly fieldErrors: FieldError[]) {
    super(`invalid task fields: ${fieldErrors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);
    this.name = "TaskFieldsError";
  }
}

/** A transition the workflow does not allow (or to a state it doesn't have). */
export class TransitionError extends Error {
  constructor(
    message: string,
    readonly from: string,
    readonly to: string,
    readonly allowed: string[],
  ) {
    super(message);
    this.name = "TransitionError";
  }
}

// ---------------------------------------------------------------- config

/**
 * Check a raw workflow config; returns the problems (empty = valid). Rules:
 * 1–30 states, ids unique and slug-like (lowercase alnum, `_`, `-`), every
 * bucket used at least once, and transitions only between known states (a
 * `transitions` map, when given, names at least one state).
 */
export function workflowErrors(raw: unknown): FieldError[] {
  const errors: FieldError[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return [{ path: "", keyword: "type", message: "must be an object {states, transitions?}" }];
  }
  const src = raw as Record<string, unknown>;
  if (!Array.isArray(src.states) || src.states.length === 0) {
    return [{ path: "states", keyword: "required", message: "needs at least one state" }];
  }
  if (src.states.length > WORKFLOW_MAX_STATES) {
    errors.push({ path: "states", keyword: "maxItems", message: `at most ${WORKFLOW_MAX_STATES} states` });
  }
  const ids = new Set<string>();
  src.states.forEach((s, i) => {
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      errors.push({ path: `states/${i}`, keyword: "type", message: "must be an object {id, label?, bucket}" });
      return;
    }
    const st = s as Record<string, unknown>;
    if (typeof st.id !== "string" || !STATE_ID_RE.test(st.id)) {
      errors.push({
        path: `states/${i}/id`,
        keyword: "format",
        message: "must be 1-48 chars of lowercase letters, digits, _ or -, starting with a letter or digit",
      });
    } else if (ids.has(st.id)) {
      errors.push({ path: `states/${i}/id`, keyword: "uniqueItems", message: `duplicate state "${st.id}"` });
    } else {
      ids.add(st.id);
    }
    if (st.label !== undefined && (typeof st.label !== "string" || st.label.trim().length > LABEL_MAX)) {
      errors.push({ path: `states/${i}/label`, keyword: "type", message: `must be a string of at most ${LABEL_MAX} chars` });
    }
    if (!TASK_BUCKETS.includes(st.bucket as TaskStatus)) {
      errors.push({ path: `states/${i}/bucket`, keyword: "enum", message: "must be one of open, taken, done" });
    }
  });
  for (const bucket of TASK_BUCKETS) {
    const used = src.states.some(
      (s) => s && typeof s === "object" && (s as Record<string, unknown>).bucket === bucket,
    );
    if (!used) {
      errors.push({ path: "states", keyword: "required", message: `needs at least one "${bucket}" state` });
    }
  }
  if (src.transitions !== undefined && src.transitions !== null) {
    if (typeof src.transitions !== "object" || Array.isArray(src.transitions)) {
      errors.push({ path: "transitions", keyword: "type", message: "must be a map {from: [to, …]}" });
    } else if (Object.keys(src.transitions).length === 0) {
      errors.push({
        path: "transitions",
        keyword: "minProperties",
        message: "an empty map would block every move: leave transitions out to allow any move, or list each state's moves",
      });
    } else {
      for (const [from, tos] of Object.entries(src.transitions as Record<string, unknown>)) {
        if (!ids.has(from)) {
          errors.push({ path: `transitions/${from}`, keyword: "enum", message: `unknown state "${from}"` });
        }
        if (!Array.isArray(tos)) {
          errors.push({ path: `transitions/${from}`, keyword: "type", message: "must be a list of states" });
          continue;
        }
        tos.forEach((to, j) => {
          if (typeof to !== "string" || !ids.has(to)) {
            errors.push({
              path: `transitions/${from}/${j}`,
              keyword: "enum",
              message: `unknown state ${JSON.stringify(to)}`,
            });
          }
        });
      }
    }
  }
  return errors;
}

/**
 * Parse a workflow config, throwing {@link WorkflowConfigError} when invalid.
 * The result is canonical: labels trimmed (empty dropped), transition lists
 * de-duplicated with self-moves removed, in state order.
 */
export function parseWorkflow(raw: unknown): TaskWorkflow {
  const errors = workflowErrors(raw);
  if (errors.length > 0) throw new WorkflowConfigError(errors);
  const src = raw as { states: WorkflowState[]; transitions?: Record<string, string[]> | null };
  const states: WorkflowState[] = src.states.map((s) => {
    const label = typeof s.label === "string" ? s.label.trim() : "";
    return { id: s.id, ...(label ? { label } : {}), bucket: s.bucket };
  });
  if (!src.transitions) return { states };
  const order = new Map(states.map((s, i) => [s.id, i]));
  const transitions: Record<string, string[]> = {};
  for (const s of states) {
    // Own keys only: a state id like `constructor` must not reach Object.prototype.
    if (!Object.hasOwn(src.transitions, s.id)) continue;
    const tos = src.transitions[s.id]!;
    transitions[s.id] = [...new Set(tos)]
      .filter((t) => t !== s.id)
      .sort((a, b) => order.get(a)! - order.get(b)!);
  }
  return { states, transitions };
}

/**
 * A stored workflow config, read leniently: an absent or invalid one is the
 * default workflow (a host never fails a read over a bad config; writes of a
 * config are validated with {@link parseWorkflow}).
 */
export function workflowOrDefault(raw: unknown): TaskWorkflow {
  if (raw === undefined || raw === null) return DEFAULT_TASK_WORKFLOW;
  try {
    return parseWorkflow(withoutEmptyTransitions(raw));
  } catch {
    return DEFAULT_TASK_WORKFLOW;
  }
}

/**
 * A config stored before an empty `transitions` map was refused kept its
 * meaning, "no moves at all": read it as every state listed with `[]` (the
 * explicit, valid form of the same thing) instead of dropping the workflow.
 */
function withoutEmptyTransitions(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const src = raw as Record<string, unknown>;
  const t = src.transitions;
  if (!t || typeof t !== "object" || Array.isArray(t) || Object.keys(t).length > 0) return raw;
  if (!Array.isArray(src.states)) return raw;
  const transitions: Record<string, string[]> = {};
  for (const s of src.states) {
    const id = s && typeof s === "object" ? (s as Record<string, unknown>).id : undefined;
    if (typeof id === "string") transitions[id] = [];
  }
  return { ...src, transitions };
}

/**
 * True when the workflow is the default open/taken/done one: the three
 * states in that order, each in its own bucket, unlabelled, and every move
 * allowed (no transitions map, or one that allows every move). Compared by
 * structure, not serialisation, so key order or an unused `label: undefined`
 * doesn't matter. It decides whether the board shows per-state columns.
 */
export function isDefaultWorkflow(wf: TaskWorkflow): boolean {
  const def = DEFAULT_TASK_WORKFLOW.states;
  if (wf.states.length !== def.length) return false;
  const sameStates = wf.states.every(
    (s, i) => s.id === def[i]!.id && s.bucket === def[i]!.bucket && (s.label === undefined || s.label === ""),
  );
  if (!sameStates) return false;
  return wf.states.every((s) => {
    const allowed = new Set(allowedTransitions(wf, s.id));
    return wf.states.every((t) => t.id === s.id || allowed.has(t.id));
  });
}

/** The enums a typed-field schema can name (`x-enumFrom`): `taskStates` = the state ids. */
export function workflowEnums(wf: TaskWorkflow): Record<string, string[]> {
  return { [TASK_STATES_ENUM]: wf.states.map((s) => s.id) };
}

// ----------------------------------------------------------------- states

/** The state with this id, if the workflow has it. */
export function workflowState(wf: TaskWorkflow, id: string | undefined | null): WorkflowState | undefined {
  return id ? wf.states.find((s) => s.id === id) : undefined;
}

/** The bucket's first state: where take_task, complete_task and a reopen put a task. */
export function defaultStateFor(wf: TaskWorkflow, bucket: TaskStatus): string {
  return (wf.states.find((s) => s.bucket === bucket) ?? { id: bucket }).id;
}

/**
 * A task's state as read: its stored state when the workflow has it and its
 * bucket matches the task's `taskStatus` (absent = open), else the bucket's
 * first state. So a task from before the workflow, or one whose status was
 * changed by take/complete/reopen, still reads as a real state.
 */
export function effectiveTaskState(
  task: { taskStatus?: TaskStatus; state?: string },
  wf: TaskWorkflow,
): string {
  const bucket = task.taskStatus ?? "open";
  const stored = workflowState(wf, task.state);
  return stored && stored.bucket === bucket ? stored.id : defaultStateFor(wf, bucket);
}

/** The states a task in `from` may move to (never `from` itself). */
export function allowedTransitions(wf: TaskWorkflow, from: string): string[] {
  if (!wf.transitions) return wf.states.map((s) => s.id).filter((id) => id !== from);
  // Own keys only: a state id like `constructor` must not reach Object.prototype.
  return Object.hasOwn(wf.transitions, from) ? [...(wf.transitions[from] ?? [])] : [];
}

/**
 * Check a move from `from` to `to`; returns the target state or throws
 * {@link TransitionError} carrying the allowed list. A move to the current
 * state is refused too (nothing would happen, and nothing would be recorded).
 */
export function checkTransition(wf: TaskWorkflow, from: string, to: string): WorkflowState {
  const allowed = allowedTransitions(wf, from);
  const target = workflowState(wf, to);
  if (!target) {
    throw new TransitionError(
      `unknown state "${to}"; this vault's states are ${wf.states.map((s) => s.id).join(", ")}`,
      from,
      to,
      allowed,
    );
  }
  if (to === from) {
    throw new TransitionError(`task is already in "${to}"`, from, to, allowed);
  }
  if (!allowed.includes(to)) {
    throw new TransitionError(
      `cannot move from "${from}" to "${to}"; allowed: ${allowed.length > 0 ? allowed.join(", ") : "none"}`,
      from,
      to,
      allowed,
    );
  }
  return target;
}

/**
 * The lifecycle fields a write must set when a task enters `target` at
 * `now` from `fromBucket`: the bucket as `taskStatus`, plus `takenBy`/`takenAt`
 * on entering `taken` from another bucket and `doneAt` on entering `done`.
 * `null` clears a field that no longer holds: entering `open` drops the claim
 * and `doneAt` (like a reopen), entering `taken` drops `doneAt`. Moves inside
 * one bucket change only the state.
 */
export function transitionLifecycle(
  target: WorkflowState,
  fromBucket: TaskStatus,
  by: string,
  now: string,
): { taskStatus: TaskStatus; takenBy?: string | null; takenAt?: string | null; doneAt?: string | null } {
  if (target.bucket === fromBucket) return { taskStatus: target.bucket };
  if (target.bucket === "taken") return { taskStatus: "taken", takenBy: by, takenAt: now, doneAt: null };
  if (target.bucket === "done") return { taskStatus: "done", doneAt: now };
  return { taskStatus: "open", takenBy: null, takenAt: null, doneAt: null };
}

/**
 * The claim fields that stop holding when a write moves an existing task from
 * bucket `from` to `to` (absent = open): entering `open` drops the claim and
 * `doneAt`, entering `taken` drops `doneAt`, the same rule as
 * {@link transitionLifecycle}. The bucket decides, so these are dropped even
 * when the same write passes a value for them (a caller sending back the
 * fields it read must not restore the old claim). A write inside one bucket
 * drops nothing.
 */
export function staleClaimFields(
  from: TaskStatus | undefined | null,
  to: TaskStatus | undefined | null,
): readonly ("takenBy" | "takenAt" | "doneAt")[] {
  const target = to ?? "open";
  if (target === (from ?? "open")) return [];
  if (target === "open") return ["takenBy", "takenAt", "doneAt"];
  return target === "taken" ? ["doneAt"] : [];
}

/**
 * The state a write stores, given what the input asked for. An explicit
 * `inputState` wins (it was validated). Otherwise the stored state is kept
 * only while its bucket still matches the task's new `taskStatus`; a bucket
 * change by any other path (take, complete, reopen, a raw taskStatus edit)
 * clears it, so the task reads as the new bucket's first state.
 */
export function storedStateAfterWrite(
  wf: TaskWorkflow,
  prevState: string | undefined | null,
  nextStatus: TaskStatus | undefined | null,
  inputState?: string | null,
): string | null {
  if (inputState === null) return null;
  if (inputState !== undefined) return inputState;
  const prev = workflowState(wf, prevState);
  return prev && prev.bucket === (nextStatus ?? "open") ? prev.id : null;
}

// ------------------------------------------------------------------- refs

/** A task's refs from frontmatter / JSON, leniently: well-formed entries only. */
export function normalizeRefs(value: unknown): TaskRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: TaskRef[] = [];
  for (const r of value) {
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    const src = r as Record<string, unknown>;
    if (!TASK_REF_KINDS.includes(src.kind as TaskRefKind)) continue;
    if (typeof src.url !== "string" || !src.url.trim()) continue;
    const ref: TaskRef = { kind: src.kind as TaskRefKind, url: src.url.trim().slice(0, REF_TEXT_MAX) };
    if (typeof src.id === "string" && src.id.trim()) ref.id = src.id.trim().slice(0, REF_TEXT_MAX);
    out.push(ref);
    if (out.length >= TASK_REFS_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// ------------------------------------------------------------- validation

/** The workflow-typed fields a task write can carry. */
export interface TaskFieldsInput {
  state?: string | null;
  refs?: unknown;
}

/**
 * Validate a task write's typed fields against the vault's workflow: `state`
 * must be one of the vault's states; `refs` a list (at most 20) of
 * `{kind: workitem|pr|preview|url, id?, url}` with an http(s) `url`. Returns
 * the problems (empty = valid). The single hook upsert_concept and create_task
 * call on both hosts; transition_task checks its move with
 * {@link checkTransition} instead.
 */
export function validateTaskFields(input: TaskFieldsInput, wf: TaskWorkflow): FieldError[] {
  const errors: FieldError[] = [];
  if (input.state !== undefined && input.state !== null) {
    if (typeof input.state !== "string" || !workflowState(wf, input.state)) {
      errors.push({
        path: "state",
        keyword: "enum",
        message: `must be one of this vault's states: ${wf.states.map((s) => s.id).join(", ")}`,
      });
    }
  }
  if (input.refs !== undefined && input.refs !== null) {
    if (!Array.isArray(input.refs)) {
      errors.push({ path: "refs", keyword: "type", message: "must be a list of {kind, id?, url}" });
    } else {
      if (input.refs.length > TASK_REFS_MAX) {
        errors.push({ path: "refs", keyword: "maxItems", message: `at most ${TASK_REFS_MAX} refs` });
      }
      input.refs.forEach((r, i) => {
        if (!r || typeof r !== "object" || Array.isArray(r)) {
          errors.push({ path: `refs/${i}`, keyword: "type", message: "must be an object {kind, id?, url}" });
          return;
        }
        const ref = r as Record<string, unknown>;
        if (!TASK_REF_KINDS.includes(ref.kind as TaskRefKind)) {
          errors.push({ path: `refs/${i}/kind`, keyword: "enum", message: `must be one of ${TASK_REF_KINDS.join(", ")}` });
        }
        if (typeof ref.url !== "string" || !isHttpUrl(ref.url.trim()) || ref.url.length > REF_TEXT_MAX) {
          errors.push({ path: `refs/${i}/url`, keyword: "format", message: "must be an http(s) URL" });
        }
        if (ref.id !== undefined && (typeof ref.id !== "string" || ref.id.length > REF_TEXT_MAX)) {
          errors.push({ path: `refs/${i}/id`, keyword: "type", message: "must be a string" });
        }
        for (const k of Object.keys(ref)) {
          if (k !== "kind" && k !== "id" && k !== "url") {
            errors.push({ path: `refs/${i}/${k}`, keyword: "additionalProperties", message: "unknown key" });
          }
        }
      });
    }
  }
  return errors;
}

/**
 * {@link validateTaskFields} for a write, throwing {@link TaskFieldsError}.
 * Only a `task` carries a state or refs; on any other type they are refused.
 */
export function assertTaskFields(type: string, input: TaskFieldsInput, wf: TaskWorkflow): void {
  const has = (input.state !== undefined && input.state !== null) || (input.refs !== undefined && input.refs !== null);
  if (has && type !== "task") {
    throw new TaskFieldsError([
      { path: input.state != null ? "state" : "refs", keyword: "type", message: "only a task has a workflow state or refs" },
    ]);
  }
  const errors = validateTaskFields(input, wf);
  if (errors.length > 0) throw new TaskFieldsError(errors);
}

/**
 * The lifecycle pair a task write stores: its `taskStatus` and stored
 * `state`. Validates the input's typed fields ({@link assertTaskFields}); an
 * explicit `state` sets `taskStatus` to its bucket (a `taskStatus` in the same
 * input must agree), otherwise the stored state follows
 * {@link storedStateAfterWrite}. A write that creates the task (`isNew`)
 * may only name an `open` state. A non-task stores neither state nor refs.
 */
export function resolveTaskWrite(
  wf: TaskWorkflow,
  args: {
    type: string;
    prevStatus: TaskStatus | undefined | null;
    prevState: string | undefined | null;
    input: { taskStatus?: TaskStatus; state?: string | null; refs?: unknown };
    /** The write creates the task (a new id, or a concept retyped to `task`). */
    isNew?: boolean;
  },
): { taskStatus: TaskStatus | null; state: string | null } {
  const { type, input } = args;
  assertTaskFields(type, input, wf);
  let taskStatus: TaskStatus | null = input.taskStatus ?? args.prevStatus ?? null;
  if (type !== "task") return { taskStatus, state: null };
  if (typeof input.state === "string") {
    const target = workflowState(wf, input.state)!;
    if (input.taskStatus !== undefined && input.taskStatus !== target.bucket) {
      throw new TaskFieldsError([
        {
          path: "taskStatus",
          keyword: "const",
          message: `state "${target.id}" is a "${target.bucket}" state; taskStatus "${input.taskStatus}" disagrees`,
        },
      ]);
    }
    if (args.isNew && target.bucket !== "open") {
      throw new TaskFieldsError([
        { path: "state", keyword: "enum", message: `a new task starts in an open state, not "${target.id}"` },
      ]);
    }
    taskStatus = target.bucket;
  }
  return { taskStatus, state: storedStateAfterWrite(wf, args.prevState, taskStatus, input.state) };
}
