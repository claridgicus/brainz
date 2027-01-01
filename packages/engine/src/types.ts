// ---- types (exact contract per SPEC.md) ----

/**
 * The DEFAULT set of concept types (the ontology onboarding teaches). This
 * is the only list of them: the TS union and every schema, CLI choice and UI
 * filter derive from it. But a concept's `type` is validated at the
 * boundary against the vault's per-vault type registry (Wave TR), so a vault
 * may carry CUSTOM types too — see `AnyConceptType`. An unknown/removed type
 * falls back to `concept`.
 */
export const CONCEPT_TYPES = [
  "concept",
  "domain",
  "feature",
  "story",
  "spec",
  "workflow",
  "task",
  "decision",
  "constraint",
  "pattern",
  "glossary",
  "iteration",
  "milestone",
  "epic",
] as const;

/** One of the built-in {@link CONCEPT_TYPES}. */
export type ConceptType = (typeof CONCEPT_TYPES)[number];

/**
 * A concept type as it may appear at runtime: any of the built-in
 * {@link ConceptType}s OR a custom registry key. Kept as a distinct alias
 * (rather than widening ConceptType to `string`) so the built-in union still
 * autocompletes and documents the default ontology.
 */
export type AnyConceptType = ConceptType | (string & {});

export const CONCEPT_STATUSES = ["active", "draft", "deprecated"] as const;

export type ConceptStatus = (typeof CONCEPT_STATUSES)[number];

/** The task lifecycle buckets, in order. */
export const TASK_STATUSES = ["open", "taken", "done"] as const;

/**
 * Lifecycle of a `task`-type concept (distinct from ConceptStatus). A task
 * concept with no taskStatus is treated as "open". Threaded through frontmatter
 * as `task_status` / `taken_by` / `taken_at` / `done_at`.
 */
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * Where and how a task is being worked (SPEC.md "Orchestration protocol"):
 * written by an orchestrator runner with set_lane / clear_lane, stored as the
 * task's frontmatter `lane` map. Every field is a free-form string so any
 * runner (herdr's m* tools, the brainz-orchestrate plugin) can fill it.
 */
export interface TaskLane {
  /** Git branch the work is on. */
  branch?: string;
  /** Worktree path on the runner's machine. */
  worktree?: string;
  /** Which runner drives the lane (e.g. "herdr", "brainz-orchestrate"). */
  runner?: string;
  /** Host the worker runs on. */
  machine?: string;
  /** Terminal / pane / window handle (tmux pane, herdr pane id). */
  terminal?: string;
  /** Latest commit on the branch. */
  head?: string;
  /** Latest review: verdict (e.g. "approve", "changes") at a commit. */
  review?: { verdict?: string; sha?: string };
  /** Latest gate run: status (e.g. "pending", "pass", "fail") at a commit. */
  gate?: { status?: string; sha?: string };
  /** ISO time of the last set_lane (the lease heartbeat). */
  updatedAt?: string;
}

/** What a task ref points at (SPEC.md "Task workflows"). */
export type TaskRefKind = "workitem" | "pr" | "preview" | "url";

/**
 * A typed link from a task to something outside the vault: a work item in
 * another tracker, a pull request, a preview deployment, any URL. Frontmatter
 * `refs`.
 */
export interface TaskRef {
  kind: TaskRefKind;
  /** The external system's id for it (ticket key, PR number…), when it has one. */
  id?: string;
  url: string;
}

/**
 * A task ref as a write takes it, before validation: shaped like
 * {@link TaskRef} but with any `kind` and extra keys, so a bad ref reaches
 * `validateTaskFields` and is refused with fieldErrors (contracts
 * `taskRefInputSchema`). Hosts store it through `normalizeRefs`.
 */
export interface TaskRefInput {
  kind: string;
  id?: string;
  url: string;
  [key: string]: unknown;
}

export interface ConceptMeta {
  id: string;
  title: string;
  type: ConceptType;
  status: ConceptStatus;
  product?: string;
  tags: string[];
  /** Rough paths/globs where this knowledge lives in the codebase (frontmatter `code_areas`). */
  codeAreas?: string[];
  /** Task lifecycle (only meaningful for `task`-type concepts). Absent ⇒ "open". */
  taskStatus?: TaskStatus;
  /** Free-form label of the agent/orchestrator that claimed the task. */
  takenBy?: string;
  /** ISO timestamp when the task was claimed. */
  takenAt?: string;
  /** ISO timestamp when the task was completed. */
  doneAt?: string;
  /** Start day (`YYYY-MM-DD`, frontmatter `start_date`) — iterations/milestones. */
  startDate?: string;
  /** End / target day (`YYYY-MM-DD`, frontmatter `end_date`) — iterations/milestones. */
  endDate?: string;
  /** Story points (frontmatter `estimate`), a finite number >= 0 — tasks. */
  estimate?: number;
  /** Orchestration lane state (frontmatter `lane`, tasks; SPEC.md "Orchestration protocol"). */
  lane?: TaskLane;
  /**
   * The task's workflow state (frontmatter `state`; SPEC.md "Task workflows"):
   * one of the vault's states, whose bucket is `taskStatus`. Hosts read it as
   * the effective state (engine effectiveTaskState), so every task has one.
   */
  state?: string;
  /** Typed external refs (frontmatter `refs`), tasks. */
  refs?: TaskRef[];
  filePath: string; // absolute path
  createdAt?: string; // ISO dates from frontmatter if present
  updatedAt?: string;
  /**
   * ISO time of the last access (SPEC.md "Last accessed"). Side metadata from
   * the host's `concept_access` table — never read from or written to the note.
   */
  lastAccessedAt?: string;
  /** Who made that access: an agent label (takenBy / accessedBy) or a user. */
  lastAccessedBy?: string;
}

export interface Concept extends ConceptMeta {
  body: string; // markdown body sans frontmatter
  /**
   * Typed values (frontmatter `fields:` map; SPEC.md "Typed concept schemas"),
   * validated on write against the type's schema when it has one. Absent when
   * the concept carries none.
   */
  fields?: Record<string, unknown>;
}

export interface Edge {
  from: string;
  to: string;
  relation: string;
}

export interface SearchOptions {
  query: string;
  mode?: "hybrid" | "keyword" | "semantic"; // default "hybrid"
  product?: string;
  tags?: string[];
  type?: AnyConceptType;
  limit?: number; // default 10
  /** Only concepts not accessed since this point (parseNotAccessedSince: ISO day/date-time or "30d"). */
  notAccessedSince?: string;
  /** Leave done tasks out (read surfaces set it unless the caller asks for them; SPEC.md "Done tasks are hidden"). */
  hideDone?: boolean;
}

export interface SearchHit {
  concept: ConceptMeta;
  score: number;
  snippet: string;
}

export interface RelatedOptions {
  depth?: number; // default 1, max 3
  limit?: number;
  relations?: string[];
}

export interface RelatedNode {
  concept: ConceptMeta;
  distance: number;
  via: Edge[];
}

export interface ContextOptions {
  query?: string; // seed via search…
  ids?: string[]; // …or explicit seeds (at least one of query/ids)
  product?: string;
  depth?: number; // default 1
  tokenBudget?: number; // default 4000; approx tokens = chars/4
  /** Leave done tasks out of the search seeds and the expansion (explicit `ids` are kept). */
  hideDone?: boolean;
}

export interface ContextBundle {
  markdown: string; // assembled, ready to inject into an agent prompt
  included: ConceptMeta[];
  truncated: boolean;
  approxTokens: number;
}

export interface UpsertInput {
  id?: string;
  title: string;
  body: string;
  type?: AnyConceptType;
  status?: ConceptStatus;
  product?: string;
  tags?: string[];
  /** Rough paths/globs where this knowledge lives in the codebase (written as frontmatter `code_areas`). */
  codeAreas?: string[];
  /** Task lifecycle for `task`-type concepts (frontmatter `task_status`). */
  taskStatus?: TaskStatus;
  /** Free-form label of the claimer (frontmatter `taken_by`); null clears it. */
  takenBy?: string | null;
  /** ISO claim timestamp (frontmatter `taken_at`); null clears it. */
  takenAt?: string | null;
  /** ISO completion timestamp (frontmatter `done_at`); null clears it. */
  doneAt?: string | null;
  /** Start day `YYYY-MM-DD` (frontmatter `start_date`); null clears it. */
  startDate?: string | null;
  /** End / target day `YYYY-MM-DD` (frontmatter `end_date`); null clears it. */
  endDate?: string | null;
  /** Story points (frontmatter `estimate`); null clears it. */
  estimate?: number | null;
  /** Orchestration lane state (frontmatter `lane`); null clears it, absent keeps it. */
  lane?: TaskLane | null;
  /**
   * Workflow state (frontmatter `state`), validated against the vault's
   * workflow; sets `taskStatus` to its bucket. null clears it, absent keeps it
   * while it still fits the task's bucket.
   */
  state?: string | null;
  /** External refs (frontmatter `refs`); null clears them, absent keeps them. */
  refs?: TaskRefInput[] | null;
  relations?: Record<string, string[]>;
  /**
   * Typed values (frontmatter `fields:`): an object replaces the stored map,
   * null clears it, absent keeps it. Validated against the type's schema.
   */
  fields?: Record<string, unknown> | null;
}

export interface VaultStats {
  concepts: number;
  edges: number;
  products: string[];
  tags: string[];
  byType: Record<string, number>;
  /** Whether the vault has been onboarded (product knowledge indexed via the onboard flow). */
  onboarded: boolean;
  /** Count of open (untaken) `task`-type concepts. */
  openTasks: number;
  /** Concepts with no edge to or from another existing concept (SPEC.md "Orphan guard"). */
  orphans: number;
  /** Their ids, sorted (at most ORPHAN_LIST_LIMIT). */
  orphanIds: string[];
}
