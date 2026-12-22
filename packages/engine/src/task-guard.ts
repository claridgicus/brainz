/**
 * The create-task guard (SPEC.md "create_task guard"): `create_task` never
 * overwrites an existing concept, and a task that looks like one already in
 * the vault is refused with the candidates. The caller resolves a refusal
 * with `duplicateOf` (fold the report into the existing task) or `force`
 * (create a separate task anyway, under a unique id, linked `related_to` the
 * candidates).
 *
 * The whole decision lives here so the local stdio server / CLI (core
 * `Vault.createTask`) and Brainz Cloud (VaultDO `createTask`, used by the
 * remote MCP and REST `POST …/tasks`) behave the same. Hosts supply storage
 * reads, the hybrid search and the write through {@link TaskGuardHost}.
 * Pure TypeScript: no fs/sqlite/node-only APIs (Workers-compatible).
 */
import { extractWikiLinks } from "./note.js";
import {
  DEFAULT_LINK_SUGGEST_SETTINGS,
  pickAutoLink,
  rankLinkSuggestions,
  type LinkCandidate,
  type LinkSuggestion,
} from "./orphans.js";
import type { FieldsRefusal } from "./type-schema.js";
import { slugify } from "./slugify.js";
import { createTaskRelations, type CreateTaskLinks } from "./tasks.js";
import type { TaskRefInput, TaskStatus, UpsertInput } from "./types.js";
import { DEFAULT_TASK_WORKFLOW, validateTaskFields, workflowState, type TaskWorkflow } from "./workflow.js";

// ----------------------------------------------------------------- settings

/** Per-vault guard settings (local `brainz.config.json` `taskGuard`; cloud VaultDO meta). */
export interface TaskGuardSettings {
  /** Refuse similar tasks (the exists check is always on). */
  similarity: boolean;
  /** Lexical similarity (0..1, title-weighted token Dice) at/above which a task is "similar". */
  lexicalThreshold: number;
  /** Embedding cosine at/above which a task is "similar" (used when embeddings are available). */
  semanticThreshold: number;
  /** An unlinked task is auto-linked to its top suggestion when it scores at/above this… */
  autoLinkThreshold: number;
  /** …and leads the runner-up by at least this much (SPEC.md "Orphan guard"). */
  autoLinkMargin: number;
}

export const DEFAULT_TASK_GUARD_SETTINGS: TaskGuardSettings = {
  similarity: true,
  lexicalThreshold: 0.7,
  semanticThreshold: 0.9,
  autoLinkThreshold: DEFAULT_LINK_SUGGEST_SETTINGS.autoLinkThreshold,
  autoLinkMargin: DEFAULT_LINK_SUGGEST_SETTINGS.autoLinkMargin,
};

/** Bounds a configured threshold is clamped to. */
export const TASK_GUARD_BOUNDS = {
  lexicalThreshold: { min: 0.3, max: 1 },
  semanticThreshold: { min: 0.5, max: 1 },
  autoLinkThreshold: { min: 0.5, max: 1 },
  autoLinkMargin: { min: 0, max: 0.5 },
} as const;

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Normalize stored/partial settings: unknown keys dropped, thresholds clamped, defaults filled. */
export function normalizeTaskGuardSettings(input?: unknown): TaskGuardSettings {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const d = DEFAULT_TASK_GUARD_SETTINGS;
  const b = TASK_GUARD_BOUNDS;
  return {
    similarity: typeof raw.similarity === "boolean" ? raw.similarity : d.similarity,
    lexicalThreshold: clamp(raw.lexicalThreshold, b.lexicalThreshold.min, b.lexicalThreshold.max, d.lexicalThreshold),
    semanticThreshold: clamp(
      raw.semanticThreshold,
      b.semanticThreshold.min,
      b.semanticThreshold.max,
      d.semanticThreshold,
    ),
    autoLinkThreshold: clamp(
      raw.autoLinkThreshold,
      b.autoLinkThreshold.min,
      b.autoLinkThreshold.max,
      d.autoLinkThreshold,
    ),
    autoLinkMargin: clamp(raw.autoLinkMargin, b.autoLinkMargin.min, b.autoLinkMargin.max, d.autoLinkMargin),
  };
}

/** Apply a partial change to the current settings (then normalize). */
export function patchTaskGuardSettings(
  current: TaskGuardSettings,
  patch: Partial<TaskGuardSettings>,
): TaskGuardSettings {
  const next: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) next[k] = v;
  return normalizeTaskGuardSettings(next);
}

// --------------------------------------------------------------- similarity

/** How much of the body joins the title in the similarity query and score. */
export const TASK_GUARD_BODY_HEAD = 400;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "into", "its",
  "has", "have", "not", "but", "you", "your", "can", "all", "any", "our", "out", "use",
  // Task verbs and filler that nearly every task title shares.
  "add", "fix", "make", "update", "new", "task", "should", "when", "then", "also", "via",
  "per", "using", "need", "needs", "support", "allow", "handle", "now",
]);

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length >= 3 && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return (2 * inter) / (a.size + b.size);
}

/** The text a new task is searched and embedded by: its title plus the head of its body. */
export function taskGuardQuery(title: string, body: string): string {
  return `${title.trim()}\n${body.trim().slice(0, TASK_GUARD_BODY_HEAD)}`.trim();
}

/**
 * Lexical similarity of two tasks in 0..1: identical title slugs ⇒ 1,
 * otherwise 0.6 × token Dice of the titles + 0.4 × token Dice of title plus
 * the body's head. Stopwords and common task verbs ("add", "fix", …) are
 * ignored, so titles that only share a verb don't match.
 */
export function taskSimilarity(
  a: { title: string; body: string },
  b: { title: string; body: string },
): number {
  const sa = slugify(a.title);
  if (sa !== "" && sa === slugify(b.title)) return 1;
  const title = dice(tokens(a.title), tokens(b.title));
  const head = dice(
    tokens(`${a.title} ${a.body.slice(0, TASK_GUARD_BODY_HEAD)}`),
    tokens(`${b.title} ${b.body.slice(0, TASK_GUARD_BODY_HEAD)}`),
  );
  return 0.6 * title + 0.4 * head;
}

// --------------------------------------------------------------- the guard

/** A `create_task` request (MCP tool input, REST body, CLI flags). */
export interface CreateTaskRequest extends CreateTaskLinks {
  title: string;
  body: string;
  codeAreas?: string[];
  tags?: string[];
  /** Fold this report into an existing task instead of creating one. */
  duplicateOf?: string;
  /** With duplicateOf: reopen the existing task if it is done. */
  reopen?: boolean;
  /** Create anyway despite a duplicate (unique id, `related_to` the conflicting concepts). Never lifts the link requirement. */
  force?: boolean;
  /** Initial workflow state (SPEC.md "Task workflows"); must be an `open` state. */
  state?: string;
  /** Typed external refs, as given (validated before anything is written). */
  refs?: TaskRefInput[];
  /** Typed values (frontmatter `fields:`), checked by the host's `checkFields` before anything else. */
  fields?: Record<string, unknown>;
}

/** What the guard reads of a stored concept. */
export interface TaskGuardRecord {
  id: string;
  title: string;
  type: string;
  body: string;
  tags: string[];
  codeAreas: string[];
  relations: Record<string, string[]>;
  taskStatus?: TaskStatus;
}

/**
 * What a `duplicateOf` merge writes, computed by {@link planDuplicateReport}
 * from the target's CURRENT stored revision (the host calls it inside its
 * commit, so concurrent merges never lose a report).
 */
export interface DuplicateMergeWrite {
  title: string;
  body: string;
  tags: string[];
  codeAreas: string[];
  relations: Record<string, string[]>;
  /** Reopen in the same commit (only ever true when the current status is done). */
  reopen: boolean;
}

/** The fields of a new task; the host commits them under the id it settles on. */
export type TaskCreateFields = Omit<UpsertInput, "id">;

/**
 * Storage seam: core's Vault and the cloud VaultDO each implement it. Reads
 * (`get`, `search`, `cosine`) feed the checks; the two `commit*` calls are
 * where the guarantees live — each re-reads and writes with no other writer
 * able to interleave, so a check made earlier can never turn into an overwrite.
 */
export interface TaskGuardHost<T> {
  get(id: string): TaskGuardRecord | null | Promise<TaskGuardRecord | null>;
  /**
   * The vault's hybrid search: ranked concept ids. With `type`, only that
   * type, filtered inside the search (before the `limit` window is cut), so
   * other concepts can't crowd a duplicate task out.
   */
  search(query: string, limit: number, type?: string): Promise<{ id: string }[]>;
  /** Whether the vault holds no concepts yet (its first concept may stand alone). Absent ⇒ never empty. */
  isEmpty?(): boolean | Promise<boolean>;
  /** Embedding cosine of `text` against each id's stored vector; null/absent when embeddings are unavailable. */
  cosine?(text: string, ids: string[]): Promise<Map<string, number> | null>;
  /**
   * Insert a new task, never overwriting. Without `unique`, the id is `base`
   * and the host returns `{existing}` (the concept that claims the id, or its
   * file) when it is taken at commit time. With `unique`, the host picks the
   * first free id of `base`, `base-2`, `base-3`, … in the same atomic step.
   */
  commitCreate(
    base: string,
    fields: TaskCreateFields,
    opts: { unique: boolean },
  ): Promise<{ task: T } | { existing: TaskGuardRecord } | { unlinked: true }>;
  /**
   * Re-read task `id`, apply `plan` to that current revision and write the
   * result atomically (retrying if the revision changed while it waited).
   * `null` when the id is gone or no longer a task.
   */
  commitMerge(
    id: string,
    plan: (current: TaskGuardRecord) => DuplicateMergeWrite,
  ): Promise<{ task: T; reopened: boolean } | null>;
  /**
   * Run one create's checks and commit with no other create of this vault
   * in between (a per-vault queue), so two near-duplicates sent at once can't
   * both pass the similarity check before either commits: the second one
   * searches after the first is stored and is refused `similar`. Omitted =
   * no serialisation (tests, single-caller hosts).
   */
  serialize?<R>(fn: () => Promise<R>): Promise<R>;
  /**
   * Validate the new task's typed `fields` and body against the `task` type's
   * schema (SPEC.md "Typed concept schemas"); a refusal stops the create
   * before any guard check. Absent = no schema support (fields stored as given).
   */
  checkFields?(fields: Record<string, unknown>, body: string): FieldsRefusal | null | Promise<FieldsRefusal | null>;
}

/**
 * A FIFO queue for {@link TaskGuardHost.serialize}: each call runs after the
 * previous one settles (a failure doesn't block the next). One per vault.
 */
export function createSerialQueue(): <R>(fn: () => Promise<R>) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve();
  return <R>(fn: () => Promise<R>): Promise<R> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** A conflicting concept, as reported to the caller. */
export interface TaskGuardCandidate {
  id: string;
  title: string;
  type: string;
  taskStatus?: TaskStatus;
  /** 0..1; the larger of the lexical and semantic scores. */
  score: number;
  /** Which measure crossed its threshold. */
  basis: "lexical" | "semantic";
}

export type CreateTaskConflict =
  | {
      conflict: "exists";
      error: string;
      existing: { id: string; title: string; type: string; taskStatus?: TaskStatus };
    }
  | {
      conflict: "similar";
      error: string;
      /** Similar tasks (any status), best first. */
      candidates: TaskGuardCandidate[];
      /** Similar features/stories, for context only (they never cause a refusal). */
      context: TaskGuardCandidate[];
    }
  | {
      conflict: "unlinked";
      error: string;
      /** Concepts the task could link to, best first, each with the relation it would use. */
      suggestions: LinkSuggestion[];
    };

export type CreateTaskOutcome<T> =
  | {
      ok: true;
      /** created: a new task; merged: folded into duplicateOf; forced: created despite a conflict. */
      resolution: "created" | "merged" | "forced";
      task: T;
      /** merged only: whether the existing task was reopened. */
      reopened?: boolean;
      /** forced only: the conflicting concepts the new task is `related_to`. */
      relatedTo?: string[];
      /** The task had no relation and its one clear suggestion was linked for it. */
      autoLinked?: { id: string; relation: LinkSuggestion["relation"] };
      /** allowOrphan (admin / migration) only: created linked to no existing concept (hosts log it). */
      unlinked?: true;
    }
  | { ok: false; conflict: CreateTaskConflict }
  | { ok: false; invalid: string; status: 400 | 404 }
  /** The `task` type's schema refused the fields or body (REST 422). */
  | { ok: false; fields: FieldsRefusal };

/**
 * The fields every surface (MCP, REST, CLI) puts next to a created/merged
 * task: how the call resolved, plus reopened / relatedTo / autoLinked /
 * unlinked when present (contracts `createTaskResolutionFields`).
 */
export function createTaskResultFields(outcome: Extract<CreateTaskOutcome<unknown>, { ok: true }>): {
  resolution: "created" | "merged" | "forced";
  reopened?: boolean;
  relatedTo?: string[];
  autoLinked?: { id: string; relation: LinkSuggestion["relation"] };
  unlinked?: true;
} {
  return {
    resolution: outcome.resolution,
    ...(outcome.reopened !== undefined ? { reopened: outcome.reopened } : {}),
    ...(outcome.relatedTo !== undefined ? { relatedTo: outcome.relatedTo } : {}),
    ...(outcome.autoLinked !== undefined ? { autoLinked: outcome.autoLinked } : {}),
    ...(outcome.unlinked ? { unlinked: true as const } : {}),
  };
}

/** How many search hits (per window: tasks, then all types) are rescored, and how many candidates are reported. */
const SEARCH_LIMIT = 20;
const MAX_CANDIDATES = 5;
const CONTEXT_TYPES = new Set(["feature", "story"]);

function union(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** The "Also reported" section appended to a task by `duplicateOf`. */
export function alsoReportedSection(title: string, body: string, day: string): string {
  const text = body.trim();
  return `## Also reported (${day})\n\n**${title.trim()}**${text ? `\n\n${text}` : ""}\n`;
}

/** Merge relation maps, de-duplicating each target list (a's order first). */
export function mergeRelations(
  a: Record<string, string[]>,
  b: Record<string, string[]> | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(a)) out[k] = [...new Set(v)];
  for (const [k, v] of Object.entries(b ?? {})) out[k] = union(out[k], v);
  return out;
}

/** The n-th id a forced create tries: `base`, then `base-2`, `base-3`, … */
export function taskIdCandidate(base: string, n: number): string {
  return n <= 1 ? base : `${base}-${n}`;
}

/**
 * The first id of `base`, `base-2`, `base-3`, … that `exists` rejects.
 * Synchronous, so a host can pick and insert in one step.
 */
export function firstFreeTaskId(base: string, exists: (id: string) => boolean): string {
  for (let n = 1; ; n++) {
    const id = taskIdCandidate(base, n);
    if (!exists(id)) return id;
  }
}

/**
 * Score search hits against the new task: tasks at/above a threshold are
 * `candidates`, features/stories at/above it are `context`. Ids in `exclude`
 * (the task's own link targets) are skipped.
 */
export async function findSimilarTasks<T>(
  req: { title: string; body: string },
  host: TaskGuardHost<T>,
  settings: TaskGuardSettings,
  exclude: ReadonlySet<string> = new Set(),
): Promise<{ candidates: TaskGuardCandidate[]; context: TaskGuardCandidate[] }> {
  const query = taskGuardQuery(req.title, req.body);
  // Tasks get their own window: in a large vault, notes of other types that
  // share the words would otherwise fill the top hits. The unfiltered window
  // still supplies the feature/story context.
  const hits = [
    ...(await host.search(query, SEARCH_LIMIT, "task")),
    ...(await host.search(query, SEARCH_LIMIT)),
  ];
  const records: TaskGuardRecord[] = [];
  const seen = new Set<string>();
  for (const { id } of hits) {
    if (seen.has(id) || exclude.has(id)) continue;
    seen.add(id);
    const rec = await host.get(id);
    if (rec && (rec.type === "task" || CONTEXT_TYPES.has(rec.type))) records.push(rec);
  }
  if (records.length === 0) return { candidates: [], context: [] };
  const cosines = host.cosine ? await host.cosine(query, records.map((r) => r.id)) : null;

  const candidates: TaskGuardCandidate[] = [];
  const context: TaskGuardCandidate[] = [];
  for (const rec of records) {
    const lexical = taskSimilarity(req, rec);
    const semantic = cosines?.get(rec.id);
    const lexHit = lexical >= settings.lexicalThreshold;
    const semHit = semantic !== undefined && semantic >= settings.semanticThreshold;
    if (!lexHit && !semHit) continue;
    const basis: TaskGuardCandidate["basis"] =
      semHit && (!lexHit || (semantic ?? 0) > lexical) ? "semantic" : "lexical";
    const entry: TaskGuardCandidate = {
      id: rec.id,
      title: rec.title,
      type: rec.type,
      ...(rec.type === "task" ? { taskStatus: rec.taskStatus ?? "open" } : {}),
      score: round(Math.max(lexical, semantic ?? 0)),
      basis,
    };
    (rec.type === "task" ? candidates : context).push(entry);
  }
  const order = (x: TaskGuardCandidate, y: TaskGuardCandidate) => y.score - x.score || x.id.localeCompare(y.id);
  return {
    candidates: candidates.sort(order).slice(0, MAX_CANDIDATES),
    context: context.sort(order).slice(0, MAX_CANDIDATES),
  };
}

/** How many search hits are considered as link targets for an unlinked task. */
const LINK_SEARCH_LIMIT = 50;

/**
 * Link suggestions for a new task with no relation: the vault's hybrid search
 * on the task's text, kept to domains, epics, features, stories and specs,
 * rescored by {@link rankLinkSuggestions} (lexical fit, plus embedding cosine
 * when the host has it).
 */
export async function suggestTaskLinks<T>(
  req: { title: string; body: string },
  host: TaskGuardHost<T>,
): Promise<LinkSuggestion[]> {
  const query = taskGuardQuery(req.title, req.body);
  const hits = await host.search(query, LINK_SEARCH_LIMIT);
  const pool: LinkCandidate[] = [];
  const seen = new Set<string>();
  for (const { id } of hits) {
    if (seen.has(id)) continue;
    seen.add(id);
    const rec = await host.get(id);
    if (rec && rec.type !== "task") pool.push({ id: rec.id, title: rec.title, type: rec.type, body: rec.body });
  }
  if (pool.length === 0) return [];
  const subject = { title: req.title, type: "task", body: req.body };
  const cosines = host.cosine ? await host.cosine(query, pool.map((c) => c.id)) : null;
  return rankLinkSuggestions(subject, pool, { cosines });
}

/**
 * Whether a new task links to a concept that EXISTS, through a relation or a
 * body wiki-link (a link to a pending id leaves it an orphan).
 */
async function linksExisting<T>(
  relations: Record<string, string[]>,
  body: string,
  host: TaskGuardHost<T>,
): Promise<boolean> {
  const targets = new Set([...Object.values(relations).flat(), ...extractWikiLinks(body)]);
  for (const id of targets) if (await host.get(id)) return true;
  return false;
}

const LINK_HINT =
  "Pass domain, epic, realizes or governedBy naming an existing concept (or wiki-link one in the body).";

/** The `unlinked` refusal with its suggestions (step 4, or the host's re-check at commit). */
function unlinkedConflict(suggestions: LinkSuggestion[]): CreateTaskConflict {
  const list = suggestions.map((s) => `${quoted(s.id)} (${s.type}, ${s.relation}, score ${s.score})`).join(", ");
  return {
    conflict: "unlinked",
    error:
      `a task must link to the graph, and this one links to no existing concept. ` +
      (suggestions.length > 0 ? `Suggested: ${list}. ` : "Nothing in the vault matched it. ") +
      LINK_HINT,
    suggestions,
  };
}

const RESOLVE_HINT =
  'Pass duplicateOf: "<id>" to add this report to an existing task, or force: true if it is distinct work.';

/** A title for a one-line message: JSON-quoted, so line breaks and quotes are escaped. */
function quoted(text: string): string {
  return JSON.stringify(text);
}

/** The `exists` refusal for the concept that claims the id. */
export function existsConflict(existing: TaskGuardRecord): CreateTaskConflict {
  const isTask = existing.type === "task";
  return {
    conflict: "exists",
    error:
      `a concept with id ${quoted(existing.id)} already exists (${quoted(existing.title)}, ${existing.type}` +
      `${isTask ? ` ${existing.taskStatus ?? "open"}` : ""}); create_task never overwrites. ` +
      (isTask
        ? `Pass duplicateOf: ${quoted(existing.id)} to add this report to it, or force: true to create a separate task under a new id.`
        : "Pick a different title, or pass force: true to create the task under a new id."),
    existing: {
      id: existing.id,
      title: existing.title,
      type: existing.type,
      ...(isTask ? { taskStatus: existing.taskStatus ?? "open" } : {}),
    },
  };
}

/**
 * What folding a report into `current` writes: the body with a dated "Also
 * reported" section appended, unions of tags / codeAreas / each relation, the
 * title kept, and `reopen` only when asked for AND the task is done right now.
 */
export function planDuplicateReport(
  current: TaskGuardRecord,
  report: {
    title: string;
    body: string;
    tags?: string[];
    codeAreas?: string[];
    relations?: Record<string, string[]>;
    reopen?: boolean;
  },
  day: string,
): DuplicateMergeWrite {
  const base = current.body.replace(/\s+$/, "");
  return {
    title: current.title,
    body: `${base}${base ? "\n\n" : ""}${alsoReportedSection(report.title, report.body, day)}`,
    tags: union(current.tags, report.tags),
    codeAreas: union(current.codeAreas, report.codeAreas),
    relations: mergeRelations(current.relations, report.relations),
    reopen: report.reopen === true && current.taskStatus === "done",
  };
}

/**
 * Run `create_task` through the guard. `reopen` without `duplicateOf`, and
 * `duplicateOf` with `force`, are invalid (400). Order:
 * 1. `duplicateOf` → merge into that task (no other check runs).
 * 2. The derived id exists → refuse `exists` (unless `force`).
 * 3. Similar tasks (settings.similarity) → refuse `similar` (unless `force`).
 * 4. No link to an existing concept → auto-link one clear suggestion, else
 *    refuse `unlinked` with suggestions (`force` doesn't lift this; only the
 *    host's `allowOrphan`, admin / migration, creates it unlinked, flagged).
 * 5. Commit insert-only; with `force` under a unique id and `related_to` the
 *    conflicts. Losing a race at commit is the same `exists` refusal.
 * Steps 2–5 run inside `host.serialize` when the host provides it, so
 * simultaneous near-duplicates (different slugs) are checked one at a time.
 */
export async function runCreateTask<T>(
  req: CreateTaskRequest,
  host: TaskGuardHost<T>,
  opts: { settings?: TaskGuardSettings; now?: string; allowOrphan?: boolean; workflow?: TaskWorkflow } = {},
): Promise<CreateTaskOutcome<T>> {
  const settings = opts.settings ?? DEFAULT_TASK_GUARD_SETTINGS;
  const title = req.title?.trim() ?? "";
  if (!title) return { ok: false, invalid: "create_task requires a non-empty title", status: 400 };
  // Typed task fields (SPEC.md "Task workflows"): checked before anything is
  // searched or written. A new task starts in an open state.
  const workflow = opts.workflow ?? DEFAULT_TASK_WORKFLOW;
  const fieldErrors = validateTaskFields({ state: req.state, refs: req.refs }, workflow);
  if (fieldErrors.length === 0 && req.state !== undefined && workflowState(workflow, req.state)?.bucket !== "open") {
    fieldErrors.push({ path: "state", keyword: "enum", message: `a new task starts in an open state, not "${req.state}"` });
  }
  if (fieldErrors.length > 0) {
    return {
      ok: false,
      invalid: `invalid task fields: ${fieldErrors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
      status: 400,
    };
  }
  // Flags that can't mean anything together are refused rather than ignored:
  // `reopen` alone would silently do nothing, and `force` with `duplicateOf`
  // would silently merge when the caller may have meant a separate task.
  if (req.reopen === true && req.duplicateOf === undefined) {
    return { ok: false, invalid: "reopen only applies with duplicateOf (the task to reopen)", status: 400 };
  }
  if (req.force === true && req.duplicateOf !== undefined) {
    return {
      ok: false,
      invalid: "duplicateOf and force conflict: pass duplicateOf to merge into that task, or force to create a separate one",
      status: 400,
    };
  }
  const body = req.body ?? "";
  const links = createTaskRelations(req) ?? {};
  if (req.fields !== undefined && req.duplicateOf !== undefined) {
    return {
      ok: false,
      invalid: "fields don't apply with duplicateOf: the report is merged into the existing task, whose fields are kept",
      status: 400,
    };
  }
  const fields = req.fields ?? {};
  if (req.duplicateOf === undefined && host.checkFields) {
    const refusal = await host.checkFields(fields, body);
    if (refusal) return { ok: false, fields: refusal };
  }

  // 1. duplicateOf: fold the report into the existing task (the destination
  // id is given, so the title needs no slug).
  if (req.duplicateOf !== undefined) {
    const target = await host.get(req.duplicateOf);
    if (!target) return { ok: false, invalid: `no task with id ${quoted(req.duplicateOf)}`, status: 404 };
    if (target.type !== "task") {
      return { ok: false, invalid: `concept ${quoted(target.id)} is not a task; duplicateOf must name a task`, status: 400 };
    }
    const day = (opts.now ?? new Date().toISOString()).slice(0, 10);
    const report = { title, body, tags: req.tags, codeAreas: req.codeAreas, relations: links, reopen: req.reopen };
    const merged = await host.commitMerge(target.id, (current) => planDuplicateReport(current, report, day));
    if (!merged) return { ok: false, invalid: `no task with id ${quoted(target.id)}`, status: 404 };
    return { ok: true, resolution: "merged", task: merged.task, reopened: merged.reopened };
  }

  const baseId = slugify(title);
  if (!baseId) return { ok: false, invalid: `could not derive an id from title: ${quoted(req.title)}`, status: 400 };

  // 2–5 run with no other create of this vault in between (host.serialize).
  const create = () => checkAndCreate(req, host, settings, title, body, links, baseId, opts.allowOrphan === true);
  return host.serialize ? host.serialize(create) : create();
}

/** Steps 2–5 of {@link runCreateTask}: the exists, similarity and link checks and the insert-only commit. */
async function checkAndCreate<T>(
  req: CreateTaskRequest,
  host: TaskGuardHost<T>,
  settings: TaskGuardSettings,
  title: string,
  body: string,
  links: Record<string, string[]>,
  baseId: string,
  allowOrphan: boolean,
): Promise<CreateTaskOutcome<T>> {
  // 2. Never overwrite.
  const existing = await host.get(baseId);
  if (existing && !req.force) return { ok: false, conflict: existsConflict(existing) };

  // 3. Similar tasks.
  let similar: TaskGuardCandidate[] = [];
  if (settings.similarity) {
    const exclude = new Set(Object.values(links).flat());
    const found = await findSimilarTasks({ title, body }, host, settings, exclude);
    similar = found.candidates;
    if (similar.length > 0 && !req.force) {
      const list = similar.map((c) => `${quoted(c.id)} (${c.taskStatus ?? "open"}, score ${c.score})`).join(", ");
      return {
        ok: false,
        conflict: {
          conflict: "similar",
          error: `similar task${similar.length === 1 ? "" : "s"} already in the vault: ${list}. ${RESOLVE_HINT}`,
          candidates: similar,
          context: found.context,
        },
      };
    }
  }

  // 4. A task must link to the graph (SPEC.md "Orphan guard"): no link to an
  // existing concept ⇒ auto-link one clear match, or refuse with suggestions.
  // `force` resolves duplicates only; `allowOrphan` (admin / migration, never
  // on the wire) is the one escape, and hosts log it.
  const relatedTo = union(existing ? [existing.id] : [], similar.map((c) => c.id));
  let relations = relatedTo.length > 0 ? mergeRelations(links, { related_to: relatedTo }) : links;
  let autoLinked: { id: string; relation: LinkSuggestion["relation"] } | undefined;
  let unlinked = false;
  const emptyVault = host.isEmpty ? await host.isEmpty() : false;
  if (!emptyVault && !(await linksExisting(relations, body, host))) {
    const suggestions = await suggestTaskLinks({ title, body }, host);
    const pick = pickAutoLink(suggestions, settings);
    if (pick) {
      autoLinked = { id: pick.id, relation: pick.relation };
      // Added to the caller's links (pending targets are kept), never replacing them.
      relations = mergeRelations(relations, { [pick.relation]: [pick.id] });
    } else if (allowOrphan) {
      unlinked = true;
    } else {
      return { ok: false, conflict: unlinkedConflict(suggestions) };
    }
  }

  // 5. Commit, insert-only.
  const committed = await host.commitCreate(
    baseId,
    {
      title,
      body,
      type: "task",
      taskStatus: "open",
      tags: req.tags,
      codeAreas: req.codeAreas,
      relations: Object.keys(relations).length > 0 ? relations : undefined,
      ...(req.state !== undefined ? { state: req.state } : {}),
      ...(req.refs !== undefined && req.refs.length > 0 ? { refs: req.refs } : {}),
      ...(req.fields && Object.keys(req.fields).length > 0 ? { fields: req.fields } : {}),
    },
    { unique: req.force === true },
  );
  if ("existing" in committed) return { ok: false, conflict: existsConflict(committed.existing) };
  // The host re-checked the orphan invariant at commit and a link target is
  // gone since step 4 (a concurrent delete): the same refusal, re-suggested.
  if ("unlinked" in committed) {
    return { ok: false, conflict: unlinkedConflict(await suggestTaskLinks({ title, body }, host)) };
  }
  const extra = { ...(autoLinked ? { autoLinked } : {}), ...(unlinked ? { unlinked: true as const } : {}) };
  return relatedTo.length > 0
    ? { ok: true, resolution: "forced", task: committed.task, relatedTo, ...extra }
    : { ok: true, resolution: "created", task: committed.task, ...extra };
}
