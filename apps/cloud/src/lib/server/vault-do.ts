/**
 * VaultDO — one Durable Object per vault; ALL vault content lives in this
 * DO's SQLite storage (`ctx.storage.sql`). Isolation comes from the DO
 * boundary: the Worker only routes into a vault's DO after auth resolves the
 * vault id (D1 control plane), so no WHERE-clause can leak another vault.
 *
 * Ranking/traversal/parsing come from @brainz/engine (extractWikiLinks,
 * bfsRelated, assembleContext, rrfFuse, cosineSim, pack/unpackVector,
 * slugify); this class is storage + orchestration only.
 *
 * Keyword search: FTS5 is attempted at schema creation — if DO SQLite
 * supports it we use bm25 + snippet(); otherwise we fall back to token/LIKE
 * scoring (do-helpers.ts). The active mode is recorded in meta and exposed
 * via stats().keywordIndex.
 *
 * Embeddings: Workers AI @cf/baai/bge-base-en-v1.5 (768-dim), recomputed on
 * content-hash change. Failures NEVER fail the write — the vault degrades to
 * keyword-only search (embeddings: "unavailable"), mirroring @brainz/core.
 *
 * Interface: fetch router (POST /<method>, JSON body) — chosen over RPC
 * because plain-fetch DO stubs work across wrangler dev sessions where DO
 * RPC does not, and the typed surface lives in vault-client.ts anyway.
 */
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import {
  ACCESS_TABLE_SQL,
  ACCESS_UPSERT_SQL,
  AccessThrottle,
  accessIds,
  accessUpsertParams,
  isNotAccessedSince,
  normalizeAccessor,
  parseNotAccessedSince,
  advanceSweep,
  assembleContext,
  mergeDreamConcept,
  bfsRelated,
  BurndownInputError,
  computeBurndown,
  diffTaskEvents,
  diffFeedEvents,
  feedSnapshot,
  applyLanePatch,
  isClaimStale,
  TASK_CLAIM_TTL_MS,
  decodeFeedCursor,
  encodeFeedCursor,
  feedLimit,
  laneStateTags,
  normalizeLane,
  scopeAncestors,
  normalizeRefs,
  checkTransition,
  effectiveTaskState,
  isDefaultWorkflow,
  parseWorkflow,
  resolveTaskWrite,
  staleClaimFields,
  storedStateAfterWrite,
  transitionLifecycle,
  workflowOrDefault,
  TaskFieldsError,
  TransitionError,
  WorkflowConfigError,
  selectFeedPage,
  taskFeedFilter,
  DECISION_TYPES,
  DECISION_ACK_TABLE_SQL,
  DECISION_FLOW_CONTEXT_TASKS,
  DECISION_OUTCOME_RE,
  DecisionGraph,
  SCOPE_SUGGESTION_TYPES,
  capDecisions,
  decisionScopeLinks,
  DecisionRequestError,
  requestFields,
  checkAskTargets,
  decisionAnsweredEvents,
  PENDING_DECISION_TYPE,
  decisionFlowType,
  decisionRequestOf,
  guardRequestFields,
  isSameAsk,
  planDecisionAnswer,
  planDecisionAsk,
  requireDecisionRequest,
  DECISION_LIST_MAX_LIMIT,
  normalizeDecisionFilter,
  withoutRequest,
  type AnswerDecisionInput,
  type AskDecisionInput,
  type DecisionRequest,
  type DecisionRequestView,
  type ListDecisionsInput,
  type ListDecisionsResult,
  decisionsMark,
  fanOutDecisionEvents,
  feedEditedFields,
  fitDecisionsSections,
  isDecisionType,
  latestDeliveries,
  liveTasksInScope,
  markNewDecisions,
  outcomeDecisionWarning,
  taskScopeSuggestions,
  unlinkedDecisionWarning,
  withDecisionsSection,
  type DecisionFlowConcept,
  type InheritedDecision,
  type ScopeLinkState,
  type ScopeSuggestion,
  TASK_FEED_MAX_SCAN,
  type FeedEntry,
  type FeedSnapshot,
  type LaneState,
  type TaskFeedEvent,
  type TaskFeedOptions,
  type TaskFeedResult,
  type TaskLane,
  type TaskLanePatch,
  type TaskWorkflow,
  type TaskRef,
  type TransitionContext,
  MEMBERSHIP_RELATIONS,
  missingTaskHistory,
  nearestContainer,
  normalizeDay,
  normalizeEstimate,
  taskSnapshot,
  TASK_EVENT_KINDS,
  UnknownScopeError,
  type BurndownOptions,
  type BurndownResult,
  type TaskEvent,
  type TaskSnapshot,
  cosineSim,
  decideEntry,
  diaryEntry,
  dreamId,
  dreamOptionsFromSettings,
  extractWikiLinks,
  isEmptySweep,
  hasAttachProposals,
  markSkippedDeletes,
  DREAM_DEFAULTS,
  nextDreamDue,
  firstFreeTaskId,
  normalizeDreamSettings,
  normalizeTaskGuardSettings,
  patchTaskGuardSettings,
  runCreateTask,
  createSerialQueue,
  patchDreamSettings,
  remStepIds,
  remStepRequests,
  packVector,
  planDeep,
  renderDiaryEntry,
  rrfFuse,
  selectProposals,
  slugify,
  startSweep,
  TASK_COMPLETE_REMINDER,
  unpackVector,
  ORPHAN_LIST_LIMIT,
  findOrphansFromEdges,
  isDoneTask,
  isOrphanExempt,
  ORPHAN_EXEMPT_IDS,
  checkOrphanWrite,
  linkTargetsOf,
  orphanConflict,
  orphanConflictMessage,
  pickAutoLink,
  orphanAttachReport,
  orphanWarning,
  planOrphanAttach,
  rankLinkSuggestions,
  TypeSchemaError,
  assertConceptWrite,
  conceptWriteRefusal,
  findSchemaViolations,
  normalizeTypeSchema,
  resolveFieldsInput,
  workflowEnums,
  type FieldValidationContext,
  type TypeSchema,
} from "@brainz/engine";
import type {
  AnyConceptType,
  CreateTaskOutcome,
  CreateTaskRequest,
  LinkSuggestion,
  OrphanAttachReport,
  OrphanGuardResult,
  OrphanGuardView,
  OrphanGuardWrite,
  TaskGuardRecord,
  TaskGuardSettings,
  Concept,
  ConceptMeta,
  ConceptStatus,
  ConceptType,
  DreamConcept,
  DreamDiaryEntry,
  DreamLlm,
  DreamLlmRequest,
  DreamOptions,
  DreamPhase,
  DreamPlan,
  DreamSettings,
  DreamSettingsPatch,
  DreamSnapshot,
  DreamSweepState,
  DreamTrigger,
  Edge,
  TaskStatus,
  UpsertInput,
} from "@brainz/engine";
import type { ConceptTypeEntry, TypeSchemaViolations } from "@brainz/contracts";
import { BUILTIN_CONCEPT_TYPES, slugifyTypeKey } from "@brainz/contracts";
import {
  buildGraphPayload,
  compactMeta,
  graphPayloadFor,
  isEmbedRateLimited,
  keywordScore,
  makeSnippet,
  matchSnippet,
  LIVE_ACTOR_HEADER,
  syntheticFilePath,
  tokenize,
  VAULT_ID_HEADER,
} from "./do-helpers";
import { publishPending } from "./decision-inbox";
import { sendDecisionPush, type InboxDb, type PushEnv } from "./push";
import {
  IS_PENDING_REQUEST,
  MAY_BE_SAME_QUESTION,
  REQUESTS,
  REQUEST_ORDER,
  squashedQuestion,
} from "./decision-request-sql";
import {
  chooseDreamProvider,
  type D1Like,
  type DreamMeter,
  type DreamProviderChoice,
  type DreamSpendEnv,
  type DreamSpendSummary,
  type KillSwitch,
} from "./dream-budget";

const SCHEMA_VERSION = 17;
const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

/**
 * Per-vault embedding rate cap (constraint-embedding-rate-cap): a rolling-hour
 * ceiling on Workers-AI embedding calls, counting BOTH reindex/upsert embeds
 * and semantic-search query embeds. Over the cap the vault skips the embed and
 * degrades to keyword-only search (embeddings: "rate-limited"), recovering
 * automatically once the window clears. Writes and queries never fail.
 */
const EMBED_RATE_LIMIT_PER_HOUR = 1000;
const EMBED_RATE_WINDOW_MS = 60 * 60 * 1000;

/** Embedding availability recorded in DO meta (mirrors contracts EMBEDDING_STATUSES). */
type EmbeddingsMeta = "ready" | "unavailable" | "rate-limited";

/**
 * Claim TTL (spec-take-task-atomic / task-lifecycle): a task left `taken` for
 * longer than this — its holder presumably crashed — is treated as reclaimable
 * so take_task can hand it out again and the pile can be fully drained. Fresh
 * claims are unaffected. Surfaced as a computed `staleClaim` flag on listTasks.
 * Measured from the claim's heartbeat (engine claimHeartbeat): the later of
 * takenAt and lane.updatedAt, so a runner that calls set_lane keeps its lease
 * (SPEC.md "Orchestration protocol", "Lease").
 */
const CLAIM_TTL_MS = TASK_CLAIM_TTL_MS;

/** Dream Diary retention: newest N entries (older rows pruned with their preimages). */
const DREAM_RETENTION = 50;
/** Delay before the alarm continues an in-flight (chunked) sweep. */
const DREAM_CONTINUE_MS = 1000;
/**
 * How long one dream step may hold the vault's sweep lease without a sign of
 * life. A cancelled request never runs its `finally`, so a lease must lapse;
 * 15 minutes is the longest an alarm may run, and longer than a healthy LLM call takes.
 */
const DREAM_LEASE_MS = 15 * 60_000;
/** When an alarm that found the lease held looks again (the holder normally re-arms sooner). */
const DREAM_BUSY_MS = 60_000;

/**
 * Skip reasons that pass: a new UTC day's budget, the operator clearing the
 * kill switch. No account to bill, no budget at all ("budget: no …") or a call
 * that costs more than a whole day's cap ("budget: one call …") don't pass.
 */
const DREAM_PAUSE = /^(budget: (?!no |one call)|disabled: )/;
/** The meter's refusal of a call that costs more than a whole day's cap. */
const DREAM_NEVER_FITS = /^budget: one call /;
/** Skip reasons that leave REM owed: all of the spend controls', but not a call that can never fit. */
const DREAM_OWED = /^(budget: (?!one call)|disabled: )/;

/** The start of the UTC day after `ms`: the daily dream budget is fresh, and a paused sweep looks again. */
function nextUtcDay(ms: number): string {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

/** A stored sweep; `resumeAt` is set while it waits for budget or the kill switch. */
type DreamCheckpoint = DreamSweepState & { resumeAt?: string };

/** The right to advance this vault's sweep, held by one run or alarm at a time. */
interface DreamLease {
  /** Set when dreaming is turned off or a lapsed lease is taken over: the holder stops and writes nothing. */
  abandoned: boolean;
  expiresAt: number;
  /** The sweep the holder is advancing, for a run that finds the lease held. */
  sweep?: { id: string; phase: DreamPhase };
}

/** Minimal Workers AI surface (avoids model-name generics from workers-types). */
interface AiBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

interface VaultDOEnv extends DreamSpendEnv, PushEnv {
  AI?: AiBinding;
  /** D1 control plane: dream spend ledger, BYOK keys, kill switch, decision inbox index, push devices. */
  DB?: D1Like;
}

/**
 * Preimage of one concept a dream wrote: the prior row (null ⇒ created) + the
 * after-state fingerprint. The row is stored WITHOUT its lane (`lane_json`
 * null): a lane is never the dream's, and its machine, worktree and terminal
 * must not outlive the lane in the diary (SPEC-CLOUD.md "Lane details in
 * history"). Revert takes the lane from the row as it is then.
 */
interface DreamPreimage {
  id: string;
  before: ConceptRow | null;
  /** updated_at + hash the dream left behind; both null ⇒ the dream removed the concept. */
  afterUpdatedAt: string | null;
  afterHash: string | null;
}

interface DreamRow {
  [column: string]: string | number | null;
  id: string;
  started_at: string;
  diary_json: string;
  preimage_json: string;
  reverted_at: string | null;
  /** Propose mode: the held sweep state (staged material + accepted proposals) until decided. */
  pending_json: string | null;
}

export interface DreamStatusResult {
  enabled: boolean;
  cadenceHours: number;
  settings: DreamSettings;
  lastDreamAt: string | null;
  nextDreamAt: string | null;
  inFlight: { id: string; phase: DreamPhase; startedAt: string } | null;
  llm: string | null;
  lastEntry?: DreamDiaryEntry;
  /** `workers-ai` | `byok:<provider>` | null — what the next REM step would use. */
  provider?: string | null;
  killSwitch?: KillSwitch;
  /** The vault owner's operator-paid dream spend today. */
  spend?: DreamSpendSummary;
}

export interface DreamRunResult {
  status: "done" | "idle" | "in-progress";
  id: string | null;
  phase?: DreamPhase;
  entry?: DreamDiaryEntry;
}

export interface DreamApplyResult {
  id: string;
  status: "applied" | "nothing-applied" | "rejected" | "dismissed";
  applied: number;
  rejected: number;
  entry: DreamDiaryEntry;
}

export interface DreamRevertResult {
  id: string;
  reverted: boolean;
  restored: number;
  conflicts: string[];
}

interface ConceptRow {
  [column: string]: string | number | null;
  id: string;
  title: string;
  type: string;
  status: string;
  product: string | null;
  tags_json: string;
  code_areas_json: string;
  task_status: string | null;
  taken_by: string | null;
  taken_at: string | null;
  done_at: string | null;
  start_date: string | null;
  end_date: string | null;
  estimate: number | null;
  lane_json: string | null;
  /** The task's stored workflow state (SPEC.md "Task workflows"); read through effectiveTaskState. */
  workflow_state: string | null;
  /** The task's external refs, JSON. */
  refs_json: string | null;
  /**
   * Typed values (SPEC.md "Typed concept schemas") as JSON; null when none.
   * A dream preimage recorded before v17 lacks the key at runtime: restoring
   * it keeps the stored values (see #putRowNow).
   */
  fields_json: string | null;
  relations_json: string;
  body: string;
  hash: string;
  created_at: string | null;
  updated_at: string | null;
}

/** The concept columns #rowToMeta reads: what listTasks selects (no body, relations or hash). */
const TASK_META_COLUMNS =
  "id, title, type, status, product, tags_json, code_areas_json, task_status, taken_by, taken_at, " +
  "done_at, start_date, end_date, estimate, lane_json, workflow_state, refs_json, created_at, updated_at";

/** A concept_type registry row. */
interface TypeRow {
  [column: string]: string | number | null;
  key: string;
  label: string;
  color: string;
  weight: number;
  sort_order: number;
  hidden: number;
  builtin: number;
  schema_json: string | null;
  schema_version: number | null;
}

/** A stored `fields_json` as a map; null, mangled or non-object JSON reads as `{}`. */
function parseFieldsJson(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

class NotFoundError extends Error {}
/** A write refused because of the vault's current state (409). */
class ConflictError extends Error {}

/** A concept's history state before/after a write (see #taskState). */
interface TaskState {
  meta: ConceptMeta;
  edges: Edge[];
  /** Burndown snapshot; null for non-tasks. */
  snap: TaskSnapshot | null;
  /** Feed snapshot; null unless a task or decision/constraint. */
  feed: FeedSnapshot | null;
  /** Decision ↔ scope links touching the concept (decision flow fan-out). */
  scope: ScopeLinkState;
  /** The decision request it carries, if any (SPEC.md "Decision requests"). */
  request: DecisionRequest | null;
}

/** The decision fields of a task read (contracts decisionFlowFields). */
export interface TaskDecisionFields {
  decisions: InheritedDecision[];
  decisionsTotal: number;
  decisionsSince: string[];
  decisionsAckedAt?: string;
}

/** The write-path nudge (contracts decisionNudgeFields). */
export interface DecisionNudge {
  warning?: string;
  suggestedScopes?: ScopeSuggestion[];
  /** upsert_concept on an orphan that isn't a decision: links to add. */
  suggestedLinks?: LinkSuggestion[];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A concept row with no lane, as a dream preimage stores it. */
function withoutLane(row: ConceptRow): ConceptRow {
  return row.lane_json == null ? row : { ...row, lane_json: null };
}

/** A stored concept that is a decision request still waiting for its answer. */
function isPendingRequest(type: string | undefined, fieldsJson: string | null | undefined): boolean {
  const request = type === undefined ? null : decisionRequestOf(type, fieldsJson);
  return !!request && !request.answer;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** workerd globals (the app's tsconfig doesn't load workers-types' globals). */
declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket };
declare const WebSocketRequestResponsePair: new (request: string, response: string) => import("@cloudflare/workers-types").WebSocketRequestResponsePair;

/** When the alarm finishes an inbox index update the vault didn't live to finish. */
const INBOX_REPAIR_MS = 10_000;
/** Waits between failed inbox index updates: doubling from the first to the last. */
const INBOX_RETRY_MIN_MS = 5_000;
const INBOX_RETRY_MAX_MS = 10 * 60_000;
/** Asks older than this are not news: no notification when the inbox index catches up. */
const PUSH_FRESH_MS = 10 * 60_000;
/** Live sockets one person may hold on a vault (tabs and devices); the oldest is closed for a new one. */
const LIVE_SOCKETS_PER_ACTOR = 8;

export class VaultDO {
  #state: DurableObjectState;
  #env: VaultDOEnv;
  #sql: SqlStorage;
  #fts = false;
  /** In-memory half of the last-accessed throttle (engine AccessThrottle). */
  #accessThrottle = new AccessThrottle();
  /** Inbox updates run one after another, so an older pending set never overwrites a newer one. */
  #inboxTail: Promise<void> = Promise.resolve();
  /** A transaction marked the inbox index out of date: arm its repair when it commits. */
  #inboxMarked = false;

  constructor(state: DurableObjectState, env: unknown) {
    this.#state = state;
    this.#env = (env ?? {}) as VaultDOEnv;
    this.#sql = state.storage.sql;
    state.blockConcurrencyWhile(async () => {
      this.#initSchema();
      // Dreaming is unattended: make sure an enabled vault always has its alarm.
      const armed = await state.storage.getAlarm();
      if (this.#dreamEnabled() && this.#metaGet("dream_alarm") === null) {
        // Armed before the alarm was shared with the inbox: that time is the dream's.
        if (armed === null) await this.#scheduleDream();
        else this.#metaSet("dream_alarm", String(armed));
      } else if (armed === null && (this.#metaGet("dream_alarm") ?? this.#metaGet("inbox_alarm")) !== null) {
        await this.#armAlarm();
      }
      // A release without the inbox (a rollback) changes requests without marking the index. Every deploy restarts the vault.
      const published = this.#metaGet("inbox_pending");
      if (published !== null && published !== JSON.stringify(this.#pendingRequests().map((d) => d.id))) this.#atomic(() => this.#markInbox());
    });
  }

  // ------------------------------------------------------------------ schema

  #initSchema(): void {
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const version = Number(this.#metaGet("schema_version") ?? "0");
    if (version < 1) {
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS concept (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        product TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        code_areas_json TEXT NOT NULL DEFAULT '[]',
        task_status TEXT,
        taken_by TEXT,
        taken_at TEXT,
        done_at TEXT,
        start_date TEXT,
        end_date TEXT,
        estimate REAL,
        lane_json TEXT,
        workflow_state TEXT,
        refs_json TEXT,
        fields_json TEXT,
        relations_json TEXT NOT NULL DEFAULT '{}',
        body TEXT NOT NULL,
        hash TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS edge (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        src TEXT NOT NULL DEFAULT 'wiki',
        PRIMARY KEY (from_id, to_id, relation)
      )`);
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS embedding (
        concept_id TEXT PRIMARY KEY,
        vector BLOB NOT NULL,
        hash TEXT NOT NULL
      )`);
      // Rolling-window ledger for the per-vault embedding rate cap: one row per
      // embedding-model call (reindex + query), pruned to a 1h window.
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS embed_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL
      )`);
      this.#sql.exec(`CREATE INDEX IF NOT EXISTS embed_event_at ON embed_event (at)`);
      // Per-vault concept-type registry (Wave TR): types are data, seeded with
      // the 11 built-ins so a fresh vault behaves identically to today.
      this.#createConceptTypeTable();
      this.#createDreamTable();
      this.#createTaskEventTable();
      this.#sql.exec(ACCESS_TABLE_SQL);
      this.#sql.exec(DECISION_ACK_TABLE_SQL);
      if (this.#metaGet("embeddings") === null) this.#metaSet("embeddings", "ready");
    } else {
      // Gated additive migrations for pre-existing vaults. Never edit past
      // branches; append a new one and bump SCHEMA_VERSION.
      if (version < 2) {
        // v1 → v2: code_areas ships (additive column; v1 rows default to []).
        this.#sql.exec(
          `ALTER TABLE concept ADD COLUMN code_areas_json TEXT NOT NULL DEFAULT '[]'`,
        );
      }
      if (version < 3) {
        // v2 → v3: task fields ship (additive, nullable; non-task rows stay null).
        this.#sql.exec(`ALTER TABLE concept ADD COLUMN task_status TEXT`);
        this.#sql.exec(`ALTER TABLE concept ADD COLUMN taken_by TEXT`);
        this.#sql.exec(`ALTER TABLE concept ADD COLUMN taken_at TEXT`);
        this.#sql.exec(`ALTER TABLE concept ADD COLUMN done_at TEXT`);
      }
      if (version < 4) {
        // v3 → v4: embedding rate-cap ledger (additive; starts empty so the
        // window is clear for existing vaults).
        this.#sql.exec(`CREATE TABLE IF NOT EXISTS embed_event (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL
        )`);
        this.#sql.exec(`CREATE INDEX IF NOT EXISTS embed_event_at ON embed_event (at)`);
      }
      if (version < 5) {
        // v4 → v5: per-vault concept-type registry (Wave TR). Additive table,
        // BACKFILLED with the 11 built-ins so existing vaults render identically.
        this.#createConceptTypeTable();
      }
      if (version < 6) {
        // v5 → v6: sync / re-onboard ships `last_synced_at` — a nullable meta
        // KV entry (like `onboarded_at`), not a column. Nothing to ALTER: absent
        // → null (never synced) is the correct default for a pre-sync vault, so
        // a vault onboarded before this migration reads as "never synced" until
        // its next sync (or is stamped at onboard-complete going forward). This
        // gated branch exists to record the version bump; the `meta` table
        // already holds the key with no DDL.
      }
      if (version < 7) {
        // v6 → v7: dreaming — the Dream Diary + preimage table (additive). The
        // dream_* settings are meta KV entries with defaults (on, 24h).
        this.#createDreamTable();
      }
      if (version < 8) {
        // v7 → v8: per-vault dreaming settings (meta `dream_settings`, JSON;
        // absent ⇒ defaults) and propose mode's held sweep state (additive
        // nullable column). v6 vaults just got the column from v7's CREATE.
        const cols = this.#sql.exec<{ name: string }>(`PRAGMA table_info(dream)`).toArray();
        if (!cols.some((c) => c.name === "pending_json")) {
          this.#sql.exec(`ALTER TABLE dream ADD COLUMN pending_json TEXT`);
        }
      }
      if (version < 9) {
        // v8 → v9: burndown (SPEC-CLOUD.md "Burndown"). Additive date/estimate
        // columns, the task_event history table (empty: reads backfill from
        // the task fields), and the two new built-in types appended to the
        // registry (INSERT OR IGNORE keeps a same-keyed custom type).
        // Guarded: a vault created at v1+ by this code already has them in CREATE.
        const have = new Set(
          this.#sql.exec<{ name: string }>(`PRAGMA table_info(concept)`).toArray().map((c) => c.name),
        );
        if (!have.has("start_date")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN start_date TEXT`);
        if (!have.has("end_date")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN end_date TEXT`);
        if (!have.has("estimate")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN estimate REAL`);
        this.#createTaskEventTable();
        this.#appendBuiltinTypes(["iteration", "milestone"]);
      }
      if (version < 10) {
        // v9 → v10: epics (SPEC-CLOUD.md "Epics"). The `epic` built-in type is
        // appended to the registry (INSERT OR IGNORE keeps a same-keyed custom
        // type). No DDL: an epic is an ordinary concept row.
        this.#appendBuiltinTypes(["epic"]);
      }
      if (version < 11) {
        // v10 → v11: task_event.backfilled (SPEC.md "Ordering"): a persisted
        // synthesized pre-log event replays before the logged events at its
        // instant. Additive nullable column; a table created by v9+ code since
        // this change already has it.
        const cols = this.#sql.exec<{ name: string }>(`PRAGMA table_info(task_event)`).toArray();
        if (!cols.some((c) => c.name === "backfilled")) {
          this.#sql.exec(`ALTER TABLE task_event ADD COLUMN backfilled INTEGER`);
        }
      }
      if (version < 12) {
        // v11 → v12: task event feed + lane state (SPEC.md "Task event feed",
        // "Orchestration protocol"). concept.lane_json holds a task's lane;
        // task_event.data holds a feed-only event's payload (fields, concept,
        // change, lane). Both additive and nullable.
        const concept = new Set(
          this.#sql.exec<{ name: string }>(`PRAGMA table_info(concept)`).toArray().map((c) => c.name),
        );
        if (!concept.has("lane_json")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN lane_json TEXT`);
        const events = new Set(
          this.#sql.exec<{ name: string }>(`PRAGMA table_info(task_event)`).toArray().map((c) => c.name),
        );
        if (!events.has("data")) this.#sql.exec(`ALTER TABLE task_event ADD COLUMN data TEXT`);
      }
      if (version < 13) {
        // v12 → v13: last accessed (SPEC.md "Last accessed"). A side table, not
        // concept columns: access is read-side metadata, never content
        // (decision-git-native-datamodel). Additive; starts empty.
        this.#sql.exec(ACCESS_TABLE_SQL);
      }
      if (version < 14) {
        // v13 → v14: decision acknowledgements (SPEC.md "Decision flow"). A
        // side table like concept_access: a read receipt, never content.
        this.#sql.exec(DECISION_ACK_TABLE_SQL);
      }
      if (version < 15) {
        // v14 → v15: dream preimages no longer keep a task's lane (privacy,
        // SPEC-CLOUD.md "Lane details in history"). Drop it from the ones
        // already stored; revert never reads it.
        this.#stripDreamPreimageLanes();
      }
      if (version < 16) {
        // v15 → v16: task workflows (SPEC.md "Task workflows"). A task's
        // stored workflow state and its external refs. Additive, nullable: a
        // task without a state reads as its bucket's first state.
        const concept = new Set(
          this.#sql.exec<{ name: string }>(`PRAGMA table_info(concept)`).toArray().map((c) => c.name),
        );
        if (!concept.has("workflow_state")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN workflow_state TEXT`);
        if (!concept.has("refs_json")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN refs_json TEXT`);
      }
      if (version < 17) {
        // v16 → v17: typed concept schemas (SPEC.md "Typed concept schemas").
        // concept.fields_json holds a concept's typed values; the type registry
        // gains the type's schema and its version. All additive and nullable;
        // tables created by this code already have them.
        const concept = new Set(
          this.#sql.exec<{ name: string }>(`PRAGMA table_info(concept)`).toArray().map((c) => c.name),
        );
        if (!concept.has("fields_json")) this.#sql.exec(`ALTER TABLE concept ADD COLUMN fields_json TEXT`);
        this.#addTypeSchemaColumns();
      }
    }
    // Idempotent seed: if the registry table exists but is empty (fresh vault or
    // just-backfilled), populate the built-ins. Safe to run every init.
    this.#seedBuiltinTypes();
    if (version < SCHEMA_VERSION) this.#metaSet("schema_version", String(SCHEMA_VERSION));
    // FTS5 probe: try to create the virtual table; fall back to token/LIKE
    // keyword search when DO SQLite lacks the extension.
    const recorded = this.#metaGet("keyword_index");
    if (recorded === "fts5" || recorded === "like") {
      this.#fts = recorded === "fts5";
      return;
    }
    try {
      this.#sql.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS concept_fts USING fts5(title, body, tags)`,
      );
      this.#fts = true;
      this.#metaSet("keyword_index", "fts5");
    } catch {
      this.#fts = false;
      this.#metaSet("keyword_index", "like");
    }
  }

  /** Task history (SPEC.md "Task history"): one row per event, append-only. */
  #createTaskEventTable(): void {
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS task_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      task TEXT NOT NULL,
      kind TEXT NOT NULL,
      by TEXT,
      scope TEXT,
      points REAL,
      backfilled INTEGER,
      data TEXT
    )`);
    this.#sql.exec(`CREATE INDEX IF NOT EXISTS task_event_at ON task_event (at)`);
  }

  #createDreamTable(): void {
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS dream (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      diary_json TEXT NOT NULL,
      preimage_json TEXT NOT NULL,
      reverted_at TEXT,
      pending_json TEXT
    )`);
  }

  /** Null `before.lane_json` in every stored dream preimage (schema v15). */
  #stripDreamPreimageLanes(): void {
    const rows = this.#sql
      .exec<{ id: string; preimage_json: string }>(
        `SELECT id, preimage_json FROM dream WHERE preimage_json LIKE '%"lane_json":"%'`,
      )
      .toArray();
    for (const r of rows) {
      let preimages: DreamPreimage[];
      try {
        preimages = JSON.parse(r.preimage_json) as DreamPreimage[];
      } catch {
        continue;
      }
      const stripped = preimages.map((p) => (p.before ? { ...p, before: withoutLane(p.before) } : p));
      this.#sql.exec(`UPDATE dream SET preimage_json = ? WHERE id = ?`, JSON.stringify(stripped), r.id);
    }
  }

  #metaDelete(key: string): void {
    this.#sql.exec(`DELETE FROM meta WHERE key = ?`, key);
  }

  #metaGet(key: string): string | null {
    const rows = this.#sql
      .exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key)
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  #metaSet(key: string, value: string): void {
    this.#sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  // -------------------------------------------------- concept-type registry

  /** Create the per-vault concept-type registry table (idempotent). */
  #createConceptTypeTable(): void {
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS concept_type (
      key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      color TEXT NOT NULL,
      weight REAL NOT NULL,
      sort_order INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      builtin INTEGER NOT NULL DEFAULT 0,
      schema_json TEXT,
      schema_version INTEGER
    )`);
  }

  /** v15: the registry's schema columns, on a table created before them (idempotent). */
  #addTypeSchemaColumns(): void {
    const have = new Set(
      this.#sql.exec<{ name: string }>(`PRAGMA table_info(concept_type)`).toArray().map((c) => c.name),
    );
    if (!have.has("schema_json")) this.#sql.exec(`ALTER TABLE concept_type ADD COLUMN schema_json TEXT`);
    if (!have.has("schema_version")) this.#sql.exec(`ALTER TABLE concept_type ADD COLUMN schema_version INTEGER`);
  }

  /**
   * Append the named built-in types to an existing registry, after its rows in
   * sort order (a schema bump that adds built-ins). INSERT OR IGNORE keeps a
   * custom type that already uses the key. A no-op on an empty registry.
   */
  #appendBuiltinTypes(keys: readonly string[]): void {
    const { n, max } = this.#sql
      .exec<{ n: number; max: number | null }>(
        `SELECT COUNT(*) AS n, MAX(sort_order) AS max FROM concept_type`,
      )
      .one();
    // An empty registry (a pre-v5 vault whose table was just created) gets
    // every built-in from #seedBuiltinTypes, in canonical order; appending a
    // few here first would make that seed skip the rest.
    if (Number(n) === 0) return;
    let order = Number(max ?? -1) + 1;
    for (const t of BUILTIN_CONCEPT_TYPES) {
      if (!keys.includes(t.key)) continue;
      this.#sql.exec(
        `INSERT OR IGNORE INTO concept_type (key, label, color, weight, sort_order, hidden, builtin)
         VALUES (?, ?, ?, ?, ?, 0, 1)`,
        t.key,
        t.label,
        t.color,
        t.weight,
        order++,
      );
    }
  }

  /** Seed the built-in types iff the registry is empty (fresh/backfilled). */
  #seedBuiltinTypes(): void {
    const count = Number(
      this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM concept_type`).one().n,
    );
    if (count > 0) return;
    BUILTIN_CONCEPT_TYPES.forEach((t, i) => {
      this.#sql.exec(
        `INSERT OR IGNORE INTO concept_type (key, label, color, weight, sort_order, hidden, builtin)
         VALUES (?, ?, ?, ?, ?, 0, 1)`,
        t.key,
        t.label,
        t.color,
        t.weight,
        i,
      );
    });
  }

  #typeRowToEntry(row: TypeRow): ConceptTypeEntry {
    const schema = this.#parseTypeSchema(row);
    return {
      key: row.key,
      label: row.label,
      color: row.color,
      weight: Number(row.weight),
      order: Number(row.sort_order),
      hidden: Number(row.hidden) !== 0,
      builtin: Number(row.builtin) !== 0,
      ...(schema ? { schema: { ...schema, fields: schema.fields as Record<string, unknown> } } : {}),
    };
  }

  /** A registry row's schema, or null (schemaless, or a stored schema that no longer parses). */
  #parseTypeSchema(row: TypeRow): TypeSchema | null {
    if (!row.schema_json) return null;
    try {
      // Stored: a pattern the matcher now refuses stays (and fails closed on a write) instead of dropping the schema.
      return normalizeTypeSchema(JSON.parse(row.schema_json), Number(row.schema_version ?? 1) || 1, { stored: true });
    } catch {
      return null;
    }
  }

  /** The schema of a type key, or null when the type is schemaless or unknown. */
  #typeSchema(type: string): TypeSchema | null {
    const rows = this.#sql
      .exec<TypeRow>(`SELECT * FROM concept_type WHERE key = ?`, type)
      .toArray();
    return rows.length > 0 ? this.#parseTypeSchema(rows[0]) : null;
  }

  /**
   * Per-vault inputs a schema may reference (`x-enumFrom`): the vault's task
   * workflow states as `taskStates` (engine workflowEnums).
   */
  #fieldValidationContext(): FieldValidationContext {
    return { enums: workflowEnums(this.taskWorkflow()) };
  }

  /** Store a type's schema (null clears it) with the next version; the caller checks the key exists. */
  #storeTypeSchema(key: string, input: unknown): TypeSchema | null {
    const prev = this.#sql
      .exec<{ v: number | null }>(`SELECT schema_version AS v FROM concept_type WHERE key = ?`, key)
      .toArray()[0]?.v;
    const version = Number(prev ?? 0) + 1;
    const schema = normalizeTypeSchema(input, version);
    this.#sql.exec(
      `UPDATE concept_type SET schema_json = ?, schema_version = ? WHERE key = ?`,
      schema ? JSON.stringify({ fields: schema.fields, ...(schema.body ? { body: schema.body } : {}) }) : null,
      version,
      key,
    );
    return schema;
  }

  /**
   * The concepts of `key` that fail its current schema (SPEC.md "Typed
   * concept schemas"): reported, never changed. Unknown type ⇒ 404.
   */
  typeViolations(key: string): TypeSchemaViolations {
    if (!this.#getTypeRow(key)) throw new NotFoundError(`no type with key "${key}"`);
    const schema = this.#typeSchema(key);
    const rows = this.#sql
      .exec<{ id: string; title: string; body: string; fields_json: string | null }>(
        `SELECT id, title, body, fields_json FROM concept WHERE type = ? ORDER BY id`,
        key,
      )
      .toArray();
    const { count, violations, schemaErrors } = findSchemaViolations(
      schema,
      rows.map((r) => ({ id: r.id, title: r.title, body: r.body, fields: withoutRequest(key, parseFieldsJson(r.fields_json)) })),
      this.#fieldValidationContext(),
    );
    return { type: key, schemaVersion: schema?.version ?? null, count, violations, ...(schemaErrors ? { schemaErrors } : {}) };
  }

  /** All registry entries, ordered by sort_order then key. */
  #typeEntries(): ConceptTypeEntry[] {
    return this.#sql
      .exec<TypeRow>(`SELECT * FROM concept_type ORDER BY sort_order, key`)
      .toArray()
      .map((r) => this.#typeRowToEntry(r));
  }

  #getTypeRow(key: string): ConceptTypeEntry | null {
    const rows = this.#sql
      .exec<TypeRow>(`SELECT * FROM concept_type WHERE key = ?`, key)
      .toArray();
    return rows.length > 0 ? this.#typeRowToEntry(rows[0]) : null;
  }

  /**
   * Resolve a wire-supplied concept type against the registry. A known key is
   * kept as-is; an unknown/removed type FALLS BACK to "concept" (matching the
   * prior unknown-type behavior). This is the single boundary that makes
   * concept `type` registry-validated instead of a strict enum.
   */
  #resolveType(type: string | undefined | null): string {
    if (!type) return "concept";
    return this.#getTypeRow(type) ? type : "concept";
  }

  listTypes(): { types: ConceptTypeEntry[] } {
    return { types: this.#typeEntries() };
  }

  /** Create a custom type (key slugified). Duplicate key → error. */
  createType(input: {
    key: string;
    label: string;
    color: string;
    weight?: number;
    order?: number;
    hidden?: boolean;
    schema?: unknown;
  }): { type: ConceptTypeEntry; violations?: TypeSchemaViolations } {
    const key = slugifyTypeKey(input.key);
    if (!key) throw new Error(`could not derive a type key from ${JSON.stringify(input.key)}`);
    if (this.#getTypeRow(key)) throw new Error(`type "${key}" already exists`);
    const label = input.label?.trim() || key;
    const color = input.color?.trim();
    if (!color) throw new Error("createType requires a color");
    const weight = input.weight ?? 40;
    const maxOrder = Number(
      this.#sql
        .exec<{ n: number | null }>(`SELECT MAX(sort_order) AS n FROM concept_type`)
        .one().n ?? -1,
    );
    const order = input.order ?? maxOrder + 1;
    const hidden = input.hidden ? 1 : 0;
    // Check the schema before anything is written (an invalid one is a 422).
    if (input.schema !== undefined) normalizeTypeSchema(input.schema, 1);
    this.#atomic(() => {
      this.#sql.exec(
        `INSERT INTO concept_type (key, label, color, weight, sort_order, hidden, builtin)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
        key,
        label,
        color,
        weight,
        order,
        hidden,
      );
      if (input.schema !== undefined) this.#storeTypeSchema(key, input.schema);
    });
    const saved = this.#getTypeRow(key);
    if (!saved) throw new Error(`failed to create type: ${key}`);
    return { type: saved, ...(input.schema !== undefined ? { violations: this.typeViolations(key) } : {}) };
  }

  /** Update any type (built-in or custom): label/color/weight/order/hidden. */
  updateType(
    key: string,
    patch: {
      label?: string;
      color?: string;
      weight?: number;
      order?: number;
      hidden?: boolean;
      schema?: unknown;
    },
  ): { type: ConceptTypeEntry; violations?: TypeSchemaViolations } {
    const existing = this.#getTypeRow(key);
    if (!existing) throw new NotFoundError(`no type with key "${key}"`);
    const label = patch.label !== undefined ? patch.label.trim() || existing.label : existing.label;
    const color = patch.color !== undefined ? patch.color.trim() || existing.color : existing.color;
    const weight = patch.weight !== undefined ? patch.weight : existing.weight;
    const order = patch.order !== undefined ? patch.order : existing.order;
    const hidden = patch.hidden !== undefined ? (patch.hidden ? 1 : 0) : existing.hidden ? 1 : 0;
    // `schema`: an object sets/replaces it (version +1), null removes it.
    if (patch.schema !== undefined && patch.schema !== null) normalizeTypeSchema(patch.schema, 1);
    this.#atomic(() => {
      this.#sql.exec(
        `UPDATE concept_type SET label = ?, color = ?, weight = ?, sort_order = ?, hidden = ? WHERE key = ?`,
        label,
        color,
        weight,
        order,
        hidden,
        key,
      );
      if (patch.schema !== undefined) this.#storeTypeSchema(key, patch.schema);
    });
    const saved = this.#getTypeRow(key);
    if (!saved) throw new Error(`failed to update type: ${key}`);
    return { type: saved, ...(patch.schema !== undefined ? { violations: this.typeViolations(key) } : {}) };
  }

  /**
   * Delete a CUSTOM type. Built-ins can't be hard-deleted (hide them instead).
   * Blocked while any concept still carries the type — the caller must reassign
   * those concepts first (or hide the type).
   */
  deleteType(key: string): { ok: true; deleted: boolean } {
    const existing = this.#getTypeRow(key);
    if (!existing) return { ok: true, deleted: false };
    if (existing.builtin) {
      throw new Error(`type "${key}" is built-in — hide it instead of deleting`);
    }
    const inUse = Number(
      this.#sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM concept WHERE type = ?`, key)
        .one().n,
    );
    if (inUse > 0) {
      throw new Error(
        `type "${key}" is used by ${inUse} concept${inUse === 1 ? "" : "s"} — reassign them before deleting`,
      );
    }
    this.#sql.exec(`DELETE FROM concept_type WHERE key = ?`, key);
    return { ok: true, deleted: true };
  }

  // ------------------------------------------------------------------- fetch

  /** POST /<method> with a JSON args body; responses are JSON. `live` is the inbox's WebSocket. */
  async fetch(request: Request): Promise<Response> {
    const method = new URL(request.url).pathname.replace(/^\//, "");
    const vaultId = request.headers.get(VAULT_ID_HEADER);
    if (vaultId && this.#metaGet("vault_id") !== vaultId) this.#metaSet("vault_id", vaultId);
    if (method === "live") {
      // Repair first: the inbox refetches as soon as its socket opens.
      await this.#syncInbox();
      return this.#openLive(request);
    }
    const response = await this.#dispatch(method, request);
    // A destroyed vault has no tables left to read.
    if (method !== "destroy") await this.#syncInbox();
    return response;
  }

  async #dispatch(method: string, request: Request): Promise<Response> {
    let args: Record<string, unknown> = {};
    if (request.method === "POST") {
      try {
        args = (await request.json()) as Record<string, unknown>;
      } catch {
        args = {};
      }
    }
    try {
      switch (method) {
        case "upsertConcept": {
          // `lifecycle` (the vault client's onboarding/sync summary writes) and
          // `actor` (the authenticated caller) are internal, never part of the
          // concept input.
          const { lifecycle, actor, ...input } = args as unknown as UpsertInput & { lifecycle?: unknown; actor?: unknown };
          return json(await this.upsertConcept(input, { lifecycle: lifecycle === true, ...actorOpt(actor) }));
        }
        case "deleteConcept":
          return json(
            this.deleteConcept(String(args.id ?? ""), typeof args.reparentTo === "string" ? { reparentTo: args.reparentTo } : {}),
          );
        case "getConcept":
          return json(
            this.getConcept(String(args.id ?? ""), {
              ...(typeof args.accessedBy === "string" ? { accessedBy: args.accessedBy } : {}),
              ...(args.decisions === true ? { decisions: true } : {}),
            }),
          );
        case "list":
          return json(this.list(args as ListArgs));
        case "listTasks":
          return json(this.listTasks(args as { taskStatus?: TaskStatus; state?: string; domain?: string; includeDone?: boolean }));
        case "transitionTask":
          return json(
            this.transitionTask(args as { id: string; to: string; note?: string; by?: string; actor?: string }),
          );
        case "taskWorkflow":
          return json(this.taskWorkflowResult());
        case "configureTaskWorkflow":
          return json(this.configureTaskWorkflow(args.workflow ?? null));
        case "takeTask":
          return json(await this.takeTask(args as { id?: string; takenBy?: string; actor?: string }));
        case "completeTask":
          return json(await this.completeTask(args as { id: string; outcome: string; actor?: string }));
        case "reopenTask":
          return json(this.reopenTask(args as { id: string; actor?: string }));
        case "createTask": {
          const { actor, ...req } = args as unknown as CreateTaskRequest & { actor?: unknown };
          return json(await this.createTask(req, actorOpt(actor)));
        }
        case "taskGuard":
          return json(this.taskGuardSettings());
        case "configureTaskGuard":
          return json(this.configureTaskGuard(args as Partial<TaskGuardSettings>));
        case "ensureSystemConcept":
          return json(await this.ensureSystemConcept(args as { id: string; title: string; type: string; body: string }));
        case "attachOrphans":
          return json(await this.attachOrphans({ dryRun: args.dryRun === true }));
        case "setMembership":
          return json(
            this.setMembership(
              args as { id: string; relation?: string; type: string; target: string | null },
            ),
          );
        case "search":
          return json(await this.search(args as unknown as SearchArgs));
        case "related":
          return json(this.related(args as unknown as RelatedArgs));
        case "graph":
          return json(this.graph({ includeDone: args.includeDone === true }));
        case "context":
          return json(await this.context(args as ContextArgs));
        case "stats":
          return json(this.stats());
        case "burndown":
          return json(this.burndown(args as BurndownOptions));
        case "taskEvents":
          return json({ events: this.taskEvents() });
        case "taskFeed":
          return json(this.taskFeed(args as TaskFeedOptions));
        case "setLane":
          return json(
            await this.setLane(args as { id: string; lane?: TaskLanePatch; state?: LaneState | null }),
          );
        case "clearLane":
          return json(await this.clearLane(args as { id: string }));
        case "taskDecisions":
          return json(this.taskDecisions(args as { id: string }));
        case "ackDecisions":
          return json(this.ackDecisions(args as { id: string; by?: string }));
        case "askDecision":
          return json(await this.askDecision(args as unknown as AskDecisionInput));
        case "answerDecision":
          return json(await this.answerDecision(args as unknown as AnswerDecisionInput & { actor?: string }));
        case "getDecision":
          return json(this.getDecision(args as { id: string }));
        case "listDecisions":
          return json(this.listDecisions(args as ListDecisionsInput));
        case "inboxDecisions":
          return json(this.inboxDecisions(args as { hidden: string[] }));
        case "listTypes":
          return json(this.listTypes());
        case "createType":
          return json(
            this.createType(
              args as {
                key: string;
                label: string;
                color: string;
                weight?: number;
                order?: number;
                hidden?: boolean;
                schema?: unknown;
              },
            ),
          );
        case "typeViolations":
          return json(this.typeViolations(String(args.key ?? "")));
        case "updateType":
          return json(
            this.updateType(String(args.key ?? ""), args as {
              label?: string;
              color?: string;
              weight?: number;
              order?: number;
              hidden?: boolean;
              schema?: unknown;
            }),
          );
        case "deleteType":
          return json(this.deleteType(String(args.key ?? "")));
        case "onboarding":
          return json(this.onboarding());
        case "setOnboardedAt":
          return json(this.setOnboardedAt(String(args.onboardedAt ?? "")));
        case "syncState":
          return json(this.syncState());
        case "setLastSyncedAt":
          return json(this.setLastSyncedAt(String(args.lastSyncedAt ?? "")));
        case "link":
          return json(await this.link(args as { from: string; to: string; relation?: string }));
        case "dreamStatus":
          return json(await this.dreamStatus());
        case "dreamRun":
          return json(await this.dreamRun());
        case "dreamDiary":
          return json(this.dreamDiary(Number(args.limit ?? 10)));
        case "dreamRevert":
          return json(await this.dreamRevert(String(args.id ?? ""), actorOpt(args.actor)));
        case "dreamConfigure":
          return json(await this.dreamConfigure(args as DreamSettingsPatch));
        case "dreamApply":
          return json(
            await this.dreamApply(
              String(args.id ?? ""),
              Array.isArray(args.proposals) ? (args.proposals as number[]) : undefined,
              actorOpt(args.actor),
            ),
          );
        case "destroy":
          return json(await this.destroy());
        default:
          return json({ error: `unknown VaultDO method: ${method}` }, 404);
      }
    } catch (err) {
      if (err instanceof NotFoundError) return json({ error: err.message }, 404);
      // Typed refusals keep their details (SPEC.md "Task workflows").
      if (err instanceof TaskFieldsError || err instanceof WorkflowConfigError) {
        return json({ error: err.message, fieldErrors: err.fieldErrors }, 400);
      }
      if (err instanceof TransitionError) {
        return json({ error: err.message, from: err.from, to: err.to, allowed: err.allowed }, 409);
      }
      if (err instanceof ConflictError) return json({ error: err.message }, 409);
      if (err instanceof DecisionRequestError) {
        return json(err.refusal, { invalid: 400, not_found: 404, already_answered: 409, unlinked: 409, conflict: 409 }[err.code]);
      }
      // A typed-schema refusal or an invalid schema (contracts fieldsRefusalSchema).
      if (err instanceof TypeSchemaError) return json(err.refusal, 422);
      return json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  // ------------------------------------------------------------------ writes

  /**
   * `lifecycle` marks an internal state write (the onboarding/sync summary,
   * system concepts): it keeps the stored typed fields and skips the type's
   * schema (SPEC.md "Typed concept schemas"), as core's lifecycle writes do.
   * `actor` is the authenticated caller, recorded on a `transition` event when
   * the write moves a task to another state (SPEC.md "Task workflows").
   */
  async upsertConcept(
    input: UpsertInput,
    opts: { allowOrphan?: boolean; lifecycle?: boolean; actor?: string } = {},
  ): Promise<{ concept: WireConcept; autoLinked?: { id: string; relation: string } } & DecisionNudge> {
    const title = input.title?.trim();
    if (!title) throw new Error("upsertConcept requires a non-empty title");
    const id = input.id?.trim() || slugify(title);
    if (!id) throw new Error(`could not derive an id from title: ${JSON.stringify(input.title)}`);
    const body = input.body.endsWith("\n") ? input.body : `${input.body}\n`;
    // The orphan invariant (SPEC.md "Orphan guard"). A new concept with no
    // link gets suggestions; one clear match is linked for it (autoLinked).
    const targetsOf = (inp: UpsertInput): string[] => {
      const row = this.#getRow(id);
      const relations = inp.relations ?? (row ? (JSON.parse(row.relations_json) as Record<string, string[]>) : {});
      return linkTargetsOf(relations, body);
    };
    let autoLinked: { id: string; relation: string } | undefined;
    const first = checkOrphanWrite(this.#orphanView(), { kind: "upsert", id, targets: targetsOf(input) });
    if (!first.ok && first.conflict === "unlinked" && !opts.allowOrphan) {
      const suggestions = await this.#linkSuggestions({ id, title, type: input.type ?? "concept", body });
      const pick = pickAutoLink(suggestions, this.taskGuardSettings());
      if (!pick) throw new ConflictError(orphanConflictMessage(first, suggestions));
      autoLinked = { id: pick.id, relation: pick.relation };
      input = { ...input, relations: { ...(input.relations ?? {}), [pick.relation]: [...(input.relations?.[pick.relation] ?? []), pick.id] } };
    }
    // The only await before the write. Everything after it (reading the
    // stored row, merging the fields the input leaves out, writing, history)
    // is one synchronous section: a concurrent take_task, set_lane or edit
    // that lands during the await is read here, never overwritten by a
    // snapshot taken before it. The invariant is re-checked there.
    const hash = await sha256Hex(`${title}\n\n${body}`);
    this.#atomic(() => {
      if (opts.allowOrphan) {
        console.warn(`brainz: upsert_concept wrote "${id}" past the orphan guard (allowOrphan)`);
      } else {
        this.#assertOrphanWrite({ kind: "upsert", id, targets: targetsOf(input) });
      }
      this.#writeConceptNow(id, title, body, hash, input, { validate: opts.lifecycle !== true }, actorOpt(opts.actor));
    });

    // Re-embed only when content changed; failures never fail the write.
    const prev = this.#sql
      .exec<{ hash: string }>(`SELECT hash FROM embedding WHERE concept_id = ?`, id)
      .toArray();
    if (prev.length === 0 || prev[0].hash !== hash) {
      await this.#tryEmbed(id, `${title}\n\n${body}`, hash);
    }

    const saved = this.#getRow(id);
    if (!saved) throw new Error(`failed to store concept: ${id}`);
    return {
      concept: this.#rowToWire(saved),
      ...(autoLinked ? { autoLinked } : {}),
      // Warns while the concept is still an orphan (an existing one being fixed).
      ...(await this.#unlinkedDecisionNudge(saved)),
    };
  }

  /**
   * Run a row change together with its history insert as ONE transaction
   * (DO `storage.transactionSync`): if anything inside throws (a failed
   * history insert, say), every statement in it rolls back, so a lane or task
   * change never lands without its feed event. Never await inside `fn`.
   */
  #atomic<T>(fn: () => T): T {
    const storage = this.#state.storage as unknown as { transactionSync?: <R>(f: () => R) => R };
    this.#inboxMarked = false;
    const out = storage.transactionSync ? storage.transactionSync(fn) : fn();
    if (this.#inboxMarked) {
      // No await since the write, so the alarm is stored together with it.
      this.#metaSet("inbox_alarm", String(Date.now() + INBOX_REPAIR_MS));
      this.#armAlarm().catch((err: unknown) => console.error("[inbox] alarm not set:", err));
    }
    return out;
  }

  /**
   * Write one concept from an upsert input: read the stored row, keep every
   * field the input leaves out, write, rebuild edges/FTS and record history,
   * all synchronously (no await), so nothing can land between the read and
   * the write. `hash` is the content hash of `title` + `body`.
   */
  #writeConcept(
    id: string,
    title: string,
    body: string,
    hash: string,
    input: UpsertInput,
    opts: { validate?: boolean } = {},
    ctx: TransitionContext = {},
  ): void {
    this.#atomic(() => this.#writeConceptNow(id, title, body, hash, input, opts, ctx));
  }

  /**
   * With `insertOnly` (create_task's commit) an existing id writes nothing and
   * returns false, and the write is a plain INSERT, never ON CONFLICT DO UPDATE.
   * With `validate` (upsert_concept) the resulting `fields` and body must
   * satisfy the resulting type's schema, else a TypeSchemaError is thrown
   * before anything is written. Absent `input.fields` keeps the stored map.
   * Only ask_decision / answer_decision (`ownsRequest`) may set
   * `fields.decisionRequest`; any other write keeps the stored one.
   */
  #writeConceptNow(
    id: string,
    title: string,
    body: string,
    hash: string,
    input: UpsertInput,
    opts: { insertOnly?: boolean; validate?: boolean; ownsRequest?: boolean } = {},
    ctx: TransitionContext = {},
  ): boolean {
    const existing = this.#getRow(id);
    if (opts.insertOnly && existing) return false;
    const now = new Date().toISOString();
    // Registry-based type validation (Wave TR): the incoming type must resolve
    // to a key in this vault's concept-type registry; an unknown/removed type
    // falls back to "concept" (matching prior unknown-type behavior). Existing
    // rows keep their stored type when no new type is supplied.
    const requestedType = input.type ?? existing?.type ?? "concept";
    const type: AnyConceptType = this.#resolveType(requestedType);
    const storedFields = parseFieldsJson(existing?.fields_json ?? null);
    const resolvedFields = resolveFieldsInput(
      opts.ownsRequest ? input.fields : guardRequestFields(input.fields, storedFields, existing?.type, type),
      storedFields,
    );
    if (opts.validate) {
      assertConceptWrite(type, this.#typeSchema(type), withoutRequest(type, resolvedFields), body, this.#fieldValidationContext());
    }
    const fields = resolvedFields as Record<string, unknown>;
    const fieldsJson = fields && typeof fields === "object" && Object.keys(fields).length > 0 ? JSON.stringify(fields) : null;
    const status: ConceptStatus =
      input.status ?? (existing?.status as ConceptStatus | undefined) ?? "active";
    const product =
      input.product !== undefined ? input.product : (existing?.product ?? undefined);
    const tags =
      input.tags !== undefined ? input.tags : existing ? (JSON.parse(existing.tags_json) as string[]) : [];
    const codeAreas =
      input.codeAreas !== undefined
        ? input.codeAreas
        : existing
          ? (JSON.parse(existing.code_areas_json) as string[])
          : [];
    const relations =
      input.relations !== undefined
        ? input.relations
        : existing
          ? (JSON.parse(existing.relations_json) as Record<string, string[]>)
          : {};
    // Workflow state + refs (SPEC.md "Task workflows"): validated against the
    // vault's workflow (throws TaskFieldsError); an explicit state sets the
    // bucket, and a bucket change by any other path clears a stale state.
    const resolved = resolveTaskWrite(this.taskWorkflow(), {
      type,
      prevStatus: (existing?.task_status as TaskStatus | null | undefined) ?? null,
      prevState: existing?.workflow_state ?? null,
      input,
      isNew: existing?.type !== "task",
    });
    const taskStatus = resolved.taskStatus;
    const refsJson =
      type !== "task" || input.refs === null
        ? null
        : input.refs !== undefined
          ? (() => {
              const refs = normalizeRefs(input.refs);
              return refs ? JSON.stringify(refs) : null;
            })()
          : (existing?.refs_json ?? null);
    // A task moved to another bucket drops the claim fields that no longer
    // hold, even ones this input passes (engine staleClaimFields).
    const stale =
      existing?.type === "task" && type === "task"
        ? staleClaimFields(existing.task_status as TaskStatus | null, taskStatus)
        : [];
    const claimField = (key: "takenBy" | "takenAt" | "doneAt", stored: string | null | undefined): string | null => {
      if (stale.includes(key)) return null;
      const given = input[key];
      return given !== undefined ? given : (stored ?? null);
    };
    const takenBy = claimField("takenBy", existing?.taken_by);
    const takenAt = claimField("takenAt", existing?.taken_at);
    const doneAt = claimField("doneAt", existing?.done_at);
    const startDate =
      input.startDate === null
        ? null
        : input.startDate !== undefined
          ? (normalizeDay(input.startDate) ?? null)
          : (existing?.start_date ?? null);
    const endDate =
      input.endDate === null
        ? null
        : input.endDate !== undefined
          ? (normalizeDay(input.endDate) ?? null)
          : (existing?.end_date ?? null);
    const estimate =
      input.estimate === null
        ? null
        : input.estimate !== undefined
          ? (normalizeEstimate(input.estimate) ?? null)
          : (existing?.estimate ?? null);
    const laneJson =
      input.lane === null
        ? null
        : input.lane !== undefined
          ? (() => {
              const lane = normalizeLane(input.lane);
              return lane ? JSON.stringify(lane) : null;
            })()
          : (existing?.lane_json ?? null);
    // A lane belongs to a task: a concept retyped away from `task` loses it.
    const retypedAway = existing?.type === "task" && type !== "task";
    const droppedLane = retypedAway && existing?.lane_json ? existing.lane_json : null;
    const finalLaneJson = type === "task" ? laneJson : null;
    const before = this.#taskState(id);
    const createdAt = existing?.created_at ?? now;

    this.#sql.exec(
      `INSERT INTO concept (id, title, type, status, product, tags_json, code_areas_json, task_status, taken_by, taken_at, done_at, start_date, end_date, estimate, lane_json, workflow_state, refs_json, fields_json, relations_json, body, hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` +
        (opts.insertOnly
          ? ""
          : `
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, type = excluded.type, status = excluded.status,
         product = excluded.product, tags_json = excluded.tags_json,
         code_areas_json = excluded.code_areas_json,
         task_status = excluded.task_status, taken_by = excluded.taken_by,
         taken_at = excluded.taken_at, done_at = excluded.done_at,
         start_date = excluded.start_date, end_date = excluded.end_date,
         estimate = excluded.estimate, lane_json = excluded.lane_json,
         workflow_state = excluded.workflow_state, refs_json = excluded.refs_json,
         fields_json = excluded.fields_json,
         relations_json = excluded.relations_json, body = excluded.body,
         hash = excluded.hash, created_at = excluded.created_at, updated_at = excluded.updated_at`),
      id,
      title,
      type,
      status,
      product ?? null,
      JSON.stringify(tags),
      JSON.stringify(codeAreas),
      taskStatus,
      takenBy,
      takenAt,
      doneAt,
      startDate,
      endDate,
      estimate,
      finalLaneJson,
      resolved.state,
      refsJson,
      fieldsJson,
      JSON.stringify(relations),
      body,
      hash,
      createdAt,
      now,
    );

    this.#rebuildEdges(id, relations, body);
    this.#updateFts(id, title, body, tags);
    if (isPendingRequest(existing?.type, existing?.fields_json) !== isPendingRequest(type, fieldsJson)) this.#markInbox();
    this.#recordTaskDiff(before, this.#taskState(id), now, ctx);
    if (retypedAway) {
      // The feed sees the lane cleared, and its history keeps no host or path.
      if (droppedLane) this.#insertTaskEvent({ at: now, task: id, kind: "lane", lane: null });
      this.#scrubLaneHistory(id);
    }
    return true;
  }

  /**
   * Delete a concept. Refused (409) when a neighbour would be left with no
   * edge, unless `reparentTo` names a concept they are linked to
   * (`related_to`) in the same transaction (SPEC.md "Orphan guard").
   */
  deleteConcept(id: string, opts: { reparentTo?: string } = {}): { ok: true; deleted: boolean; reparented?: string[] } {
    return this.#atomic(() => {
      const verdict = this.#assertOrphanWrite({ kind: "delete", id, ...(opts.reparentTo !== undefined ? { reparentTo: opts.reparentTo } : {}) });
      for (const n of verdict.reparent ?? []) this.#linkNow(n, opts.reparentTo!, "related_to");
      const out = this.#deleteConceptNow(id);
      return verdict.reparent && verdict.reparent.length > 0 ? { ...out, reparented: verdict.reparent } : out;
    });
  }

  #deleteConceptNow(id: string): { ok: true; deleted: boolean } {
    const existing = this.#getRow(id);
    if (!existing) return { ok: true, deleted: false };
    const before = this.#taskState(id);
    if (isPendingRequest(existing.type, existing.fields_json)) this.#markInbox();
    // Whatever the concept is now (a task retyped to a story keeps its id's
    // lane history), drop the host and path details from that history.
    this.#scrubLaneHistory(id);
    // FTS first: its rowid is the concept row's, which is gone after the DELETE.
    if (this.#fts) this.#sql.exec(`DELETE FROM concept_fts WHERE rowid = ?`, this.#rowidOf(id));
    this.#sql.exec(`DELETE FROM concept WHERE id = ?`, id);
    this.#sql.exec(`DELETE FROM edge WHERE from_id = ?`, id);
    this.#sql.exec(`DELETE FROM embedding WHERE concept_id = ?`, id);
    this.#sql.exec(`DELETE FROM concept_access WHERE id = ?`, id);
    this.#sql.exec(`DELETE FROM decision_ack WHERE task = ?`, id);
    this.#accessThrottle.forget(id);
    this.#recordTaskDiff(before, null, new Date().toISOString());
    return { ok: true, deleted: true };
  }

  async link(args: { from: string; to: string; relation?: string }): Promise<{
    ok: true;
    from: string;
    to: string;
    relation: string;
  }> {
    const relation = args.relation || "related_to";
    if (!this.#getRow(args.from)) throw new NotFoundError(`unknown concept: ${args.from}`);
    this.#atomic(() => this.#linkNow(args.from, args.to, relation));
    return { ok: true, from: args.from, to: args.to, relation };
  }

  /** Add one relation edge (inside the caller's synchronous section). Adding never orphans anything. */
  #linkNow(from: string, to: string, relation: string): void {
    const row = this.#getRow(from);
    if (!row) throw new NotFoundError(`unknown concept: ${from}`);
    const relations = JSON.parse(row.relations_json) as Record<string, string[]>;
    const list = relations[relation] ?? [];
    if (!list.includes(to)) list.push(to);
    relations[relation] = list;
    const before = this.#taskState(from);
    const at = new Date().toISOString();
    this.#sql.exec(
      `UPDATE concept SET relations_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(relations),
      at,
      from,
    );
    this.#rebuildEdges(from, relations, row.body);
    this.#recordTaskDiff(before, this.#taskState(from), at);
  }

  // ------------------------------------------------------- orphan invariant

  /** The store as the orphan invariant reads it (engine checkOrphanWrite), synchronous. */
  #orphanView(): OrphanGuardView {
    return {
      exists: (id) => this.#sql.exec(`SELECT 1 FROM concept WHERE id = ?`, id).toArray().length > 0,
      edgesOf: (id) =>
        this.#sql
          .exec<{ from_id: string; to_id: string }>(`SELECT from_id, to_id FROM edge WHERE from_id = ? OR to_id = ?`, id, id)
          .toArray()
          .map((e) => ({ from: e.from_id, to: e.to_id })),
      conceptCount: () =>
        Number(
          this.#sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM concept WHERE id NOT IN (${ORPHAN_EXEMPT_IDS.map(() => "?").join(", ")})`,
              ...ORPHAN_EXEMPT_IDS,
            )
            .one().n,
        ),
    };
  }

  /**
   * Refuse a write that would raise the orphan count (SPEC.md "Orphan
   * guard"): throws a 409 whose message is the error line plus the conflict
   * JSON. Returns the verdict for the caller (stillOrphan, reparent).
   */
  #assertOrphanWrite(write: OrphanGuardWrite, suggestions: LinkSuggestion[] = []): OrphanGuardResult & { ok: true } {
    const r = checkOrphanWrite(this.#orphanView(), write);
    if (r.ok) return r;
    // A bad reparentTo is the caller's mistake (400); an orphan refusal is a 409.
    if (r.conflict === "invalid") throw new Error(r.error);
    throw new ConflictError(orphanConflictMessage(r, suggestions));
  }

  /** Link suggestions for a concept about to be written (keyword search only: never the embed budget). */
  async #linkSuggestions(subject: { id: string; title: string; type: string; body: string }): Promise<LinkSuggestion[]> {
    try {
      const { hits } = await this.search({ query: `${subject.title}\n\n${subject.body.slice(0, 400)}`, mode: "keyword", limit: 30 });
      const pool = hits.map((h) => this.#guardRecord(h.id)).filter((r): r is TaskGuardRecord => r !== null);
      return rankLinkSuggestions(subject, pool);
    } catch {
      return [];
    }
  }

  async destroy(): Promise<{ ok: true }> {
    for (const ws of this.#state.getWebSockets()) ws.close(1000, "vault deleted");
    await this.#state.storage.deleteAlarm();
    await this.#state.storage.deleteAll();
    return { ok: true };
  }

  #rebuildEdges(id: string, relations: Record<string, string[]>, body: string): void {
    this.#sql.exec(`DELETE FROM edge WHERE from_id = ?`, id);
    for (const [relation, targets] of Object.entries(relations)) {
      for (const to of targets) {
        this.#sql.exec(
          `INSERT OR IGNORE INTO edge (from_id, to_id, relation, src) VALUES (?, ?, ?, 'frontmatter')`,
          id,
          to,
          relation,
        );
      }
    }
    for (const to of extractWikiLinks(body)) {
      if (to !== id) {
        this.#sql.exec(
          `INSERT OR IGNORE INTO edge (from_id, to_id, relation, src) VALUES (?, ?, 'references', 'wiki')`,
          id,
          to,
        );
      }
    }
  }

  #updateFts(id: string, title: string, body: string, tags: string[]): void {
    if (!this.#fts) return;
    const rowid = this.#rowidOf(id);
    if (rowid === null) return;
    this.#sql.exec(`DELETE FROM concept_fts WHERE rowid = ?`, rowid);
    this.#sql.exec(
      `INSERT INTO concept_fts (rowid, title, body, tags) VALUES (?, ?, ?, ?)`,
      rowid,
      title,
      body,
      tags.join(" "),
    );
  }

  #rowidOf(id: string): number | null {
    const rows = this.#sql
      .exec<{ rowid: number }>(`SELECT rowid FROM concept WHERE id = ?`, id)
      .toArray();
    return rows.length > 0 ? Number(rows[0].rowid) : null;
  }

  // -------------------------------------------------------------- embeddings

  #setEmbeddings(status: EmbeddingsMeta): void {
    this.#metaSet("embeddings", status);
  }

  /** Current embeddings availability from meta (defaults to "unavailable"). */
  #embeddingsMeta(): EmbeddingsMeta {
    const v = this.#metaGet("embeddings");
    return v === "ready" || v === "rate-limited" ? v : "unavailable";
  }

  /**
   * True when the vault has hit its rolling-hour embed cap and the NEXT call
   * must be skipped. Prunes events outside the window first, then counts.
   * Deterministic given `now`; called immediately before any AI.run embed.
   */
  #embedRateLimited(now: number): boolean {
    const cutoff = now - EMBED_RATE_WINDOW_MS;
    this.#sql.exec(`DELETE FROM embed_event WHERE at <= ?`, cutoff);
    const timestamps = this.#sql
      .exec<{ at: number }>(`SELECT at FROM embed_event`)
      .toArray()
      .map((r) => Number(r.at));
    return isEmbedRateLimited(timestamps, now, EMBED_RATE_WINDOW_MS, EMBED_RATE_LIMIT_PER_HOUR);
  }

  /** Record one embedding-model call against the rolling window. */
  #recordEmbedCall(now: number): void {
    this.#sql.exec(`INSERT INTO embed_event (at) VALUES (?)`, now);
  }

  async #tryEmbed(id: string, text: string, hash: string): Promise<void> {
    if (!this.#env.AI) {
      this.#setEmbeddings("unavailable");
      return;
    }
    // Over the per-vault rolling-hour cap: skip the embed, degrade to
    // keyword-only. The write proceeds; the concept re-embeds on its next
    // hash change once the window clears.
    if (this.#embedRateLimited(Date.now())) {
      this.#setEmbeddings("rate-limited");
      return;
    }
    try {
      this.#recordEmbedCall(Date.now());
      const result = (await this.#env.AI.run(EMBEDDING_MODEL, { text: [text] })) as {
        data?: number[][];
      };
      const vector = result?.data?.[0];
      if (!Array.isArray(vector) || vector.length === 0) throw new Error("no embedding returned");
      const packed = packVector(Float32Array.from(vector));
      const blob = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength);
      // Only for the content it was computed from: a newer write may have
      // changed the concept while this request was in flight (its own embed
      // stores the current vector).
      const current = this.#sql.exec<{ hash: string }>(`SELECT hash FROM concept WHERE id = ?`, id).toArray()[0];
      if (current?.hash !== hash) return;
      this.#sql.exec(
        `INSERT INTO embedding (concept_id, vector, hash) VALUES (?, ?, ?)
         ON CONFLICT(concept_id) DO UPDATE SET vector = excluded.vector, hash = excluded.hash`,
        id,
        blob,
        hash,
      );
      this.#setEmbeddings("ready");
    } catch {
      // Degrade to keyword-only; never fail the write.
      this.#setEmbeddings("unavailable");
    }
  }

  /** `memo` is request-local (createTask passes one so a call embeds its query once). */
  async #embedQuery(query: string, memo?: Map<string, Float32Array | null>): Promise<Float32Array | null> {
    if (memo?.has(query)) return memo.get(query) ?? null;
    const vec = await this.#embedQueryUncached(query);
    memo?.set(query, vec);
    return vec;
  }

  async #embedQueryUncached(query: string): Promise<Float32Array | null> {
    // No AI binding, or embeddings hard-degraded to unavailable → keyword-only.
    if (!this.#env.AI || this.#metaGet("embeddings") === "unavailable") return null;
    // Over the cap: skip the query embed too (query embeds count against the
    // same rolling window), degrade to keyword-only, recover when it clears.
    if (this.#embedRateLimited(Date.now())) {
      this.#setEmbeddings("rate-limited");
      return null;
    }
    try {
      this.#recordEmbedCall(Date.now());
      const result = (await this.#env.AI.run(EMBEDDING_MODEL, { text: [query] })) as {
        data?: number[][];
      };
      const vector = result?.data?.[0];
      if (!Array.isArray(vector) || vector.length === 0) return null;
      // A successful query embed clears a prior rate-limited flag.
      if (this.#metaGet("embeddings") === "rate-limited") this.#setEmbeddings("ready");
      return Float32Array.from(vector);
    } catch {
      this.#setEmbeddings("unavailable");
      return null;
    }
  }

  // ------------------------------------------------------------------- reads

  /**
   * One concept + its neighbors. With `accessedBy` the read is recorded as an
   * access (SPEC.md "Last accessed") AFTER the result is built, so the result
   * carries the access before this one. Without it (public reads) nothing is
   * recorded. With `decisions` a task also carries the decisions it inherits
   * (SPEC.md "Decision flow"; get_concept asks, the REST concept routes don't).
   */
  getConcept(
    id: string,
    opts: { accessedBy?: string; decisions?: boolean } = {},
  ): { concept: (WireConcept & { neighbors: WireNeighbor[] } & Partial<TaskDecisionFields>) | null } {
    const row = this.#getRow(id);
    if (!row) return { concept: null };
    const neighbors = bfsRelated(this.#edges(), id, { depth: 1 }, (nid) => this.#getMeta(nid)).map(
      (node) => {
        const edge = node.via[node.via.length - 1];
        return {
          ...compactMeta(node.concept),
          relation: edge?.relation ?? "related_to",
          direction: (edge ? (edge.from === id ? "out" : "in") : "out") as "out" | "in",
        };
      },
    );
    const concept = {
      ...this.#rowToWire(row),
      neighbors,
      ...(opts.decisions && row.type === "task" ? this.#taskDecisions(id) : {}),
    };
    if (opts.accessedBy !== undefined) this.recordAccess([id], opts.accessedBy);
    return { concept };
  }

  /**
   * Record an access to these concepts (SPEC.md "Last accessed"). Unknown ids
   * are skipped; one concept bumps at most once per ACCESS_THROTTLE_MS per
   * accessor (in-memory throttle + the conditional ACCESS_UPSERT_SQL).
   */
  recordAccess(ids: Iterable<string>, by: string | undefined, now: Date = new Date()): void {
    const accessor = normalizeAccessor(by);
    const known = accessIds(ids).filter(
      (id) => this.#sql.exec(`SELECT 1 FROM concept WHERE id = ?`, id).toArray().length > 0,
    );
    const due = this.#accessThrottle.take(known, accessor, now.getTime());
    for (const id of due) this.#sql.exec(ACCESS_UPSERT_SQL, ...accessUpsertParams(id, now, accessor));
  }

  /** Every concept's last access, for bulk reads (one query instead of one per row). */
  #accessMap(): Map<string, { at: string; by: string }> {
    const map = new Map<string, { at: string; by: string }>();
    for (const r of this.#sql
      .exec<{ id: string; at: string; by: string }>(`SELECT id, at, by FROM concept_access`)
      .toArray()) {
      map.set(r.id, { at: r.at, by: r.by });
    }
    return map;
  }

  list(filter: ListArgs = {}): {
    count: number;
    concepts: ReturnType<typeof compactMeta>[];
  } {
    const cutoff =
      filter.notAccessedSince !== undefined ? parseNotAccessedSince(filter.notAccessedSince) : undefined;
    const rows = this.#sql.exec<ConceptRow>(`SELECT * FROM concept ORDER BY id`).toArray();
    const access = this.#accessMap();
    const concepts = rows
      .map((r) => this.#rowToMeta(r, access))
      .filter((m) => {
        if (filter.product && m.product !== filter.product) return false;
        if (filter.type && m.type !== filter.type) return false;
        if (filter.tag && !m.tags.includes(filter.tag)) return false;
        if (cutoff !== undefined && !isNotAccessedSince(m, cutoff)) return false;
        if (filter.hideDone && isDoneTask(m)) return false;
        if (filter.taskStatus && (m.type !== "task" || (m.taskStatus ?? "open") !== filter.taskStatus)) return false;
        return true;
      })
      .map(compactMeta);
    return { count: concepts.length, concepts };
  }

  // -------------------------------------------------------------------- tasks

  /** Task-type concepts, oldest-first (createdAt then id). A task with no
   * task_status is treated as "open". Optionally filtered by status / part_of domain.
   * Each `taken` task carries a computed `staleClaim` flag (claim past the TTL). */
  listTasks(filter: { taskStatus?: TaskStatus; state?: string; domain?: string; includeDone?: boolean } = {}): {
    count: number;
    tasks: (ReturnType<typeof compactMeta> & { staleClaim?: boolean; decisionCount?: number; newDecisionCount?: number })[];
    workflow: TaskWorkflow;
  } {
    const now = Date.now();
    // Only the metadata columns (never body, relations or hash), and only the
    // rows of the asked status: the dashboard asks every vault for its taken
    // tasks, which must not read every done task's body to find them.
    // No status asked: open and taken only, unless includeDone (SPEC.md "Done tasks are hidden").
    // A workflow `state` filter names its own bucket, so it reads every status.
    const status =
      filter.taskStatus === undefined
        ? filter.includeDone === true || filter.state !== undefined
          ? { sql: "", args: [] as string[] }
          : { sql: " AND (task_status IS NULL OR task_status <> 'done')", args: [] as string[] }
        : filter.taskStatus === "open"
          ? { sql: " AND (task_status IS NULL OR task_status = 'open')", args: [] as string[] }
          : { sql: " AND task_status = ?", args: [filter.taskStatus] };
    const rows = this.#sql
      .exec<ConceptRow>(`SELECT ${TASK_META_COLUMNS} FROM concept WHERE type = 'task'${status.sql}`, ...status.args)
      .toArray();
    let domainOf: ((id: string) => string[]) | null = null;
    if (filter.domain) {
      const edges = this.#edges();
      domainOf = (id) => edges.filter((e) => e.from === id && e.relation === "part_of").map((e) => e.to);
    }
    const access = this.#accessMap();
    const tasks = rows
      .map((r) => this.#rowToMeta(r, access))
      .filter((m) => !(filter.domain && domainOf && !domainOf(m.id).includes(filter.domain)))
      .filter((m) => !filter.state || m.state === filter.state)
      .sort(
        (a, b) =>
          (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id),
      )
      .map((m) => {
        const compact = compactMeta(m);
        const stale =
          m.taskStatus === "taken" && isClaimStale(m.takenAt, m.lane, now, CLAIM_TTL_MS);
        return stale ? { ...compact, staleClaim: true } : compact;
      });
    // Decision flow counts (SPEC.md "Decision flow"), present when non-zero.
    const counts = this.#taskDecisionCounts(tasks.map((t) => t.id));
    const withCounts = tasks.map((t) => {
      const c = counts.get(t.id);
      if (!c) return t;
      return { ...t, decisionCount: c.count, ...(c.fresh > 0 ? { newDecisionCount: c.fresh } : {}) };
    });
    return { count: withCounts.length, tasks: withCounts, workflow: this.taskWorkflow() };
  }

  /**
   * Is a row's claim stale (engine isClaimStale): its heartbeat, the later of
   * taken_at and its lane's updatedAt, is past the TTL or missing.
   */
  #claimStale(row: ConceptRow, now: number): boolean {
    return isClaimStale(row.taken_at ?? undefined, this.#rowToMeta(row).lane, now, CLAIM_TTL_MS);
  }

  /**
   * Atomically claim a task (DO storage is single-threaded, so this
   * read-modify-write is race-free). With no id, claims THE next open task
   * (oldest open by createdAt then id). Returns the task plus a get_context-grade
   * bundle for its part_of domain + realizes / governed_by neighbors.
   */
  async takeTask(args: { id?: string; takenBy?: string; actor?: string } = {}): Promise<{
    task: ReturnType<typeof compactMeta> & { createdAt?: string; updatedAt?: string };
    body: string;
    context: {
      markdown: string;
      included: string[];
      truncated: boolean;
      approxTokens: number;
    };
  } & TaskDecisionFields> {
    const now = Date.now();
    let row: ConceptRow | null;
    if (args.id) {
      row = this.#getRow(args.id);
      if (!row) throw new NotFoundError(`no task with id "${args.id}"`);
      if (row.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
      const status = (row.task_status as TaskStatus | null) ?? "open";
      // Open is always claimable; a `taken` task past the claim TTL is a stale
      // claim (holder likely crashed) and may be reclaimed. `done` never is.
      const stale = status === "taken" && this.#claimStale(row, now);
      if (status !== "open" && !stale) {
        throw new Error(`task "${args.id}" is already ${status}` + (row.taken_by ? ` (by ${row.taken_by})` : ""));
      }
    } else {
      // Next claimable task: oldest by createdAt then id, where claimable =
      // open OR a `taken` claim older than the TTL (stale — reclaimable).
      const claimable = this.#sql
        .exec<ConceptRow>(`SELECT * FROM concept WHERE type = 'task'`)
        .toArray()
        .filter((r) => {
          const status = (r.task_status as TaskStatus | null) ?? "open";
          if (status === "open") return true;
          return status === "taken" && this.#claimStale(r, now);
        })
        .sort(
          (a, b) =>
            (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id),
        );
      if (claimable.length === 0) throw new Error("no open tasks to take");
      row = claimable[0];
    }

    const takenBy = args.takenBy?.trim() || "an agent";
    const takenAt = new Date().toISOString();
    const target = row;
    // "New since" for this take is measured from the previous claim or
    // acknowledgement (a reclaimed stale claim, a re-take); a first take has none.
    const priorMark = decisionsMark(
      { taskStatus: target.task_status ?? "open", ...(target.taken_at ? { takenAt: target.taken_at } : {}) },
      this.#decisionAck(target.id)?.at,
    );
    this.#atomic(() => {
      const before = this.#taskState(target.id);
      this.#sql.exec(
        // A take puts the task in its bucket's first state (the stored state is cleared).
        `UPDATE concept SET task_status = 'taken', workflow_state = NULL, taken_by = ?, taken_at = ?, done_at = NULL, updated_at = ? WHERE id = ?`,
        takenBy,
        takenAt,
        takenAt,
        target.id,
      );
      this.#recordTaskDiff(before, this.#taskState(target.id), takenAt, actorOpt(args.actor));
    });

    const claimed = this.#getRow(row.id);
    if (!claimed) throw new Error(`failed to claim task: ${row.id}`);

    // Assemble a briefing: the task itself + its part_of domain + the concepts
    // it realizes / is governed_by (their neighbors expand one hop).
    const seedIds = [claimed.id];
    const relations = JSON.parse(claimed.relations_json) as Record<string, string[]>;
    for (const rel of ["part_of", "realizes", "governed_by"]) {
      for (const target of relations[rel] ?? []) seedIds.push(target);
    }
    // The Decisions section counts against the briefing's 4000-token budget.
    const decisions = this.#taskDecisions(claimed.id, { mark: priorMark });
    const fit = fitDecisionsSections(
      [{ flow: { decisions: decisions.decisions, total: decisions.decisionsTotal } }],
      (cid) => this.#getRow(cid)?.title,
      4000,
    );
    const assembled = this.#assemble(seedIds, 1, fit.remaining);
    const markdown = withDecisionsSection(assembled.markdown, fit.section);
    const context = {
      ...assembled,
      markdown,
      truncated: assembled.truncated || fit.truncated,
      approxTokens: Math.ceil(markdown.length / 4),
    };

    const meta = this.#rowToMeta(claimed);
    // The claimed task and its briefing count as accessed by the claimer,
    // recorded after the result is read (like getConcept).
    this.recordAccess([claimed.id, ...context.included], takenBy);
    return {
      task: {
        ...compactMeta(meta),
        ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
        ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      },
      body: claimed.body,
      context,
      ...decisions,
    };
  }

  /** Mark a task done: set task_status=done + done_at, append the outcome to the body. */
  async completeTask(args: { id: string; outcome: string; actor?: string }): Promise<{
    task: ReturnType<typeof compactMeta> & { createdAt?: string; updatedAt?: string };
    reminder: string;
  } & DecisionNudge> {
    const outcome = args.outcome?.trim();
    // The new body derives from the stored one, and hashing it is async: hash,
    // then re-read and write synchronously only if the row is still the one
    // the body came from (else start over), so an edit, claim or lane write
    // that lands during the hash is never overwritten.
    for (let attempt = 0; ; attempt++) {
      const row = this.#getRow(args.id);
      if (!row) throw new NotFoundError(`no task with id "${args.id}"`);
      if (row.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
      if (!outcome) throw new Error("complete_task requires a non-empty `outcome`");
      const base = row.body.endsWith("\n") ? row.body.replace(/\n+$/, "\n") : `${row.body}\n`;
      const body = `${base}\n## Outcome\n\n${outcome}\n`;
      const hash = await sha256Hex(`${row.title}\n\n${body}`);
      const now = this.#getRow(args.id);
      // Same row, compared whole (a same-millisecond write that changed only
      // the type must not slip through), and still a task at commit time.
      const unchanged = now !== null && JSON.stringify(now) === JSON.stringify(row);
      if (now !== null && now.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
      if (!unchanged) {
        if (attempt < 5) continue;
        throw new ConflictError(`task "${args.id}" kept changing while completing it; try again`);
      }
      // Only what completing changes; every other field is the stored one.
      this.#writeConcept(row.id, row.title, body, hash, {
        id: row.id,
        title: row.title,
        body,
        taskStatus: "done",
        doneAt: new Date().toISOString(),
      }, {}, actorOpt(args.actor));
      const prev = this.#sql
        .exec<{ hash: string }>(`SELECT hash FROM embedding WHERE concept_id = ?`, row.id)
        .toArray();
      if (prev.length === 0 || prev[0].hash !== hash) {
        await this.#tryEmbed(row.id, `${row.title}\n\n${body}`, hash);
      }
      break;
    }
    const saved = this.#getRow(args.id);
    if (!saved) throw new Error(`failed to complete task: ${args.id}`);
    const meta = this.#rowToMeta(saved);
    return {
      task: {
        ...compactMeta(meta),
        ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
        ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      },
      reminder: TASK_COMPLETE_REMINDER,
      ...this.#outcomeDecisionNudge(saved.id, outcome ?? ""),
    };
  }

  // ----------------------------------------------------------- decision flow

  /** Every concept's decision-flow fields, in one query (SPEC.md "Decision flow"). Runs on every board poll, so typed fields stay in SQLite. */
  #flowMetas(): Map<string, DecisionFlowConcept> {
    const map = new Map<string, DecisionFlowConcept>();
    const rows = this.#sql
      .exec<{
        id: string;
        title: string;
        type: string;
        status: string;
        task_status: string | null;
        taken_at: string | null;
        created_at: string | null;
        updated_at: string | null;
        pending_request: number;
      }>(
        `SELECT id, title, type, status, task_status, taken_at, created_at, updated_at,
                ${IS_PENDING_REQUEST} AS pending_request FROM concept`,
      )
      .toArray();
    for (const r of rows) {
      map.set(r.id, {
        id: r.id,
        title: r.title,
        type: r.pending_request ? PENDING_DECISION_TYPE : r.type,
        status: r.status,
        ...(r.type === "task" ? { taskStatus: r.task_status ?? "open" } : {}),
        ...(r.taken_at ? { takenAt: r.taken_at } : {}),
        ...(r.created_at ? { createdAt: r.created_at } : {}),
        ...(r.updated_at ? { updatedAt: r.updated_at } : {}),
      });
    }
    return map;
  }

  #decisionGraph(metas: Map<string, DecisionFlowConcept> = this.#flowMetas()): DecisionGraph {
    return new DecisionGraph(this.#edges(), (id) => metas.get(id));
  }

  /** A task's last decision acknowledgement. */
  #decisionAck(task: string): { at: string; by: string } | undefined {
    return this.#sql
      .exec<{ at: string; by: string }>(`SELECT at, by FROM decision_ack WHERE task = ?`, task)
      .toArray()[0];
  }

  /**
   * A task's inherited decisions with the ones new since its mark flagged.
   * `markOverride` replaces the stored mark (take_task measures from the
   * claim before its own).
   */
  #taskDecisions(
    id: string,
    markOverride?: { mark: string | undefined },
    graph?: DecisionGraph,
    metas?: Map<string, DecisionFlowConcept>,
  ): TaskDecisionFields {
    const allMetas = metas ?? this.#flowMetas();
    const g = graph ?? this.#decisionGraph(allMetas);
    const meta = allMetas.get(id);
    const ack = this.#decisionAck(id);
    const mark = markOverride ? markOverride.mark : meta ? decisionsMark(meta, ack?.at) : undefined;
    // Mark the whole list, then cap: a new decision never falls outside the cap.
    const flow = g.inherited(id, Number.POSITIVE_INFINITY);
    const delivered = mark !== undefined ? this.#deliveries(id, mark) : undefined;
    const marked = markNewDecisions(flow.decisions, mark, delivered);
    return {
      decisions: capDecisions(marked.decisions),
      decisionsTotal: flow.total,
      decisionsSince: marked.since,
      ...(ack ? { decisionsAckedAt: ack.at } : {}),
    };
  }

  /** The `decision` events delivered to one task after `mark`, latest per decision. */
  #deliveries(task: string, mark: string): Map<string, string> {
    const rows = this.#sql
      .exec<{ at: string; data: string | null }>(
        `SELECT at, data FROM task_event WHERE task = ? AND kind = 'decision' AND at > ?`,
        task,
        mark,
      )
      .toArray();
    return latestDeliveries(rows.map((r) => ({ at: r.at, ...decisionEventData(r.data) })));
  }

  /** GET .../tasks/:id/decisions: a task's inherited decisions. Unknown ⇒ 404, not a task ⇒ 400. */
  taskDecisions(args: { id: string }): { task: string } & TaskDecisionFields {
    const row = this.#getRow(args.id);
    if (!row) throw new NotFoundError(`no task with id "${args.id}"`);
    if (row.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
    return { task: row.id, ...this.#taskDecisions(row.id) };
  }

  /**
   * ack_decisions: record that the task's decisions have been read. Returns
   * the ids that were new. Unknown ⇒ 404, not a task ⇒ 400.
   */
  ackDecisions(args: { id: string; by?: string }): { task: string; ackedAt: string; acked: string[] } {
    const row = this.#getRow(args.id);
    if (!row) throw new NotFoundError(`no task with id "${args.id}"`);
    if (row.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
    const { decisionsSince } = this.#taskDecisions(row.id);
    // Marks compare strictly (`at > mark`): a write in the same millisecond as the ack counts as read.
    const ackedAt = new Date().toISOString();
    this.#sql.exec(
      `INSERT INTO decision_ack (task, at, by) VALUES (?, ?, ?)
       ON CONFLICT(task) DO UPDATE SET at = excluded.at, by = excluded.by`,
      row.id,
      ackedAt,
      normalizeAccessor(args.by),
    );
    return { task: row.id, ackedAt, acked: decisionsSince };
  }

  // --------------------------------------------- decision inbox (SPEC-CLOUD)

  /**
   * The pending requests changed: the D1 index is out of date until an update
   * that started after this has gone through. Part of the write's own
   * transaction, so a restart can't lose it. A new marker each time, so an
   * update never clears the marker of a write that came while it was out.
   */
  #markInbox(): void {
    this.#metaSet("inbox_behind", crypto.randomUUID());
    this.#inboxMarked = true;
  }

  /**
   * Bring the inbox index in D1 up to date if it is behind (`inbox_behind`) or
   * was never written (no `inbox_pending`, the ids last published), tell open
   * inboxes and notify devices of new asks. Runs after every call, before an
   * inbox connects and on the alarm. After a failure it waits longer each time,
   * unless the requests changed again. Never fails the call it follows.
   */
  #syncInbox(): Promise<void> {
    const mark = this.#metaGet("inbox_behind");
    if (mark === null && this.#metaGet("inbox_pending") !== null) return Promise.resolve();
    const failed = this.#inboxFailed();
    if (failed && failed.mark === mark && Date.now() < failed.retryAt) return Promise.resolve();
    this.#inboxTail = this.#inboxTail
      .then(() => this.#publishInbox())
      .catch((err: unknown) => console.error("[inbox] update failed:", err));
    return this.#inboxTail;
  }

  /** The last inbox update, if it failed: for which marker, how many failed in a row, when to try again, and the ids open inboxes were told of. */
  #inboxFailed(): { mark: string; tries: number; retryAt: number; told: string } | null {
    return JSON.parse(this.#metaGet("inbox_failed") ?? "null");
  }

  /** Oldest first. For a pending request, `at` is when it was asked. */
  #pendingRequests(): { id: string; askedAt: string }[] {
    return this.#sql
      .exec<{ id: string; askedAt: string }>(`SELECT id, at AS askedAt FROM ${REQUESTS} WHERE NOT answered ORDER BY ${REQUEST_ORDER}`)
      .toArray();
  }

  async #publishInbox(): Promise<void> {
    const db = this.#env.DB as unknown as InboxDb | undefined;
    const vaultId = this.#metaGet("vault_id");
    if (!db || !vaultId) return this.#setInboxAlarm(null);
    const stored = this.#metaGet("inbox_pending");
    let mark = this.#metaGet("inbox_behind");
    if (mark === null) {
      if (stored !== null) return; // the update before this one covered it
      this.#metaSet("inbox_behind", (mark = crypto.randomUUID()));
    }
    const known = stored === null ? null : (JSON.parse(stored) as string[]);
    const pending = this.#pendingRequests();
    const ids = JSON.stringify(pending.map((d) => d.id));
    const failed = this.#inboxFailed();
    try {
      await publishPending(db, vaultId, pending);
    } catch (err) {
      const tries = (failed?.tries ?? 0) + 1;
      const retryAt = Date.now() + Math.min(INBOX_RETRY_MAX_MS, INBOX_RETRY_MIN_MS * 2 ** (tries - 1));
      this.#metaSet("inbox_failed", JSON.stringify({ mark, tries, retryAt, told: ids }));
      // Open inboxes read a vault that spoke directly, so they needn't wait for
      // the index. Once per change: telling them of each retry would make them
      // refetch for as long as D1 is down.
      if (ids !== (failed?.told ?? stored)) this.#tellInboxes();
      await this.#setInboxAlarm(retryAt);
      throw err;
    }
    this.#metaDelete("inbox_failed");
    this.#metaSet("inbox_pending", ids);
    this.#sql.exec(`DELETE FROM meta WHERE key = 'inbox_behind' AND value = ?`, mark);
    if (failed || ids !== stored) this.#tellInboxes();
    // A write that came meanwhile keeps its own alarm.
    if (this.#metaGet("inbox_behind") === null) await this.#setInboxAlarm(null);
    const fresh = pending
      .filter((d) => !known?.includes(d.id) && Date.now() - Date.parse(d.askedAt) < PUSH_FRESH_MS)
      .flatMap((d) => (this.#getRow(d.id) ? [this.#requestById(d.id)] : []))
      .filter((d) => d.state === "pending");
    if (fresh.length === 0) return;
    this.#state.waitUntil(
      sendDecisionPush(db, this.#env, vaultId, fresh).catch((err: unknown) => console.error("[push] failed:", err)),
    );
  }

  /** When the alarm repairs the inbox index next; null = nothing to repair. */
  async #setInboxAlarm(at: number | null): Promise<void> {
    if (at === null && this.#metaGet("inbox_alarm") === null) return;
    if (at === null) this.#metaDelete("inbox_alarm");
    else this.#metaSet("inbox_alarm", String(at));
    await this.#armAlarm();
  }

  /** Accept an inbox's WebSocket. Hibernating: an idle open inbox costs no DO time. */
  #openLive(request: Request): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected a WebSocket" }, 426);
    const tag = (request.headers.get(LIVE_ACTOR_HEADER) ?? "unknown").slice(0, 256);
    const open = this.#state.getWebSockets(tag);
    for (const ws of open.slice(0, Math.max(0, open.length - LIVE_SOCKETS_PER_ACTOR + 1))) ws.close(1013, "too many inboxes open");
    const { 0: client, 1: server } = new WebSocketPair();
    this.#state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.#state.acceptWebSocket(server as never, [tag]);
    // D1 doesn't have this vault's requests yet: have the page ask the vault itself.
    if (this.#metaGet("inbox_behind") !== null) server.send("changed");
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  /** Say that the pending requests changed, and nothing about them: a reader may have lost access since connecting. */
  #tellInboxes(): void {
    for (const ws of this.#state.getWebSockets()) {
      try {
        ws.send("changed");
      } catch {
        /* closing */
      }
    }
  }

  /** Inboxes only listen; pings are answered without waking the DO. */
  webSocketMessage(): void {}

  webSocketClose(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      /* already closed */
    }
  }

  // ------------------------------------------------------ decision requests

  /** list_decisions. Filtered, counted and cut in SQLite: only the returned requests' fields are read. */
  listDecisions(filter: ListDecisionsInput = {}): ListDecisionsResult {
    const { state, since, askedBy, lane, limit } = normalizeDecisionFilter(filter);
    const conds: string[] = [];
    const binds: string[] = [];
    if (state !== undefined) conds.push(state === "answered" ? "answered" : "NOT answered");
    for (const [cond, value] of [["at > ?", since], ["asked_by = ?", askedBy], ["lane = ?", lane]] as const) {
      if (value === undefined) continue;
      conds.push(cond);
      binds.push(value);
    }
    const matching = `${REQUESTS} ${conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : ""}`;
    const total = this.#sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${matching}`, ...binds).one().n;
    const decisions = this.#sql
      .exec<{ id: string }>(`SELECT id FROM ${matching} ORDER BY ${REQUEST_ORDER} LIMIT ?`, ...binds, limit)
      .toArray()
      .map(({ id }) => this.#requestById(id));
    return { total, decisions };
  }

  /**
   * The vault's share of one person's inbox: its pending requests, oldest
   * first, with the ones they put off or hold (`hidden`) listed apart, so a
   * pile of those never crowds out the ones that wait.
   */
  inboxDecisions({ hidden }: { hidden: string[] }): { total: number; waiting: DecisionRequestView[]; hidden: DecisionRequestView[] } {
    const read = (among: "IN" | "NOT IN"): DecisionRequestView[] =>
      this.#sql
        .exec<{ id: string }>(
          `SELECT id FROM ${REQUESTS} WHERE NOT answered AND id ${among} (SELECT value FROM json_each(?)) ORDER BY ${REQUEST_ORDER} LIMIT ?`,
          JSON.stringify(hidden),
          DECISION_LIST_MAX_LIMIT,
        )
        .toArray()
        .map(({ id }) => this.#requestById(id));
    const { n } = this.#sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM ${REQUESTS} WHERE NOT answered AND id NOT IN (SELECT value FROM json_each(?))`, JSON.stringify(hidden))
      .one();
    return { total: n, waiting: read("NOT IN"), hidden: hidden.length > 0 ? read("IN") : [] };
  }

  /** The request this asker already filed for the same question, if any. */
  #repeatedAsk(ask: DecisionRequest): DecisionRequestView | undefined {
    const same = this.#sql
      .exec<{ id: string; ask_key: string | null; question: string }>(
        `SELECT id, ask_key, question FROM ${REQUESTS}
         WHERE asked_by = ? AND ${ask.key !== undefined ? "ask_key = ?" : `ask_key IS NULL AND ${MAY_BE_SAME_QUESTION}`} ORDER BY id`,
        ask.askedBy,
        ask.key ?? squashedQuestion(ask.question),
      )
      .toArray()
      .find((r) => isSameAsk({ askedBy: ask.askedBy, question: r.question, ...(r.ask_key !== null ? { key: r.ask_key } : {}) }, ask));
    return same && this.#requestById(same.id);
  }

  #requestById(id: string): DecisionRequestView {
    const row = this.#sql
      .exec<{ id: string; title: string; type: string; fields_json: string | null }>(
        `SELECT id, title, type, fields_json FROM concept WHERE id = ?`,
        id,
      )
      .toArray()[0];
    return requireDecisionRequest(id, row ? { ...row, fields: row.fields_json } : null);
  }

  /** get_decision; anything but a decision request ⇒ 404. */
  getDecision(args: { id: string }): { decision: DecisionRequestView; body: string } {
    const row = this.#getRow(args.id);
    return { decision: this.#requireRequest(args.id, row), body: row!.body };
  }

  #requireRequest(id: string, row: ConceptRow | null): DecisionRequestView {
    return requireDecisionRequest(id, row && { id: row.id, title: row.title, type: row.type, fields: row.fields_json });
  }

  /**
   * ask_decision: file a pending decision request, or return the one this
   * asker already filed for the same question. The awaits (hashing, link
   * suggestions) come first; the lookup, the orphan check and the insert are one synchronous section, so two asks at once can't both file it.
   */
  async askDecision(
    args: AskDecisionInput,
  ): Promise<{ decision: DecisionRequestView; existing: boolean; autoLinked?: { id: string; relation: string } }> {
    const askedBy = args.askedBy?.trim() || "an agent";
    const plan = planDecisionAsk(args, askedBy, new Date().toISOString(), crypto.randomUUID().replaceAll("-", "").slice(0, 16));
    const early = this.#repeatedAsk(plan.request);
    if (early) return { decision: early, existing: true };
    checkAskTargets(plan, (id) => this.#getRow(id)?.type);

    const { id, title, body } = plan;
    let relations = plan.relations;
    let autoLinked: { id: string; relation: string } | undefined;
    // What the orphan guard refuses for a new concept: linking to nothing.
    const unlinked = (): boolean =>
      !checkOrphanWrite(this.#orphanView(), { kind: "upsert", id, targets: linkTargetsOf(relations, body) }).ok;
    const refusal = (suggestions: LinkSuggestion[]): DecisionRequestError =>
      new DecisionRequestError("unlinked", orphanConflict({ ok: false, conflict: "unlinked", id }, suggestions).error, { suggestions });
    if (unlinked()) {
      const suggestions = await this.#linkSuggestions({ id, title, type: "decision", body });
      const pick = pickAutoLink(suggestions, this.taskGuardSettings());
      if (!pick) throw refusal(suggestions);
      autoLinked = { id: pick.id, relation: pick.relation };
      relations = { ...relations, [pick.relation]: [...(relations[pick.relation] ?? []), pick.id] };
    }
    const hash = await sha256Hex(`${title}\n\n${body}`);
    const outcome = this.#atomic((): { decision: DecisionRequestView; existing: boolean } => {
      const found = this.#repeatedAsk(plan.request);
      if (found) return { decision: found, existing: true };
      checkAskTargets(plan, (id) => this.#getRow(id)?.type);
      if (unlinked()) throw refusal([]); // its link target went meanwhile
      const inserted = this.#writeConceptNow(
        id,
        title,
        body,
        hash,
        { id, title, body, type: "decision", status: "draft", relations, fields: requestFields(plan.request) },
        { insertOnly: true, ownsRequest: true },
      );
      if (!inserted) throw new DecisionRequestError("conflict", `the id "${id}" is taken; ask again`);
      // Read here: it can be deleted by the time the embedding is done.
      return { decision: this.#requireRequest(id, this.#getRow(id)), existing: false };
    });
    if (outcome.existing) return outcome;
    await this.#tryEmbed(outcome.decision.id, `${title}\n\n${body}`, hash);
    return { ...outcome, ...(autoLinked ? { autoLinked } : {}) };
  }

  /**
   * answer_decision: record the answer and make the request an active
   * decision. `actor` is the authenticated caller, recorded on the
   * `decision_answered` event. The new body is hashed first, so the row is
   * re-read and written only if it is still the one the plan came from (as in
   * completeTask). The same answer again writes nothing; a different one ⇒ 409.
   */
  async answerDecision(args: AnswerDecisionInput & { actor?: string }): Promise<{ decision: DecisionRequestView }> {
    const by = args.by?.trim() || "an agent";
    for (let attempt = 0; attempt < 6; attempt++) {
      const row = this.#getRow(args.id);
      const current = this.#requireRequest(args.id, row);
      const request = decisionRequestOf(row!.type, row!.fields_json)!;
      const plan = planDecisionAnswer(
        { id: row!.id, title: row!.title, body: row!.body, request },
        args,
        by,
        new Date().toISOString(),
      );
      if (!plan) return { decision: current };
      const { title, body } = plan;
      const hash = await sha256Hex(`${title}\n\n${body}`);
      const written = this.#atomic(() => {
        if (JSON.stringify(this.#getRow(args.id)) !== JSON.stringify(row)) return null;
        const fields = { ...parseFieldsJson(row!.fields_json), ...requestFields(plan.request) };
        this.#writeConceptNow(
          args.id,
          title,
          body,
          hash,
          { id: args.id, title, body, status: "active", fields },
          { ownsRequest: true },
          { by, ...actorOpt(args.actor) },
        );
        return this.#requireRequest(args.id, this.#getRow(args.id));
      });
      if (!written) continue;
      await this.#tryEmbed(args.id, `${title}\n\n${body}`, hash);
      return { decision: written };
    }
    throw new DecisionRequestError("conflict", `decision request "${args.id}" kept changing while answering it; try again`);
  }

  /** Every task's decision counts for list_tasks / the board. */
  #taskDecisionCounts(taskIds: readonly string[]): Map<string, { count: number; fresh: number }> {
    const out = new Map<string, { count: number; fresh: number }>();
    if (taskIds.length === 0) return out;
    const metas = this.#flowMetas();
    const graph = this.#decisionGraph(metas);
    const acks = new Map(
      this.#sql
        .exec<{ task: string; at: string }>(`SELECT task, at FROM decision_ack`)
        .toArray()
        .map((r) => [r.task, r.at]),
    );
    const marks = new Map<string, string>();
    for (const id of taskIds) {
      const meta = metas.get(id);
      const mark = meta ? decisionsMark(meta, acks.get(id)) : undefined;
      if (mark !== undefined) marks.set(id, mark);
    }
    // One read of the deliveries after the earliest mark, split per task.
    const byTask = new Map<string, Array<{ at: string; concept?: string; change?: string }>>();
    const earliest = [...marks.values()].sort()[0];
    if (earliest !== undefined) {
      for (const r of this.#sql
        .exec<{ task: string; at: string; data: string | null }>(
          `SELECT task, at, data FROM task_event WHERE kind = 'decision' AND at > ?`,
          earliest,
        )
        .toArray()) {
        if (!marks.has(r.task)) continue;
        const list = byTask.get(r.task) ?? [];
        list.push({ at: r.at, ...decisionEventData(r.data) });
        byTask.set(r.task, list);
      }
    }
    for (const id of taskIds) {
      const flow = graph.inherited(id, Number.POSITIVE_INFINITY);
      if (flow.total === 0) continue;
      const mark = marks.get(id);
      const fresh = mark === undefined ? 0 : markNewDecisions(flow.decisions, mark, latestDeliveries(byTask.get(id) ?? [])).since.length;
      out.set(id, { count: flow.total, fresh });
    }
    return out;
  }

  /**
   * The upsert_concept nudge: a decision/constraint linked to no existing
   * concept (suggestedScopes), or any other concept linked to nothing in the
   * graph (suggestedLinks; SPEC.md "Orphan guard").
   */
  async #unlinkedDecisionNudge(row: ConceptRow): Promise<DecisionNudge> {
    if (!isDecisionType(row.type) && isOrphanExempt({ id: row.id, type: row.type, taskStatus: (row.task_status ?? undefined) as TaskStatus | undefined })) {
      return {};
    }
    const linked = this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM edge e JOIN concept c
           ON c.id = CASE WHEN e.from_id = ? THEN e.to_id ELSE e.from_id END
         WHERE (e.from_id = ? OR e.to_id = ?) AND c.id <> ?`,
        row.id,
        row.id,
        row.id,
        row.id,
      )
      .toArray()[0]?.n;
    if (Number(linked ?? 0) > 0) return {};
    if (!isDecisionType(row.type)) {
      let suggestedLinks: LinkSuggestion[] = [];
      try {
        // Keyword only: a nudge never spends the embedding budget.
        const { hits } = await this.search({ query: `${row.title}\n\n${row.body.slice(0, 400)}`, mode: "keyword", limit: 30 });
        const pool = hits.map((h) => this.#guardRecord(h.id)).filter((r): r is TaskGuardRecord => r !== null);
        suggestedLinks = rankLinkSuggestions({ id: row.id, title: row.title, type: row.type, body: row.body }, pool);
      } catch {
        /* suggestions are best-effort */
      }
      return { warning: orphanWarning(row.id, row.type, suggestedLinks), suggestedLinks };
    }
    let suggestedScopes: ScopeSuggestion[] = [];
    try {
      // Keyword only: a nudge never spends the embedding budget.
      const { hits } = await this.search({ query: `${row.title}\n\n${row.body.slice(0, 400)}`, mode: "keyword", limit: 20 });
      suggestedScopes = hits
        .filter((h) => h.id !== row.id && SCOPE_SUGGESTION_TYPES.includes(h.type))
        .slice(0, 3)
        .map((h) => ({ id: h.id, title: h.title, type: h.type }));
    } catch {
      /* suggestions are best-effort */
    }
    return { warning: unlinkedDecisionWarning(row.id, row.type, suggestedScopes), suggestedScopes };
  }

  /** The complete_task nudge: an outcome that reads like a decision. */
  #outcomeDecisionNudge(taskId: string, outcome: string): DecisionNudge {
    if (!DECISION_OUTCOME_RE.test(outcome)) return {};
    const metas = this.#flowMetas();
    const suggestedScopes = taskScopeSuggestions(this.#decisionGraph(metas), taskId, (id) => metas.get(id));
    return { warning: outcomeDecisionWarning(suggestedScopes), suggestedScopes };
  }

  /**
   * Atomically replace a concept's container of one type: drop its
   * `relation` (part_of by default) targets whose concept is of `type`, then
   * add `target` (or none). Every other relation, and every other target of
   * this one, is read from storage here, never from a client's cached graph,
   * so links added since the client last refreshed survive. Used by the
   * board's iteration picker and the burndown panel's milestone parent.
   *
   * `relation: "any"` (the epic board's re-parent) drops the containers of
   * `type` from part_of AND realizes and adds `target` as a part_of. With no
   * target it first checks the stored graph: when a container of `type` would
   * still be inherited (through a feature the concept realizes, say), it
   * refuses with a ConflictError naming it and writes nothing.
   */
  setMembership(args: {
    id: string;
    relation?: string;
    type: string;
    target: string | null;
  }): { concept: WireConcept } {
    return this.#atomic(() => this.#setMembershipNow(args));
  }

  #setMembershipNow(args: {
    id: string;
    relation?: string;
    type: string;
    target: string | null;
  }): { concept: WireConcept } {
    const relation = args.relation ?? "part_of";
    if (relation !== "part_of" && relation !== "realizes" && relation !== "any") {
      throw new Error(`membership relation must be part_of, realizes or any, not "${relation}"`);
    }
    const row = this.#getRow(args.id);
    if (!row) throw new NotFoundError(`no concept with id "${args.id}"`);
    if (args.target) {
      const target = this.#getRow(args.target);
      if (!target) throw new NotFoundError(`no concept with id "${args.target}"`);
      if (target.type !== args.type) {
        throw new Error(`concept "${args.target}" is a ${target.type}, not a ${args.type}`);
      }
      if (args.target === args.id) throw new Error("a concept cannot be its own container");
    }
    // Read-modify-write with NO await from the read to the write: a DO runs
    // one synchronous section at a time, so no other request (an agent's
    // link_concepts, another upsert) can interleave and have its change
    // overwritten. Title and body are unchanged, so the stored content hash,
    // FTS row and embedding stay valid: only relations, edges and history move.
    const relations = JSON.parse(row.relations_json) as Record<string, string[]>;
    const typeOf = new Map<string, string | undefined>();
    const isType = (t: string): boolean => {
      if (!typeOf.has(t)) typeOf.set(t, this.#getRow(t)?.type);
      return typeOf.get(t) === args.type;
    };
    const cleared = relation === "any" ? MEMBERSHIP_RELATIONS : [relation];
    if (relation === "any" && !args.target) {
      // Would a container of `type` remain once the direct ones are gone?
      const edges = this.#edges().filter(
        (e) => !(e.from === row.id && cleared.includes(e.relation) && isType(e.to)),
      );
      const inherited = nearestContainer(row.id, edges, isType);
      if (inherited) {
        const title = this.#getRow(inherited)?.title ?? inherited;
        throw new ConflictError(
          `"${row.title}" is still in ${args.type} "${title}" (${inherited}) through another link; unlink that to remove it`,
        );
      }
    }
    const added = relation === "any" ? "part_of" : relation;
    for (const rel of cleared) {
      const kept = (relations[rel] ?? []).filter((t) => !isType(t));
      if (rel === added && args.target && !kept.includes(args.target)) kept.push(args.target);
      if (kept.length > 0) relations[rel] = kept;
      else delete relations[rel];
    }
    // The orphan invariant: dropping a container may not leave anything unlinked.
    this.#assertOrphanWrite({ kind: "upsert", id: row.id, targets: linkTargetsOf(relations, row.body) });
    const before = this.#taskState(row.id);
    const at = new Date().toISOString();
    this.#sql.exec(
      `UPDATE concept SET relations_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(relations),
      at,
      row.id,
    );
    this.#rebuildEdges(row.id, relations, row.body);
    this.#recordTaskDiff(before, this.#taskState(row.id), at);
    const saved = this.#getRow(row.id);
    if (!saved) throw new Error(`failed to update concept: ${row.id}`);
    return { concept: this.#rowToWire(saved) };
  }

  // ---------------------------------------------------------- task workflow

  /** Parsed `task_workflow` meta, cached until the next configure (read on every task row). */
  #workflowCache: TaskWorkflow | null = null;

  /** The vault's task workflow (meta `task_workflow`; absent or invalid = open/taken/done). */
  taskWorkflow(): TaskWorkflow {
    if (this.#workflowCache) return this.#workflowCache;
    let raw: unknown = null;
    try {
      raw = JSON.parse(this.#metaGet("task_workflow") ?? "null");
    } catch {
      raw = null;
    }
    this.#workflowCache = workflowOrDefault(raw);
    return this.#workflowCache;
  }

  /** GET .../task-workflow: the workflow and whether it is the default. */
  taskWorkflowResult(): { workflow: TaskWorkflow; isDefault: boolean } {
    const workflow = this.taskWorkflow();
    return { workflow, isDefault: isDefaultWorkflow(workflow) };
  }

  /**
   * PUT .../task-workflow: replace the workflow (validated; WorkflowConfigError
   * ⇒ 400 with fieldErrors), or with null go back to the default. Tasks keep
   * their stored state; one the new workflow lacks reads as its bucket's first.
   */
  configureTaskWorkflow(raw: unknown): { workflow: TaskWorkflow; isDefault: boolean } {
    if (raw === null || raw === undefined) {
      this.#metaDelete("task_workflow");
    } else {
      this.#metaSet("task_workflow", JSON.stringify(parseWorkflow(raw)));
    }
    this.#workflowCache = null;
    return this.taskWorkflowResult();
  }

  /**
   * transition_task (SPEC.md "Task workflows"): move a task to another state
   * of the vault's workflow. The move is checked (TransitionError ⇒ 409 with
   * the allowed list), the state's bucket becomes taskStatus (entering taken
   * records takenBy/takenAt and clears doneAt, entering done records doneAt,
   * entering open clears all three), and the `transition`
   * event carries `by` (advisory), `note` and `actor` (the authenticated
   * caller, set by the route, never from a body). One synchronous section: the row read is
   * the row written. Body unchanged, so no re-embed.
   */
  transitionTask(args: { id: string; to: string; note?: string; by?: string; actor?: string }): {
    task: WireConcept;
    from: string;
    to: string;
  } {
    return this.#atomic(() => {
      const row = this.#getRow(args.id);
      if (!row) throw new NotFoundError(`no task with id "${args.id}"`);
      if (row.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
      const meta = this.#rowToMeta(row);
      const wf = this.taskWorkflow();
      const from = meta.state ?? effectiveTaskState(meta, wf);
      const target = checkTransition(wf, from, args.to);
      const by = args.by?.trim() || "an agent";
      const now = new Date().toISOString();
      const lifecycle = transitionLifecycle(target, meta.taskStatus ?? "open", by, now);
      const note = args.note?.trim();
      this.#writeConceptNow(
        row.id,
        row.title,
        row.body,
        row.hash,
        { id: row.id, title: row.title, body: row.body, state: target.id, ...lifecycle },
        {},
        { by, ...(note ? { note } : {}), ...actorOpt(args.actor) },
      );
      const saved = this.#getRow(row.id);
      if (!saved) throw new Error(`failed to move task: ${row.id}`);
      return { task: this.#rowToWire(saved), from, to: target.id };
    });
  }

  // ------------------------------------------------------- create_task guard

  /** The create_task guard settings (meta `task_guard` JSON), defaults filled in. */
  taskGuardSettings(): TaskGuardSettings {
    let raw: unknown = {};
    try {
      raw = JSON.parse(this.#metaGet("task_guard") ?? "{}");
    } catch {
      raw = {};
    }
    return normalizeTaskGuardSettings(raw);
  }

  configureTaskGuard(patch: Partial<TaskGuardSettings>): TaskGuardSettings {
    const next = patchTaskGuardSettings(this.taskGuardSettings(), patch ?? {});
    this.#metaSet("task_guard", JSON.stringify(next));
    return next;
  }

  /**
   * Test seam: awaited after a create_task commit's last await, right before
   * its `#atomic` section, so tests can interleave other writes there (the
   * commit must re-check, never act on what it read earlier).
   */
  beforeTaskCommit?: (op: "create" | "merge", id: string) => Promise<void>;

  /**
   * `create_task` through the engine guard (SPEC.md "create_task guard"),
   * shared by the remote MCP tool and REST POST .../tasks. A refusal is a
   * normal (200) result with `ok: false`; callers map it to isError / 409.
   * Each commit hashes first, then re-reads and writes inside one `#atomic`
   * section (row, FTS, edges and history in one transaction, no await).
   * `opts.actor` is the authenticated caller, recorded when `duplicateOf`
   * reopens a done task.
   */
  async createTask(req: CreateTaskRequest, opts: { actor?: string } = {}): Promise<CreateTaskOutcome<WireConcept>> {
    // Request-local: search and the cosine rescoring share one query embed.
    const memo = new Map<string, Float32Array | null>();
    const outcome = await runCreateTask<WireConcept>(
      req,
      {
        get: (id) => this.#guardRecord(id),
        isEmpty: () => this.#orphanView().conceptCount() === 0,
        search: async (query, limit, type) =>
          (await this.#searchWith({ query, limit, ...(type ? { type: type as ConceptType } : {}) }, memo)).hits.map((h) => ({ id: h.id })),
        cosine: (text, ids) => this.#cosineTo(text, ids, memo),
        checkFields: (fields, body) =>
          conceptWriteRefusal("task", this.#typeSchema("task"), fields, body, this.#fieldValidationContext()),
        commitCreate: async (base, fields, { unique }) => {
          const title = fields.title.trim();
          const body = fields.body.endsWith("\n") ? fields.body : `${fields.body}\n`;
          const hash = await sha256Hex(`${title}\n\n${body}`);
          await this.beforeTaskCommit?.("create", base);
          const committed = this.#atomic((): { id: string } | { existing: TaskGuardRecord } | { unlinked: true } => {
            const id = unique ? firstFreeTaskId(base, (x) => this.#getRow(x) !== null) : base;
            // The orphan invariant, re-checked in the same synchronous section
            // as the insert: a link target deleted since the guard checked
            // (during the hash / beforeTaskCommit awaits) must not leave the
            // new task an orphan. The engine turns this into the usual
            // `unlinked` refusal, with fresh suggestions.
            if (!this.#getRow(id)) {
              const verdict = checkOrphanWrite(this.#orphanView(), { kind: "upsert", id, targets: linkTargetsOf(fields.relations, body) });
              if (!verdict.ok) return { unlinked: true as const };
            }
            if (!this.#writeConceptNow(id, title, body, hash, { ...fields, id }, { insertOnly: true })) {
              return { existing: this.#guardRecord(id)! };
            }
            return { id };
          });
          if ("existing" in committed || "unlinked" in committed) return committed;
          await this.#embedIfChanged(committed.id);
          const row = this.#getRow(committed.id);
          if (!row) throw new Error(`failed to store task: ${committed.id}`);
          return { task: this.#rowToWire(row) };
        },
        commitMerge: async (id, plan) => {
          for (let attempt = 0; attempt < 8; attempt++) {
            const before = this.#getRow(id);
            if (!before || before.type !== "task") return null;
            const write = plan(this.#guardRecord(id)!);
            const body = write.body.endsWith("\n") ? write.body : `${write.body}\n`;
            const hash = await sha256Hex(`${write.title}\n\n${body}`);
            await this.beforeTaskCommit?.("merge", id);
            const result = this.#atomic((): "gone" | "changed" | "ok" => {
              const now = this.#getRow(id);
              if (!now || now.type !== "task") return "gone";
              // Apply only to the revision the plan read (else re-plan).
              if (JSON.stringify(now) !== JSON.stringify(before)) return "changed";
              this.#writeConceptNow(id, write.title, body, hash, {
                id,
                title: write.title,
                body,
                type: "task",
                tags: write.tags,
                codeAreas: write.codeAreas,
                relations: write.relations,
              });
              // Reopen in the same transaction, only from done (the plan read it just now).
              if (write.reopen) this.#reopenTaskNow({ id, ...actorOpt(opts.actor) });
              return "ok";
            });
            if (result === "gone") return null;
            if (result === "changed") continue;
            await this.#embedIfChanged(id);
            const row = this.#getRow(id);
            if (!row) return null;
            return { task: this.#rowToWire(row), reopened: write.reopen };
          }
          throw new ConflictError(`task "${id}" kept changing while a report was merged into it; retry`);
        },
        serialize: this.#createQueue,
      },
      { settings: this.taskGuardSettings(), workflow: this.taskWorkflow() },
    );
    // The orphan guard's escape hatch is logged (SPEC.md "Orphan guard").
    if (outcome.ok && outcome.unlinked) console.warn(`brainz: create_task forced an unlinked task: ${outcome.task.id}`);
    return outcome;
  }

  /**
   * create_task's check-and-commit, one at a time per vault (engine
   * TaskGuardHost.serialize). The DO is the only writer of its vault, so two
   * near-duplicates sent at once are refused `similar` like ones sent in
   * turn; the cost is that creates queue behind each other's search + embed.
   */
  #createQueue = createSerialQueue();

  /** Re-embed a stored concept when its content changed; failures never fail the write. */
  async #embedIfChanged(id: string): Promise<void> {
    const row = this.#getRow(id);
    if (!row) return;
    const prev = this.#sql
      .exec<{ hash: string }>(`SELECT hash FROM embedding WHERE concept_id = ?`, id)
      .toArray();
    if (prev.length === 0 || prev[0].hash !== row.hash) {
      await this.#tryEmbed(id, `${row.title}\n\n${row.body}`, row.hash);
    }
  }

  #guardRecord(id: string): TaskGuardRecord | null {
    const row = this.#getRow(id);
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      type: row.type,
      body: row.body,
      tags: JSON.parse(row.tags_json) as string[],
      codeAreas: JSON.parse(row.code_areas_json) as string[],
      relations: JSON.parse(row.relations_json) as Record<string, string[]>,
      ...(row.task_status ? { taskStatus: row.task_status as TaskStatus } : {}),
    };
  }

  /** Cosine of `text` against each id's stored embedding; null when embeddings are unavailable. */
  async #cosineTo(
    text: string,
    ids: string[],
    memo?: Map<string, Float32Array | null>,
  ): Promise<Map<string, number> | null> {
    if (ids.length === 0) return new Map();
    const vec = await this.#embedQuery(text, memo);
    if (!vec) return null;
    const out = new Map<string, number>();
    for (const id of ids) {
      const row = this.#sql
        .exec<{ vector: ArrayBuffer }>(`SELECT vector FROM embedding WHERE concept_id = ?`, id)
        .toArray()[0];
      if (row) out.set(id, cosineSim(vec, unpackVector(row.vector)));
    }
    return out;
  }

  /** Reopen a task: back to open, clear takenBy/takenAt (board "move to Open"). */
  reopenTask(args: { id: string; actor?: string }): {
    task: ReturnType<typeof compactMeta> & { createdAt?: string; updatedAt?: string };
  } {
    return this.#atomic(() => this.#reopenTaskNow(args));
  }

  #reopenTaskNow(args: { id: string; actor?: string }): {
    task: ReturnType<typeof compactMeta> & { createdAt?: string; updatedAt?: string };
  } {
    const row = this.#getRow(args.id);
    if (!row) throw new NotFoundError(`no task with id "${args.id}"`);
    if (row.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
    const now = new Date().toISOString();
    const before = this.#taskState(args.id);
    this.#sql.exec(
      `UPDATE concept SET task_status = 'open', workflow_state = NULL, taken_by = NULL, taken_at = NULL, done_at = NULL, updated_at = ? WHERE id = ?`,
      now,
      args.id,
    );
    this.#recordTaskDiff(before, this.#taskState(args.id), now, actorOpt(args.actor));
    const saved = this.#getRow(args.id);
    if (!saved) throw new Error(`failed to reopen task: ${args.id}`);
    const meta = this.#rowToMeta(saved);
    return {
      task: {
        ...compactMeta(meta),
        ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
        ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      },
    };
  }

  /** Assemble a context bundle for explicit seed ids (reuses engine assembleContext). */
  #assemble(
    seedIds: string[],
    depth: number,
    tokenBudget: number,
  ): { markdown: string; included: string[]; truncated: boolean; approxTokens: number } {
    const rows = this.#sql.exec<ConceptRow>(`SELECT * FROM concept`).toArray();
    const concepts = new Map<string, Concept>();
    const access = this.#accessMap();
    for (const row of rows) {
      concepts.set(row.id, {
        ...this.#rowToMeta(row, access),
        body: row.body,
        ...(row.fields_json ? { fields: parseFieldsJson(row.fields_json) } : {}),
      });
    }
    const bundle = assembleContext(
      seedIds,
      {
        edges: this.#edges(),
        getMeta: (id) => {
          const c = concepts.get(id);
          if (!c) return null;
          const { body: _body, ...meta } = c;
          return meta;
        },
        getConcept: (id) => concepts.get(id) ?? null,
      },
      { depth, tokenBudget },
    );
    return {
      markdown: bundle.markdown,
      included: bundle.included.map((c) => c.id),
      truncated: bundle.truncated,
      approxTokens: bundle.approxTokens,
    };
  }

  async search(opts: SearchArgs): Promise<{ hits: WireHit[] }> {
    return this.#searchWith(opts);
  }

  /** `memo` is a request-local query-vector cache (createTask passes one). */
  async #searchWith(opts: SearchArgs, memo?: Map<string, Float32Array | null>): Promise<{ hits: WireHit[] }> {
    const mode = opts.mode ?? "hybrid";
    const limit = opts.limit ?? 10;
    const fetchN = Math.max(limit * 3, 50);
    const query = opts.query ?? "";

    let hits: InternalHit[];
    if (mode === "keyword") {
      hits = this.#keywordSearch(query, fetchN, opts.type);
    } else {
      const semantic = await this.#semanticSearch(query, fetchN, memo, opts.type);
      if (semantic === null) {
        // Embeddings unavailable: hybrid/semantic silently fall back to keyword.
        hits = this.#keywordSearch(query, fetchN, opts.type);
      } else if (mode === "semantic") {
        hits = semantic;
      } else {
        hits = rrfFuse(this.#keywordSearch(query, fetchN, opts.type), semantic, (h) => h.meta.id).map(
          (e) => ({ ...e.item, score: e.score }),
        );
      }
    }

    const cutoff =
      opts.notAccessedSince !== undefined ? parseNotAccessedSince(opts.notAccessedSince) : undefined;
    const filtered = hits
      .filter((h) => {
        if (cutoff !== undefined && !isNotAccessedSince(h.meta, cutoff)) return false;
        if (opts.product && h.meta.product !== opts.product) return false;
        if (opts.type && h.meta.type !== opts.type) return false;
        if (opts.hideDone && isDoneTask(h.meta)) return false;
        if (opts.tags && opts.tags.length > 0) {
          const have = new Set(h.meta.tags);
          if (!opts.tags.every((t) => have.has(t))) return false;
        }
        return true;
      })
      .slice(0, limit);

    return {
      hits: filtered.map((h) => ({
        id: h.meta.id,
        title: h.meta.title,
        type: h.meta.type,
        score: h.score,
        snippet: h.snippet,
      })),
    };
  }

  /**
   * `type` filters inside the query (not after the top `limit`), so hits of
   * other types can't crowd the wanted ones out of the window.
   */
  #keywordSearch(query: string, limit: number, type?: string): InternalHit[] {
    const terms = tokenize(query);
    if (terms.length === 0) return [];
    if (this.#fts) {
      const ftsQuery = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
      try {
        const rows = (
          type
            ? this.#sql.exec<{ rowid: number; rank: number; snip: string | null }>(
                `SELECT concept_fts.rowid AS rowid, bm25(concept_fts) AS rank,
                        snippet(concept_fts, 1, '', '', '…', 16) AS snip
                 FROM concept_fts JOIN concept ON concept.rowid = concept_fts.rowid
                 WHERE concept_fts MATCH ? AND concept.type = ?
                 ORDER BY rank LIMIT ?`,
                ftsQuery,
                type,
                limit,
              )
            : this.#sql.exec<{ rowid: number; rank: number; snip: string | null }>(
                `SELECT rowid, bm25(concept_fts) AS rank,
                        snippet(concept_fts, 1, '', '', '…', 16) AS snip
                 FROM concept_fts WHERE concept_fts MATCH ?
                 ORDER BY rank LIMIT ?`,
                ftsQuery,
                limit,
              )
        ).toArray();
        const hits: InternalHit[] = [];
        for (const row of rows) {
          const crow = this.#sql
            .exec<ConceptRow>(`SELECT * FROM concept WHERE rowid = ?`, row.rowid)
            .toArray()[0];
          if (!crow) continue;
          hits.push({
            meta: this.#rowToMeta(crow),
            score: -Number(row.rank), // bm25: lower is better → negate
            snippet: row.snip?.trim() || makeSnippet(crow.body),
          });
        }
        return hits;
      } catch {
        // Fall through to the token scorer on any FTS error.
      }
    }
    const rows = (
      type
        ? this.#sql.exec<ConceptRow>(`SELECT * FROM concept WHERE type = ?`, type)
        : this.#sql.exec<ConceptRow>(`SELECT * FROM concept`)
    ).toArray();
    const scored: InternalHit[] = [];
    for (const row of rows) {
      const tags = JSON.parse(row.tags_json) as string[];
      const score = keywordScore(terms, { id: row.id, title: row.title, body: row.body, tags });
      if (score <= 0) continue;
      scored.push({
        meta: this.#rowToMeta(row),
        score,
        snippet: matchSnippet(row.body, terms),
      });
    }
    scored.sort((a, b) => b.score - a.score || a.meta.id.localeCompare(b.meta.id));
    return scored.slice(0, limit);
  }

  /** null → embeddings unavailable (caller falls back to keyword). */
  async #semanticSearch(
    query: string,
    limit: number,
    memo?: Map<string, Float32Array | null>,
    type?: string,
  ): Promise<InternalHit[] | null> {
    const queryVec = await this.#embedQuery(query, memo);
    if (!queryVec) return null;
    const rows = (
      type
        ? this.#sql.exec<{ concept_id: string; vector: ArrayBuffer }>(
            `SELECT embedding.concept_id AS concept_id, embedding.vector AS vector
             FROM embedding JOIN concept ON concept.id = embedding.concept_id WHERE concept.type = ?`,
            type,
          )
        : this.#sql.exec<{ concept_id: string; vector: ArrayBuffer }>(`SELECT concept_id, vector FROM embedding`)
    ).toArray();
    const scored: { id: string; score: number }[] = rows.map((row) => ({
      id: row.concept_id,
      score: cosineSim(queryVec, unpackVector(row.vector)),
    }));
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const hits: InternalHit[] = [];
    for (const { id, score } of scored.slice(0, limit)) {
      const row = this.#getRow(id);
      if (!row) continue;
      hits.push({ meta: this.#rowToMeta(row), score, snippet: makeSnippet(row.body) });
    }
    return hits;
  }

  related(args: RelatedArgs): { id: string; related: WireRelated[] } {
    if (!this.#getRow(args.id)) {
      throw new NotFoundError(
        `no concept with id "${args.id}" — use search_concepts or list_concepts to find valid ids`,
      );
    }
    const nodes = bfsRelated(
      this.#edges(),
      args.id,
      { depth: args.depth, limit: args.limit, relations: args.relations },
      (nid) => this.#getMeta(nid),
    );
    return {
      id: args.id,
      related: nodes.map((node) => ({
        ...compactMeta(node.concept),
        distance: node.distance,
        via: node.via.map((e) => ({ from: e.from, to: e.to, relation: e.relation })),
      })),
    };
  }

  /**
   * The graph payload. Done tasks and their edges are left out unless
   * `includeDone` (SPEC.md "Done tasks are hidden"); orphans are flagged from
   * the full graph, so a concept linked only to a done task isn't one.
   */
  graph(opts: { includeDone?: boolean } = {}): ReturnType<typeof buildGraphPayload> & { types: ConceptTypeEntry[] } {
    const access = this.#accessMap();
    const metas = this.#sql
      .exec<ConceptRow>(`SELECT * FROM concept ORDER BY id`)
      .toArray()
      .map((r) => this.#rowToMeta(r, access));
    const edges = this.#edges();
    // Carry the vault's type registry so the client renders custom types' chips/
    // colors and drives the semantic-zoom LOD + node sizing from vault weights.
    return { ...graphPayloadFor(metas, edges, opts.includeDone === true), types: this.#typeEntries() };
  }

  async context(args: ContextArgs): Promise<{
    markdown: string;
    included: ReturnType<typeof compactMeta>[];
    truncated: boolean;
    approxTokens: number;
  }> {
    if (!args.query && (!args.ids || args.ids.length === 0)) {
      throw new Error("context requires at least one of `query` or `ids`");
    }
    const seedIds = [...(args.ids ?? [])];
    if (args.query) {
      const { hits } = await this.search({ query: args.query, product: args.product, limit: 10, hideDone: args.hideDone });
      seedIds.push(...hits.map((h) => h.id));
    }

    // Preload the (vault-local, synchronous) graph and drive engine logic.
    const rows = this.#sql.exec<ConceptRow>(`SELECT * FROM concept`).toArray();
    const concepts = new Map<string, Concept>();
    const access = this.#accessMap();
    for (const row of rows) {
      concepts.set(row.id, {
        ...this.#rowToMeta(row, access),
        body: row.body,
        ...(row.fields_json ? { fields: parseFieldsJson(row.fields_json) } : {}),
      });
    }
    // A task passed by id gets the decisions it inherits (SPEC.md "Decision
    // flow"), counted against the token budget before the briefing is trimmed.
    const tokenBudget = args.tokenBudget ?? 4000;
    const taskIds = [...new Set(args.ids ?? [])]
      .filter((id) => concepts.get(id)?.type === "task")
      .slice(0, DECISION_FLOW_CONTEXT_TASKS);
    const flows: Array<{ flow: { decisions: InheritedDecision[]; total: number }; heading?: string }> = [];
    if (taskIds.length > 0) {
      const metas = this.#flowMetas();
      const graph = this.#decisionGraph(metas);
      for (const id of taskIds) {
        const d = this.#taskDecisions(id, undefined, graph, metas);
        const heading = taskIds.length > 1 ? `Decisions for ${concepts.get(id)!.title} (${id})` : undefined;
        flows.push({ flow: { decisions: d.decisions, total: d.decisionsTotal }, ...(heading ? { heading } : {}) });
      }
    }
    const fit = fitDecisionsSections(flows, (cid) => concepts.get(cid)?.title, tokenBudget);
    const bundle = assembleContext(
      seedIds,
      {
        edges: this.#edges(),
        getMeta: (id) => {
          const c = concepts.get(id);
          if (!c) return null;
          const { body: _body, ...meta } = c;
          return meta;
        },
        getConcept: (id) => concepts.get(id) ?? null,
      },
      { depth: args.depth, tokenBudget: fit.remaining, product: args.product, hideDone: args.hideDone },
    );
    // Every concept the briefing returned counts as accessed (after the read).
    if (args.accessedBy !== undefined) {
      this.recordAccess(
        bundle.included.map((c) => c.id),
        args.accessedBy,
      );
    }
    const markdown = withDecisionsSection(bundle.markdown, fit.section);
    return {
      markdown,
      included: bundle.included.map(compactMeta),
      truncated: bundle.truncated || fit.truncated,
      approxTokens: Math.ceil(markdown.length / 4),
    };
  }

  // -------------------------------------------------------------- onboarding

  /** Onboarded state, mirrored from the D1 control-plane column into DO meta. */
  onboarding(): { onboardedAt: string | null } {
    return { onboardedAt: this.#metaGet("onboarded_at") };
  }

  /** Record onboarding completion (ISO timestamp) in DO meta. */
  setOnboardedAt(onboardedAt: string): { ok: true; onboardedAt: string } {
    if (!onboardedAt) throw new Error("setOnboardedAt requires an ISO timestamp");
    this.#metaSet("onboarded_at", onboardedAt);
    return { ok: true, onboardedAt };
  }

  // --------------------------------------------------------------------- sync

  /** Last sync point (ISO), mirrored to the D1 control plane. Null → never synced. */
  syncState(): { lastSyncedAt: string | null } {
    return { lastSyncedAt: this.#metaGet("last_synced_at") };
  }

  /**
   * Record a sync point (ISO timestamp) in DO meta. Set at onboard-complete
   * (the initial sync baseline) and again on every `sync {complete}`.
   */
  setLastSyncedAt(lastSyncedAt: string): { ok: true; lastSyncedAt: string } {
    if (!lastSyncedAt) throw new Error("setLastSyncedAt requires an ISO timestamp");
    this.#metaSet("last_synced_at", lastSyncedAt);
    return { ok: true, lastSyncedAt };
  }

  stats(): {
    concepts: number;
    edges: number;
    products: string[];
    tags: string[];
    byType: Record<string, number>;
    onboarded: boolean;
    openTasks: number;
    orphans: number;
    orphanIds: string[];
    embeddings: EmbeddingsMeta;
    keywordIndex: "fts5" | "like";
    lastDreamAt: string | null;
  } {
    const concepts = Number(
      this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM concept`).one().n,
    );
    const edges = Number(this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM edge`).one().n);
    const products = this.#sql
      .exec<{ product: string }>(
        `SELECT DISTINCT product FROM concept WHERE product IS NOT NULL ORDER BY product`,
      )
      .toArray()
      .map((r) => r.product);
    const tagSet = new Set<string>();
    for (const row of this.#sql.exec<{ tags_json: string }>(`SELECT tags_json FROM concept`).toArray()) {
      for (const tag of JSON.parse(row.tags_json) as string[]) tagSet.add(tag);
    }
    const byType: Record<string, number> = {};
    for (const row of this.#sql
      .exec<{ type: string; n: number }>(
        `SELECT type, COUNT(*) AS n FROM concept GROUP BY type ORDER BY type`,
      )
      .toArray()) {
      byType[row.type] = Number(row.n);
    }
    const openTasks = Number(
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM concept WHERE type = 'task' AND (task_status IS NULL OR task_status = 'open')`,
        )
        .one().n,
    );
    const orphanIds = this.orphans();
    return {
      concepts,
      edges,
      products,
      tags: [...tagSet].sort(),
      byType,
      onboarded: this.#metaGet("onboarded_at") !== null,
      openTasks,
      orphans: orphanIds.length,
      orphanIds: orphanIds.slice(0, ORPHAN_LIST_LIMIT),
      embeddings: this.#embeddingsMeta(),
      keywordIndex: this.#fts ? "fts5" : "like",
      lastDreamAt: this.#metaGet("last_dream_at"),
    };
  }

  /**
   * The one-off orphan backfill (SPEC.md "Orphan guard"; REST `POST
   * …/orphans/attach`): link each orphan to its one clear match (the
   * create_task auto-link thresholds), list the ambiguous and unmatched ones.
   * `dryRun` writes nothing. Each link is `link()` (re-reads the row).
   */
  async attachOrphans(opts: { dryRun?: boolean } = {}): Promise<OrphanAttachReport> {
    const snapshot = this.#dreamSnapshot();
    const vector = snapshot.vector;
    const plan = planOrphanAttach(snapshot.concepts, {
      settings: this.taskGuardSettings(),
      cosine: vector
        ? (a, b) => {
            const va = vector(a);
            const vb = vector(b);
            return va && vb && va.length === vb.length ? cosineSim(va, vb) : null;
          }
        : undefined,
    });
    const dryRun = opts.dryRun === true;
    if (!dryRun) {
      const linked: typeof plan.links = [];
      for (const l of plan.links) {
        try {
          // A target deleted since the plan would be a pending link (still an orphan): skip it.
          if (!this.#getRow(l.to)) continue;
          await this.link({ from: l.from, to: l.to, relation: l.relation });
          linked.push(l);
        } catch (err) {
          // Gone since the plan (deleted mid-run): skip it, report the rest. Logged, never silent.
          console.warn(`brainz: orphan backfill could not link ${l.from} → ${l.to}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      plan.links = linked;
    }
    return orphanAttachReport(plan, snapshot.concepts, dryRun);
  }

  /**
   * Create a server-side system concept (e.g. the support inbox's domain) if
   * it is missing. It may have no link yet (its first child links to it), so
   * it goes past the orphan guard, logged. Never reachable from REST or MCP.
   */
  async ensureSystemConcept(input: { id: string; title: string; type: string; body: string }): Promise<{ created: boolean }> {
    if (this.#getRow(input.id)) return { created: false };
    await this.upsertConcept(
      { id: input.id, title: input.title, type: input.type, body: input.body },
      { allowOrphan: true, lifecycle: true },
    );
    return { created: true };
  }

  /** Ids of concepts with no edge to or from another existing concept, sorted. */
  orphans(): string[] {
    const metas = this.#sql
      .exec<{ id: string; type: string; task_status: string | null }>(`SELECT id, type, task_status FROM concept`)
      .toArray()
      .map((m) => ({ id: m.id, type: m.type, taskStatus: (m.task_status ?? undefined) as TaskStatus | undefined }));
    const edges = this.#sql
      .exec<{ from_id: string; to_id: string }>(`SELECT from_id, to_id FROM edge`)
      .toArray()
      .map((e) => ({ from: e.from_id, to: e.to_id }));
    return findOrphansFromEdges(metas, edges);
  }

  // ----------------------------------------------------------------- dreaming

  /** Test seam: override engine dream options (thresholds, batch sizes) on top of the vault's settings. */
  dreamOptions: Partial<DreamOptions> = {};

  #dreamEnabled(): boolean {
    return this.#metaGet("dream_enabled") !== "false";
  }

  /**
   * The vault's dreaming settings: `dream_enabled` / `dream_cadence_hours`
   * (kept from v7) plus the rest in `dream_settings` JSON, clamped to bounds.
   */
  #dreamSettings(): DreamSettings {
    let rest: unknown = {};
    try {
      rest = JSON.parse(this.#metaGet("dream_settings") ?? "{}");
    } catch {
      rest = {};
    }
    const cadence = this.#metaGet("dream_cadence_hours");
    return normalizeDreamSettings({
      ...(rest && typeof rest === "object" ? rest : {}),
      enabled: this.#dreamEnabled(),
      ...(cadence === null ? {} : { cadenceHours: Number(cadence) }),
    });
  }

  #dreamEngineOptions(settings = this.#dreamSettings()): Partial<DreamOptions> {
    return { ...dreamOptionsFromSettings(settings), ...this.dreamOptions };
  }

  /** Test seam: the fetch BYOK providers use. */
  dreamFetch: typeof fetch | undefined = undefined;

  /** The account this vault's dreams bill to (its owner), or null when unknown. */
  async #dreamOwner(): Promise<string | null> {
    const db = this.#env.DB;
    const vaultId = this.#metaGet("vault_id") ?? (this.#state.id as { name?: string } | undefined)?.name;
    if (!db || !vaultId) return null;
    const row = await db
      .prepare(`SELECT owner_id FROM vault WHERE id = ?`)
      .bind(vaultId)
      .first<{ owner_id: string }>();
    return row?.owner_id ?? null;
  }

  /**
   * Which provider the next REM step may use (spend cap, kill switch, BYOK —
   * see dream-budget.ts). A control-plane failure fails closed: no REM.
   */
  async #dreamChoice(settings = this.#dreamSettings()): Promise<DreamProviderChoice> {
    try {
      return await chooseDreamProvider({
        db: this.#env.DB,
        env: this.#env,
        ai: this.#env.AI,
        ownerId: await this.#dreamOwner(),
        fetchFn: this.dreamFetch,
        preference: settings.llm,
      });
    } catch (err) {
      console.error("dream provider selection failed:", err);
      return {
        llm: null,
        provider: null,
        killSwitch: "off",
        skipReason: "budget: dream spend ledger unavailable",
      };
    }
  }

  #saveDreamCheckpoint(state: DreamSweepState, resumeAt?: string): void {
    const checkpoint: DreamCheckpoint = { ...state, resumeAt };
    this.#metaSet("dream_checkpoint", JSON.stringify(checkpoint));
  }

  #dreamCheckpoint(): DreamCheckpoint | null {
    const raw = this.#metaGet("dream_checkpoint");
    if (!raw) return null;
    try {
      const checkpoint = JSON.parse(raw) as DreamCheckpoint;
      // Saved by a release that didn't mark the staged text: what it staged
      // can't be checked any more, so the sweep starts again from the same point.
      if (checkpoint.light.marks) return checkpoint;
      this.#metaDelete("dream_checkpoint");
      return null;
    } catch {
      this.#metaDelete("dream_checkpoint");
      return null;
    }
  }

  /** The sweep lease. In memory: a vault is one instance, and a restart ends its steps too. */
  #dreamLease: DreamLease | null = null;

  /** Take the sweep lease before any await, or null while another run or alarm holds it. */
  #takeDreamLease(): DreamLease | null {
    const held = this.#dreamLease;
    if (held && Date.now() < held.expiresAt) return null;
    if (held) held.abandoned = true;
    this.#dreamLease = { abandoned: false, expiresAt: Date.now() + DREAM_LEASE_MS };
    return this.#dreamLease;
  }

  /**
   * Run sweep work under a lease and release it. A sweep that throws is
   * dropped and waits a full cadence (`dream_failed_at`): retrying at once
   * would repeat its LLM calls.
   */
  async #underDreamLease<T>(lease: DreamLease, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (!lease.abandoned) {
        this.#metaDelete("dream_checkpoint");
        this.#metaSet("dream_failed_at", new Date().toISOString());
      }
      throw err;
    } finally {
      if (this.#dreamLease === lease) this.#dreamLease = null;
    }
  }

  /**
   * A vault has one alarm, shared by the dream (`dream_alarm`) and the inbox
   * index's repair (`inbox_alarm`): set it for whichever is due first.
   */
  #armAlarm(): Promise<void> {
    const due = [this.#metaGet("dream_alarm"), this.#metaGet("inbox_alarm")].filter((at) => at !== null).map(Number);
    return due.length > 0 ? this.#state.storage.setAlarm(Math.min(...due)) : this.#state.storage.deleteAlarm();
  }

  /** When the next dream step is due: soon while a sweep is in flight (the next day when it is paused), else one cadence after the last dream (or failed try). */
  async #scheduleDream(): Promise<void> {
    if (!this.#dreamEnabled()) {
      this.#metaDelete("dream_alarm");
      return this.#armAlarm();
    }
    const now = Date.now();
    const flight = this.#dreamCheckpoint();
    if (flight) return this.#setDreamAlarm(Math.max(now + DREAM_CONTINUE_MS, Date.parse(flight.resumeAt ?? "") || 0));
    const tries = [this.#metaGet("last_dream_at"), this.#metaGet("dream_failed_at")]
      .map((at) => Date.parse(at ?? ""))
      .filter(Number.isFinite);
    const due = nextDreamDue(tries.length > 0 ? Math.max(...tries) : null, now, this.#dreamSettings());
    return this.#setDreamAlarm(Math.max(due, now + 60_000));
  }

  #setDreamAlarm(at: number): Promise<void> {
    this.#metaSet("dream_alarm", String(at));
    return this.#armAlarm();
  }

  /** DO alarm: repair the inbox index if that is due, then the dream if that is. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const due = (key: string): boolean => Number(this.#metaGet(key) ?? Infinity) <= now;
    // A dream that isn't due yet keeps its time when the inbox's came first.
    const inboxOnly = due("inbox_alarm") && !due("dream_alarm");
    if (due("inbox_alarm")) {
      // Moved on first, so that whatever happens next it is never due again at once.
      this.#metaSet("inbox_alarm", String(now + INBOX_RETRY_MAX_MS));
      await this.#syncInbox();
      if (this.#metaGet("inbox_behind") === null) this.#metaDelete("inbox_alarm");
    }
    if (inboxOnly) return this.#armAlarm();
    await this.#dreamAlarm();
  }

  /** Advance the nightly dream by one bounded step, then re-arm. */
  async #dreamAlarm(): Promise<void> {
    if (!this.#dreamEnabled()) return this.#scheduleDream();
    const lease = this.#takeDreamLease();
    if (!lease) {
      // A run is advancing the sweep: it re-arms the alarm when it is done.
      return this.#setDreamAlarm(Date.now() + DREAM_BUSY_MS);
    }
    try {
      await this.#underDreamLease(lease, () => this.#dreamStep("alarm", lease));
    } catch (err) {
      console.error("dream sweep failed, next try in one cadence:", err);
    }
    // An empty vault stops waking up; its next access re-arms the alarm.
    const concepts = Number(this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM concept`).one().n);
    if (concepts > 0 || this.#dreamCheckpoint()) return this.#scheduleDream();
    this.#metaDelete("dream_alarm");
    await this.#armAlarm();
  }

  #rowToDreamConcept(row: ConceptRow): DreamConcept {
    const meta = this.#rowToMeta(row);
    return {
      id: meta.id,
      title: meta.title,
      type: meta.type,
      status: meta.status,
      ...(meta.product !== undefined ? { product: meta.product } : {}),
      tags: meta.tags,
      codeAreas: meta.codeAreas ?? [],
      ...(meta.taskStatus !== undefined ? { taskStatus: meta.taskStatus } : {}),
      ...(meta.takenBy !== undefined ? { takenBy: meta.takenBy } : {}),
      ...(meta.takenAt !== undefined ? { takenAt: meta.takenAt } : {}),
      ...(meta.doneAt !== undefined ? { doneAt: meta.doneAt } : {}),
      relations: JSON.parse(row.relations_json) as Record<string, string[]>,
      body: row.body,
      ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
      ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      ...(decisionRequestOf(row.type, row.fields_json) ? { locked: true as const } : {}),
    };
  }

  /** Just these concepts as they are now, without vectors: what a REM call's prompt quotes. */
  #dreamTexts(ids: string[]): DreamSnapshot {
    const concepts = this.#sql
      .exec<ConceptRow>(`SELECT * FROM concept WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`, JSON.stringify(ids))
      .toArray()
      .map((row) => this.#rowToDreamConcept(row));
    return { concepts };
  }

  #dreamSnapshot(): DreamSnapshot {
    const concepts: DreamConcept[] = this.#sql
      .exec<ConceptRow>(`SELECT * FROM concept ORDER BY id`)
      .toArray()
      .map((row) => this.#rowToDreamConcept(row));
    const vectors = new Map<string, Float32Array>();
    for (const row of this.#sql
      .exec<{ concept_id: string; vector: ArrayBuffer }>(`SELECT concept_id, vector FROM embedding`)
      .toArray()) {
      vectors.set(row.concept_id, unpackVector(row.vector));
    }
    return { concepts, vector: (id) => vectors.get(id) ?? null };
  }

  /**
   * One bounded step of a sweep. The step awaits D1 and the LLM, so only the
   * holder of the sweep lease may run it. Starts a sweep when none is in
   * flight; finishes it (deep + diary) once light and REM are done. The
   * settings are read again after the awaits: turning dreaming off meanwhile
   * abandons the sweep, and a new mode decides what the step may still do.
   */
  async #dreamStep(trigger: DreamTrigger, lease: DreamLease): Promise<DreamRunResult> {
    const checkpoint = this.#dreamCheckpoint();
    // Only light reads the whole vault; REM fetches what each call quotes.
    const snapshot = !checkpoint || checkpoint.phase === "light" ? this.#dreamSnapshot() : { concepts: [] };
    let state: DreamSweepState | null = null;
    if (checkpoint) {
      const { resumeAt: _paused, ...stored } = checkpoint;
      state = stored;
    }
    if (!state) {
      const now = new Date().toISOString();
      let id = dreamId(now);
      for (let n = 2; this.#sql.exec(`SELECT 1 FROM dream WHERE id = ?`, id).toArray().length > 0; n++) {
        id = `${dreamId(now)}-${n}`;
      }
      // REM owed from a budget/disabled skip: re-stage the same material.
      const backlog = this.#metaGet("dream_backlog_since");
      const since = backlog === null ? this.#metaGet("last_dream_at") : backlog === "*" ? null : backlog;
      // Light-only never runs deep, so attach proposals would only repeat every sweep.
      const sweepSettings = this.#dreamSettings();
      const sweepOptions = this.#dreamEngineOptions(sweepSettings);
      if (sweepSettings.mode === "light-only") {
        sweepOptions.phases = { ...DREAM_DEFAULTS.phases, ...sweepOptions.phases, attach: false };
      }
      state = startSweep({ id, trigger, now, since, snapshot, options: sweepOptions });
      if (isEmptySweep(state)) {
        this.#metaSet("last_dream_at", now);
        this.#metaDelete("dream_failed_at");
        return { status: "idle", id: null };
      }
    }
    lease.sweep = { id: state.id, phase: state.phase };
    // Spend controls are checked before every step that could reach REM;
    // light-only mode never picks a provider at all.
    const settings = this.#dreamSettings();
    let pickedAt = Date.now();
    let choice: Pick<DreamProviderChoice, "llm" | "skipReason" | "meter"> =
      settings.mode === "light-only"
        ? { llm: null, skipReason: "light-only mode" }
        : await this.#dreamChoice(settings);
    // Changed settings end the step: the next one starts from them.
    const stopped = () => lease.abandoned || JSON.stringify(this.#dreamSettings()) !== JSON.stringify(settings);
    // One light batch per step; light finishing hands straight to REM in the same step.
    if (state.phase === "light" && !stopped()) {
      state = await advanceSweep(state, snapshot, {
        llm: choice.llm,
        skipReason: choice.skipReason,
        options: this.#dreamEngineOptions(settings),
      });
    }
    // One bounded round of REM calls per step, advanced a call at a time: each
    // call picks its provider (kill switch, key, cap) and reserves its own cost.
    const maxCalls = this.#dreamEngineOptions(settings).maxLlmCallsPerStep ?? DREAM_DEFAULTS.maxLlmCallsPerStep;
    const options = { ...this.#dreamEngineOptions(settings), maxLlmCallsPerStep: 1 };
    let resumeAt: string | undefined;
    for (let call = 0; call < maxCalls && state.phase === "rem" && !stopped(); call++) {
      lease.expiresAt = Date.now() + DREAM_LEASE_MS;
      lease.sweep = { id: state.id, phase: state.phase };
      if (call > 0) pickedAt = Date.now();
      if (call > 0 && settings.mode !== "light-only") choice = await this.#dreamChoice(settings);
      const { llm, meter } = choice;
      // Prompts hold the vault's text as it is now, not as the step found it.
      const ids = remStepIds(state, options);
      const requests = remStepRequests(state, this.#dreamTexts(ids), options);
      const refused = llm && requests.length > 0 ? await this.#reserveDreamCall(meter, requests) : null;
      const live = this.#dreamTexts(ids);
      const skipReason = refused ?? choice.skipReason;
      try {
        if (stopped()) break;
        // Edited or deleted while reserving: never send the old text.
        if (llm && JSON.stringify(remStepRequests(state, live, options)) !== JSON.stringify(requests)) continue;
        if (refused && DREAM_NEVER_FITS.test(refused)) {
          // Only this chunk is too big for a whole day's cap: go on with the rest.
          state = await advanceSweep(state, live, { llm, options, skipChunk: refused });
          if (!lease.abandoned) this.#saveDreamCheckpoint(state);
          continue;
        }
        if (requests.length === 0 && state.rem.calls > 0 && settings.mode !== "light-only") {
          // Nothing left to ask in this chunk: no budget or provider needed.
          state = await advanceSweep(state, live, { llm: null, options });
          continue;
        }
        if ((refused || !llm) && state.rem.calls > 0 && DREAM_PAUSE.test(skipReason ?? "")) {
          // Answers are already paid for: wait and go on from here, don't start over.
          resumeAt = nextUtcDay(pickedAt);
          break;
        }
        state = await advanceSweep(state, live, { llm: refused ? null : llm, skipReason, options });
        // Keep each paid answer: whoever continues the sweep doesn't buy it again.
        if (!lease.abandoned) this.#saveDreamCheckpoint(state);
      } finally {
        // Settle the reservation to the real spend; the ledger never fails a sweep.
        await meter?.flush().catch((err) => console.error("dream spend not settled:", err));
      }
    }
    // No await from here to the write (or, in deep, to the plan's first op).
    if (lease.abandoned) return { status: "idle", id: null };
    lease.expiresAt = Date.now() + DREAM_LEASE_MS;
    if (state.phase !== "deep") {
      this.#saveDreamCheckpoint(state, resumeAt);
      return { status: "in-progress", id: state.id, phase: state.phase };
    }
    const current = this.#dreamSettings();
    if (current.mode === "light-only") {
      state = { ...state, rem: { ...state.rem, status: "skipped", reason: "light-only mode" } };
    }
    return { status: "done", id: state.id, entry: await this.#finishDream(state, current, lease) };
  }

  /** Reserve a REM call's cost; the reason to skip REM when it doesn't fit or the ledger can't be reached. */
  async #reserveDreamCall(meter: DreamMeter | undefined, requests: DreamLlmRequest[]): Promise<string | null> {
    if (!meter) return null;
    try {
      return await meter.reserve(requests);
    } catch (err) {
      console.error("dream spend not reserved:", err);
      return "budget: dream spend ledger unavailable";
    }
  }

  /**
   * Apply a plan's ops, returning the preimage of each touched concept. `ctx`
   * names the caller who approved it; a sweep's own plan has none, but runs
   * under its lease and stops if another run took that over. The only awaits
   * are local hashes: callers re-embed (`#reembedDreamed`) once the dream is
   * recorded, so a hung embedding call never leaves writes without a record.
   */
  async #applyDreamPlan(plan: DreamPlan, ctx: TransitionContext = {}, lease?: DreamLease): Promise<{ preimages: DreamPreimage[]; skipped: string[] }> {
    const preimages: DreamPreimage[] = [];
    const skipped: string[] = [];
    // Writes first (a merge's survivor and its redirected referrers), then the
    // deletes, each re-checked against the LIVE store in the same synchronous
    // section: planDeep judged a snapshot taken before awaits (REM, hashing),
    // so a concept written since, linked only to the dropped one, must not be
    // orphaned. Such a delete is skipped (the merged survivor stays; logged).
    const ordered = [...plan.ops.filter((op) => op.after), ...plan.ops.filter((op) => !op.after)];
    const assertHeld = () => {
      if (lease && this.#dreamLease !== lease) throw new ConflictError("another run took over this dream sweep");
    };
    for (const op of ordered) {
      let before: ConceptRow | null;
      assertHeld();
      if (op.after) before = await this.#writeDreamConcept(op.before, op.after, ctx, assertHeld);
      else {
        before = this.#getRow(op.id);
        const deleted = this.#atomic(() => {
          const verdict = checkOrphanWrite(this.#orphanView(), { kind: "delete", id: op.id });
          if (!verdict.ok) return false;
          this.#deleteConceptNow(op.id);
          return true;
        });
        if (!deleted) {
          console.warn(`brainz: dream kept "${op.id}": deleting it now would orphan a concept written during the sweep`);
          skipped.push(op.id);
          continue;
        }
      }
      const after = this.#getRow(op.id);
      preimages.push({
        id: op.id,
        before: before ? withoutLane(before) : null,
        afterUpdatedAt: after?.updated_at ?? null,
        afterHash: after?.hash ?? null,
      });
    }
    return { preimages, skipped };
  }

  /** Refresh the embeddings of the concepts a recorded dream wrote. */
  async #reembedDreamed(preimages: DreamPreimage[]): Promise<void> {
    for (const p of preimages) if (p.afterHash !== null) await this.#reembedIfStale(p.id);
  }

  async #finishDream(
    state: DreamSweepState,
    settings: DreamSettings,
    lease: DreamLease,
  ): Promise<DreamDiaryEntry> {
    const now = new Date().toISOString();
    // Deep runs after REM, or on light's staged orphan links alone (they need
    // no LLM); light-only mode only reports them.
    const plan =
      state.rem.status === "ok" || (settings.mode !== "light-only" && hasAttachProposals(state))
        ? // Planned on the store as it is NOW (REM awaited a model): a fresh snapshot.
          planDeep(state, this.#dreamSnapshot(), { now, options: this.#dreamEngineOptions(settings), finishing: true })
        : null;
    // Propose mode writes nothing: it keeps the staged material + accepted proposals.
    const proposing = settings.mode === "propose" && plan?.status === "apply";
    const result = plan?.status === "apply" && !proposing ? await this.#applyDreamPlan(plan, {}, lease) : null;
    const preimages = result?.preimages ?? [];
    // A merge whose delete was skipped (it would orphan a concept written meanwhile) reports so.
    const entry = diaryEntry(state, plan && result ? markSkippedDeletes(plan, result.skipped) : plan, new Date().toISOString(), {
      mode: settings.mode,
    });
    const pending = proposing ? { ...state, rem: { ...state.rem, proposals: plan.accepted } } : null;
    this.#sql.exec(
      `INSERT INTO dream (id, started_at, finished_at, trigger, status, diary_json, preimage_json, reverted_at, pending_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      entry.id,
      entry.startedAt,
      entry.finishedAt,
      entry.trigger,
      entry.status,
      JSON.stringify(entry),
      JSON.stringify(preimages),
      pending ? JSON.stringify(pending) : null,
    );
    this.#sql.exec(
      `DELETE FROM dream WHERE id NOT IN (SELECT id FROM dream ORDER BY started_at DESC, id DESC LIMIT ?)`,
      DREAM_RETENTION,
    );
    // The sweep's START is the next baseline, so edits made during it are seen next time.
    this.#metaSet("last_dream_at", state.startedAt);
    this.#metaDelete("dream_failed_at");
    // REM skipped by the spend controls stays owed: the next sweep re-stages from the same point.
    // Not once answers were paid for: re-staging would buy them again.
    if (state.rem.status === "skipped" && state.rem.calls === 0 && DREAM_OWED.test(state.rem.reason ?? "")) {
      this.#metaSet("dream_backlog_since", state.since ?? "*");
    } else {
      this.#metaDelete("dream_backlog_since");
    }
    this.#metaDelete("dream_checkpoint");
    // The dream is on record: only now wait on the embedding service.
    await this.#reembedDreamed(preimages);
    return entry;
  }

  /**
   * Write one dream op onto the concept as it is NOW (engine
   * mergeDreamConcept): only the fields the dream changed (`before` →
   * `after`) take the dream's value; tags, claim, body and the rest keep
   * whatever was written since the snapshot, and burndown fields and the lane
   * are never the dream's. The hash await (only when title/body change) comes
   * before a synchronous re-check and write; if the row moved meanwhile, the
   * merge is redone. Returns the row as it was right before the write (the
   * revert preimage).
   */
  async #writeDreamConcept(
    before: DreamConcept | null,
    after: DreamConcept,
    ctx: TransitionContext,
    assertHeld: () => void,
  ): Promise<ConceptRow | null> {
    for (let attempt = 0; ; attempt++) {
      const cur = this.#getRow(after.id);
      const merged = mergeDreamConcept(before, after, cur ? this.#rowToDreamConcept(cur) : null);
      const body = merged.body.endsWith("\n") ? merged.body : `${merged.body}\n`;
      const hash =
        cur && cur.title === merged.title && cur.body === body
          ? cur.hash
          : await sha256Hex(`${merged.title}\n\n${body}`);
      assertHeld();
      const now = this.#getRow(after.id);
      if (JSON.stringify(now) !== JSON.stringify(cur)) {
        if (attempt < 5) continue;
        throw new ConflictError(`concept "${after.id}" kept changing while the dream wrote it`);
      }
      this.#putRow({
        start_date: cur?.start_date ?? null,
        end_date: cur?.end_date ?? null,
        estimate: cur?.estimate ?? null,
        lane_json: cur?.lane_json ?? null,
        workflow_state: cur?.workflow_state ?? null,
        refs_json: cur?.refs_json ?? null,
        // Typed values are never the dream's: keep what is stored now.
        fields_json: cur?.fields_json ?? null,
        id: merged.id,
        title: merged.title,
        type: this.#resolveType(merged.type),
        status: merged.status,
        product: merged.product ?? null,
        tags_json: JSON.stringify(merged.tags),
        code_areas_json: JSON.stringify(merged.codeAreas),
        task_status: merged.taskStatus ?? null,
        taken_by: merged.takenBy ?? null,
        taken_at: merged.takenAt ?? null,
        done_at: merged.doneAt ?? null,
        relations_json: JSON.stringify(merged.relations),
        body,
        hash,
        created_at: merged.createdAt ?? null,
        updated_at: merged.updatedAt ?? null,
      }, ctx);
      return cur;
    }
  }

  /** Upsert a full concept row verbatim and rebuild its derived state (edges, FTS). */
  #putRow(row: ConceptRow, ctx: TransitionContext): void {
    this.#atomic(() => this.#putRowNow(row, ctx));
  }

  #putRowNow(input: ConceptRow, ctx: TransitionContext): void {
    // A lane belongs to a task: a row that isn't one (now) carries none.
    const prior = this.#getRow(input.id);
    const retypedAway = prior?.type === "task" && input.type !== "task";
    const row: ConceptRow =
      input.type === "task"
        ? {
            ...input,
            // A dream's status change clears a stored state the new bucket doesn't hold.
            workflow_state: storedStateAfterWrite(
              this.taskWorkflow(),
              input.workflow_state ?? null,
              (input.task_status as TaskStatus | null) ?? null,
            ),
          }
        : { ...input, lane_json: null, workflow_state: null, refs_json: null };
    // A pre-v17 dream preimage has no fields_json key: restoring it keeps the stored typed values.
    const fieldsJson = Object.hasOwn(row, "fields_json") ? row.fields_json : (prior?.fields_json ?? null);
    const before = this.#taskState(row.id);
    this.#sql.exec(
      `INSERT INTO concept (id, title, type, status, product, tags_json, code_areas_json, task_status, taken_by, taken_at, done_at, start_date, end_date, estimate, lane_json, workflow_state, refs_json, fields_json, relations_json, body, hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, type = excluded.type, status = excluded.status,
         product = excluded.product, tags_json = excluded.tags_json,
         code_areas_json = excluded.code_areas_json,
         task_status = excluded.task_status, taken_by = excluded.taken_by,
         taken_at = excluded.taken_at, done_at = excluded.done_at,
         start_date = excluded.start_date, end_date = excluded.end_date,
         estimate = excluded.estimate, lane_json = excluded.lane_json,
         workflow_state = excluded.workflow_state, refs_json = excluded.refs_json,
         fields_json = excluded.fields_json,
         relations_json = excluded.relations_json, body = excluded.body,
         hash = excluded.hash, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      row.id,
      row.title,
      row.type,
      row.status,
      row.product,
      row.tags_json,
      row.code_areas_json,
      row.task_status,
      row.taken_by,
      row.taken_at,
      row.done_at,
      row.start_date ?? null,
      row.end_date ?? null,
      row.estimate ?? null,
      row.lane_json ?? null,
      row.workflow_state ?? null,
      row.refs_json ?? null,
      fieldsJson,
      row.relations_json,
      row.body,
      row.hash,
      row.created_at,
      row.updated_at,
    );
    this.#rebuildEdges(
      row.id,
      JSON.parse(row.relations_json) as Record<string, string[]>,
      row.body,
    );
    this.#updateFts(row.id, row.title, row.body, JSON.parse(row.tags_json) as string[]);
    const at = new Date().toISOString();
    this.#recordTaskDiff(before, this.#taskState(row.id), at, ctx);
    if (retypedAway) {
      if (prior?.lane_json) this.#insertTaskEvent({ at, task: row.id, kind: "lane", lane: null });
      this.#scrubLaneHistory(row.id);
    }
  }

  async #reembedIfStale(id: string): Promise<void> {
    const row = this.#getRow(id);
    if (!row) return;
    const prev = this.#sql
      .exec<{ hash: string }>(`SELECT hash FROM embedding WHERE concept_id = ?`, id)
      .toArray();
    if (prev.length === 0 || prev[0].hash !== row.hash) {
      await this.#tryEmbed(id, `${row.title}\n\n${row.body}`, row.hash);
    }
  }

  #latestEntry(): DreamDiaryEntry | undefined {
    const rows = this.#sql
      .exec<DreamRow>(`SELECT * FROM dream ORDER BY started_at DESC, id DESC LIMIT 1`)
      .toArray();
    return rows.length > 0 ? (JSON.parse(rows[0].diary_json) as DreamDiaryEntry) : undefined;
  }

  async dreamStatus(): Promise<DreamStatusResult> {
    const settings = this.#dreamSettings();
    const enabled = settings.enabled;
    const alarm = enabled ? Number(this.#metaGet("dream_alarm") ?? 0) : 0;
    const flight = this.#dreamCheckpoint();
    const lastEntry = this.#latestEntry();
    const choice = await this.#dreamChoice(settings);
    const lightOnly = settings.mode === "light-only";
    return {
      enabled,
      cadenceHours: settings.cadenceHours,
      settings,
      lastDreamAt: this.#metaGet("last_dream_at"),
      nextDreamAt: alarm > Date.now() ? new Date(alarm).toISOString() : null,
      inFlight: flight ? { id: flight.id, phase: flight.phase, startedAt: flight.startedAt } : null,
      // Light-only mode never calls an LLM, whatever would be available.
      llm: lightOnly ? null : (choice.llm?.name ?? null),
      ...(lastEntry ? { lastEntry } : {}),
      provider: lightOnly ? null : choice.provider,
      killSwitch: choice.killSwitch,
      ...(choice.spend ? { spend: choice.spend } : {}),
    };
  }

  /**
   * Dream now: start (or continue) a sweep and advance it as far as one request
   * allows. An unfinished sweep continues on the alarm shortly after. While
   * another run or the alarm is mid-step it reports that sweep and does nothing.
   */
  async dreamRun(): Promise<DreamRunResult> {
    const lease = this.#takeDreamLease();
    if (!lease) {
      const sweep = this.#dreamLease?.sweep;
      return { status: "in-progress", id: sweep?.id ?? null, ...(sweep ? { phase: sweep.phase } : {}) };
    }
    let result: DreamRunResult;
    try {
      result = await this.#underDreamLease(lease, async () => {
        let step = await this.#dreamStep("manual", lease);
        // A small vault finishes in a few steps; bound the request regardless.
        for (let i = 0; i < 4 && step.status === "in-progress" && !this.#dreamCheckpoint()?.resumeAt; i++) step = await this.#dreamStep("manual", lease);
        return step;
      });
    } catch (err) {
      await this.#scheduleDream();
      throw err;
    }
    await this.#scheduleDream();
    return result;
  }

  dreamDiary(limit = 10): { count: number; entries: DreamDiaryEntry[] } {
    const n = Math.min(50, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 10));
    const entries = this.#sql
      .exec<DreamRow>(`SELECT * FROM dream ORDER BY started_at DESC, id DESC LIMIT ?`, n)
      .toArray()
      .map((r) => JSON.parse(r.diary_json) as DreamDiaryEntry);
    return { count: entries.length, entries };
  }

  /**
   * Undo one dream from its preimages. Refuses (listing conflicts) when a
   * concept it wrote changed since, so later agent work is never clobbered.
   * `actor` is the authenticated caller, recorded on the task moves it makes.
   */
  async dreamRevert(id: string, opts: { actor?: string } = {}): Promise<DreamRevertResult> {
    const rows = this.#sql.exec<DreamRow>(`SELECT * FROM dream WHERE id = ?`, id).toArray();
    if (rows.length === 0) throw new NotFoundError(`no dream with id "${id}"`);
    const row = rows[0];
    if (row.reverted_at) throw new Error(`dream "${id}" was already reverted`);
    if (row.status === "proposed") {
      throw new Error(`dream "${id}" is still proposed — nothing was written; decide it with apply`);
    }
    const preimages = JSON.parse(row.preimage_json) as DreamPreimage[];
    const conflicts: string[] = [];
    for (const p of preimages) {
      const current = this.#getRow(p.id);
      const unchanged =
        p.afterHash === null
          ? current === null
          : current !== null && current.hash === p.afterHash && current.updated_at === p.afterUpdatedAt;
      if (!unchanged) conflicts.push(p.id);
    }
    if (conflicts.length > 0) return { id, reverted: false, restored: 0, conflicts };
    for (const p of [...preimages].reverse()) {
      // A revert restores the preimages as they were: never refused by the orphan guard.
      if (p.before === null) this.#atomic(() => this.#deleteConceptNow(p.id));
      else {
        // The preimage has no lane: a task the dream kept keeps the lane it
        // has now; one the dream deleted or retyped comes back without one.
        const current = this.#getRow(p.id);
        this.#putRow(
          { ...p.before, lane_json: current?.type === "task" ? (current.lane_json ?? null) : null },
          actorOpt(opts.actor),
        );
        await this.#reembedIfStale(p.id);
      }
    }
    const revertedAt = new Date().toISOString();
    const entry = { ...(JSON.parse(row.diary_json) as DreamDiaryEntry), status: "reverted" as const, revertedAt };
    entry.markdown = renderDiaryEntry(entry);
    this.#sql.exec(
      `UPDATE dream SET status = 'reverted', reverted_at = ?, diary_json = ? WHERE id = ?`,
      revertedAt,
      JSON.stringify(entry),
      id,
    );
    return { id, reverted: true, restored: preimages.length, conflicts: [] };
  }

  /**
   * Decide a `proposed` dream: approve `proposals` (positions; omitted ⇒ all),
   * reject the rest. Approved ones are re-gated against the vault as it is
   * NOW and applied with preimages, so the dream stays revertible.
   * `actor` is the authenticated caller, recorded on the task moves it makes.
   */
  async dreamApply(id: string, proposals?: number[], opts: { actor?: string } = {}): Promise<DreamApplyResult> {
    const rows = this.#sql.exec<DreamRow>(`SELECT * FROM dream WHERE id = ?`, id).toArray();
    if (rows.length === 0) throw new NotFoundError(`no dream with id "${id}"`);
    const row = rows[0];
    if (row.status !== "proposed" || !row.pending_json) {
      throw new Error(`dream "${id}" has no pending proposals (status ${row.status})`);
    }
    const entry = JSON.parse(row.diary_json) as DreamDiaryEntry;
    const pending = JSON.parse(row.pending_json) as DreamSweepState;
    const all = (entry.proposals ?? []).map((p) => p.n);
    const selected = proposals === undefined ? all : all.filter((n) => proposals.includes(n));
    const now = new Date().toISOString();
    let plan: DreamPlan | null = null;
    let preimages: DreamPreimage[] = [];
    if (selected.length > 0) {
      const state = { ...pending, rem: { ...pending.rem, proposals: selectProposals(pending.rem.proposals, selected) } };
      plan = planDeep(state, this.#dreamSnapshot(), { now, options: this.#dreamEngineOptions() });
      if (plan.status === "apply") {
        const result = await this.#applyDreamPlan(plan, actorOpt(opts.actor));
        preimages = result.preimages;
        plan = markSkippedDeletes(plan, result.skipped);
      }
    }
    const decided = decideEntry(entry, plan, selected, now);
    this.#sql.exec(
      `UPDATE dream SET status = ?, diary_json = ?, preimage_json = ?, pending_json = NULL WHERE id = ?`,
      decided.status,
      JSON.stringify(decided),
      JSON.stringify(preimages),
      id,
    );
    await this.#reembedDreamed(preimages);
    const applied = plan?.status === "apply" ? plan.applied.length : 0;
    return {
      id,
      status: decided.status as DreamApplyResult["status"],
      applied,
      rejected: all.length - applied,
      entry: decided,
    };
  }

  async dreamConfigure(patch: DreamSettingsPatch): Promise<DreamStatusResult> {
    const wasEnabled = this.#dreamEnabled();
    const next = patchDreamSettings(this.#dreamSettings(), patch);
    const { enabled, cadenceHours, ...rest } = next;
    this.#metaSet("dream_enabled", enabled ? "true" : "false");
    this.#metaSet("dream_cadence_hours", String(cadenceHours));
    this.#metaSet("dream_settings", JSON.stringify(rest));
    // Turning dreaming off also abandons any sweep in flight, and the step
    // running right now (even if dreaming is back on before it returns). Other
    // changes while it is off leave a manual run alone.
    if (wasEnabled && !enabled) {
      this.#metaDelete("dream_checkpoint");
      if (this.#dreamLease) this.#dreamLease.abandoned = true;
    }
    await this.#scheduleDream();
    return this.dreamStatus();
  }

  // ----------------------------------------------------------------- helpers

  #getRow(id: string): ConceptRow | null {
    const rows = this.#sql.exec<ConceptRow>(`SELECT * FROM concept WHERE id = ?`, id).toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  #getMeta(id: string): ConceptMeta | null {
    const row = this.#getRow(id);
    return row ? this.#rowToMeta(row) : null;
  }

  /** `access` is a preloaded #accessMap() for bulk reads; otherwise one point lookup. */
  #rowToMeta(row: ConceptRow, access?: Map<string, { at: string; by: string }>): ConceptMeta {
    const meta: ConceptMeta = {
      id: row.id,
      title: row.title,
      type: row.type as ConceptType,
      status: row.status as ConceptStatus,
      tags: JSON.parse(row.tags_json) as string[],
      filePath: syntheticFilePath(row.id), // engine types require it; wire shapes strip it
    };
    const codeAreas = JSON.parse(row.code_areas_json ?? "[]") as string[];
    if (codeAreas.length > 0) meta.codeAreas = codeAreas;
    if (row.task_status !== null && row.task_status !== undefined)
      meta.taskStatus = row.task_status as ConceptMeta["taskStatus"];
    if (row.taken_by !== null && row.taken_by !== undefined) meta.takenBy = row.taken_by;
    if (row.taken_at !== null && row.taken_at !== undefined) meta.takenAt = row.taken_at;
    if (row.done_at !== null && row.done_at !== undefined) meta.doneAt = row.done_at;
    if (row.start_date !== null && row.start_date !== undefined) meta.startDate = row.start_date;
    if (row.end_date !== null && row.end_date !== undefined) meta.endDate = row.end_date;
    if (row.estimate !== null && row.estimate !== undefined) meta.estimate = Number(row.estimate);
    if (row.lane_json) {
      try {
        const lane = normalizeLane(JSON.parse(row.lane_json));
        if (lane) meta.lane = lane;
      } catch {
        /* a mangled lane reads as none */
      }
    }
    if (row.type === "task") {
      // The effective workflow state (SPEC.md "Task workflows"): every task has one.
      meta.state = effectiveTaskState(
        {
          ...(meta.taskStatus ? { taskStatus: meta.taskStatus } : {}),
          ...(row.workflow_state ? { state: row.workflow_state } : {}),
        },
        this.taskWorkflow(),
      );
      if (row.refs_json) {
        try {
          const refs = normalizeRefs(JSON.parse(row.refs_json));
          if (refs) meta.refs = refs;
        } catch {
          /* mangled refs read as none */
        }
      }
    }
    if (row.product !== null) meta.product = row.product;
    if (row.created_at !== null) meta.createdAt = row.created_at;
    if (row.updated_at !== null) meta.updatedAt = row.updated_at;
    const last = access
      ? access.get(row.id)
      : this.#sql
          .exec<{ at: string; by: string }>(`SELECT at, by FROM concept_access WHERE id = ?`, row.id)
          .toArray()[0];
    if (last) {
      meta.lastAccessedAt = last.at;
      meta.lastAccessedBy = last.by;
    }
    return meta;
  }

  #rowToWire(row: ConceptRow): WireConcept {
    const meta = this.#rowToMeta(row);
    return {
      ...compactMeta(meta),
      ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
      ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      body: row.body,
      ...(row.fields_json ? { fields: parseFieldsJson(row.fields_json) } : {}),
    };
  }

  // ------------------------------------------------------------ burndown

  /** A task's burndown state (snapshot + the meta/edges it came from); snap is null for non-tasks. */
  #taskState(id: string): TaskState | null {
    const meta = this.#getMeta(id);
    if (!meta) return null;
    const edges = this.#sql
      .exec<{ from_id: string; to_id: string; relation: string }>(
        `SELECT from_id, to_id, relation FROM edge WHERE from_id = ?`,
        id,
      )
      .toArray()
      .map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    return {
      meta,
      edges,
      snap: taskSnapshot(meta, edges),
      feed: this.#feedSnapshot(meta),
      scope: this.#scopeLinkState(meta),
      request: this.#decisionRequest(meta),
    };
  }

  /** The decision request a concept carries, if any. */
  #decisionRequest(meta: ConceptMeta): DecisionRequest | null {
    if (meta.type !== "decision") return null;
    const row = this.#sql.exec<{ fields_json: string | null }>(`SELECT fields_json FROM concept WHERE id = ?`, meta.id).toArray()[0];
    return decisionRequestOf(meta.type, row?.fields_json);
  }

  /** A concept's type as decision flow reads it: a pending decision request is neither a decision nor a scope yet. */
  #flowTypeOf(id: string): string | undefined {
    const row = this.#sql
      .exec<{ type: string; fields_json: string | null }>(`SELECT type, fields_json FROM concept WHERE id = ?`, id)
      .toArray()[0];
    return row && decisionFlowType(row.type, row.fields_json);
  }

  /** The decision ↔ scope links touching a concept (engine decisionScopeLinks). */
  #scopeLinkState(meta: ConceptMeta): ScopeLinkState {
    const touching = this.#sql
      .exec<{ from_id: string; to_id: string; relation: string }>(
        `SELECT from_id, to_id, relation FROM edge WHERE from_id = ? OR to_id = ?`,
        meta.id,
        meta.id,
      )
      .toArray()
      .map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    return {
      links: decisionScopeLinks(meta.id, touching, (id) => this.#flowTypeOf(id)),
      isDecision: isDecisionType(this.#flowTypeOf(meta.id)),
    };
  }

  /** The feed snapshot of a task or decision/constraint (SPEC.md "Task event feed"). */
  #feedSnapshot(meta: ConceptMeta): FeedSnapshot | null {
    if (meta.type !== "task" && !isDecisionType(this.#flowTypeOf(meta.id))) return null;
    const body =
      this.#sql.exec<{ body: string }>(`SELECT body FROM concept WHERE id = ?`, meta.id).toArray()[0]?.body ?? "";
    const touching = this.#sql
      .exec<{ from_id: string; to_id: string; relation: string }>(
        `SELECT from_id, to_id, relation FROM edge WHERE from_id = ? OR to_id = ?`,
        meta.id,
        meta.id,
      )
      .toArray()
      .map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    return feedSnapshot(meta, body, touching, (other) => this.#flowTypeOf(other));
  }

  #insertTaskEvent(e: TaskEvent | TaskFeedEvent, reconciled = false): void {
    const f = e as TaskFeedEvent;
    const data: Record<string, unknown> = {};
    if (reconciled) data.reconciled = true;
    if (f.fields !== undefined) data.fields = f.fields;
    if (f.concept !== undefined) data.concept = f.concept;
    if (f.change !== undefined) data.change = f.change;
    if (f.via !== undefined) data.via = f.via;
    if (f.lane !== undefined) data.lane = f.lane;
    // A membership change remembers what its scope sat inside, so an
    // epic-filtered feed keeps it after the scope moves (SPEC.md "Task event feed").
    if ((e.kind === "scope_added" || e.kind === "scope_removed") && e.scope && !e.scope.startsWith("tag:")) {
      const within = this.#scopeAncestors(e.scope);
      if (within.length > 0) data.within = within;
    }
    if (f.from !== undefined) data.from = f.from;
    if (f.to !== undefined) data.to = f.to;
    if (f.note !== undefined) data.note = f.note;
    if (f.actor !== undefined) data.actor = f.actor;
    if (f.option !== undefined) data.option = f.option;
    if (f.text !== undefined) data.text = f.text;
    if (f.askedBy !== undefined) data.askedBy = f.askedBy;
    this.#sql.exec(
      `INSERT INTO task_event (at, task, kind, by, scope, points, backfilled, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      e.at,
      e.task,
      e.kind,
      e.by ?? null,
      e.scope ?? null,
      e.points ?? null,
      e.backfilled ? 1 : null,
      Object.keys(data).length > 0 ? JSON.stringify(data) : null,
    );
  }

  /** engine scopeAncestors over the stored edges, walked one hop at a time (never the whole edge table). */
  #scopeAncestors(scope: string): string[] {
    const hops: Edge[] = [];
    const seen = new Set<string>([scope]);
    let frontier = [scope];
    for (let hop = 0; hop < 6 && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const r of this.#sql
          .exec<{ to_id: string; relation: string }>(
            `SELECT to_id, relation FROM edge WHERE from_id = ? AND relation IN ('part_of', 'realizes')`,
            id,
          )
          .toArray()) {
          hops.push({ from: id, to: r.to_id, relation: r.relation });
          if (!seen.has(r.to_id)) {
            seen.add(r.to_id);
            next.push(r.to_id);
          }
        }
      }
      frontier = next;
    }
    return scopeAncestors(scope, hops);
  }

  #recordTaskDiff(before: TaskState | null, after: TaskState | null, at: string, ctx: TransitionContext = {}): void {
    const events = diffTaskEvents(before?.snap ?? null, after?.snap ?? null, at);
    // Feed-only events (edited / decision / lane) follow the lifecycle ones;
    // burndown never reads them (taskEvents() filters by kind).
    const feed = diffFeedEvents(before?.feed ?? null, after?.feed ?? null, at, ctx);
    // Any recorded change overwrites (or deletes) the fields backfill reads:
    // status, claim, memberships, estimate. First persist the history those
    // fields can still rebuild (a task from before the history table has none
    // recorded), so its past contribution survives the edit. Once the log
    // agrees with the fields this adds nothing.
    // Plain appends: the synthesized pre-log events carry `backfilled`
    // (column `backfilled`), which keeps their replay order (engine
    // sortTaskEvents) though they are inserted after older rows.
    if (before?.snap && events.length > 0) {
      const logged = this.taskEvents(before.meta.id);
      // Reconstructed now, not newly happening: tagged so the feed never
      // delivers it as fresh work (burndown reads it as usual).
      for (const e of missingTaskHistory(before.meta, before.edges, logged)) this.#insertTaskEvent(e, true);
    }
    for (const e of events) this.#insertTaskEvent(e);
    const subject = after?.meta.id ?? before?.meta.id ?? "";
    for (const e of decisionAnsweredEvents(subject, before?.request ?? null, after?.request ?? null, at, ctx.actor)) {
      this.#insertTaskEvent(e);
    }
    for (const e of feed) this.#insertTaskEvent(e);
    for (const e of this.#fanOutDecisions(before, after, at, feed)) this.#insertTaskEvent(e);
  }

  /**
   * Decision flow fan-out (SPEC.md "Decision flow"): a decision linked to,
   * unlinked from or edited on a scope reaches every open or taken task in
   * the scope's closure as a `decision` event with `via: <scope>`.
   */
  #fanOutDecisions(before: TaskState | null, after: TaskState | null, at: string, direct: TaskFeedEvent[]): TaskFeedEvent[] {
    const prev = before?.scope ?? null;
    const next = after?.scope ?? null;
    if ((prev?.links.length ?? 0) === 0 && (next?.links.length ?? 0) === 0) return [];
    const editedFields = next?.isDecision ? feedEditedFields(before?.feed ?? null, after?.feed ?? null) : [];
    const edges = this.#edges();
    const status = new Map(
      this.#sql
        .exec<{ id: string; task_status: string | null }>(`SELECT id, task_status FROM concept WHERE type = 'task'`)
        .toArray()
        .map((r) => [r.id, r.task_status ?? "open"]),
    );
    const tasksIn = (scope: string): string[] => liveTasksInScope(scope, edges, (id) => status.get(id) ?? null);
    return fanOutDecisionEvents(prev, next, at, tasksIn, { editedFields, existing: direct });
  }

  /**
   * The task event feed (SPEC.md "Task event feed"): rows after the `since`
   * cursor in append (seq) order. A cursor past the newest row or before the
   * oldest retained one, or not a VaultDO cursor, answers `reset` with the
   * head. An unknown `epic` ⇒ 404.
   */
  taskFeed(opts: TaskFeedOptions = {}): TaskFeedResult {
    // Bounded per poll: two rowid (seq) lookups, never a scan of the log
    // (a combined MIN/MAX can't use the index for both), and the graph is
    // read only when a filter needs it.
    const edgeSeq = (dir: "ASC" | "DESC"): number | null => {
      const r = this.#sql
        .exec<{ seq: number }>(`SELECT seq FROM task_event ORDER BY seq ${dir} LIMIT 1`)
        .toArray()[0];
      return r ? Number(r.seq) : null;
    };
    const hi = edgeSeq("DESC") ?? 0;
    const lo = edgeSeq("ASC") ?? hi + 1;
    const head = encodeFeedCursor({ store: "do", pos: hi });
    let match: (e: TaskFeedEvent, within?: readonly string[]) => boolean = () => true;
    if ((opts.tags ?? []).some((t) => t.length > 0) || opts.epic) {
      try {
        const concepts = this.#sql
          .exec<{ id: string; tags_json: string }>(`SELECT id, tags_json FROM concept`)
          .toArray()
          .map((r) => ({ id: r.id, tags: JSON.parse(r.tags_json) as string[] }));
        match = taskFeedFilter(opts, concepts, opts.epic ? this.#edges() : []);
      } catch (err) {
        if (err instanceof UnknownScopeError) throw new NotFoundError(err.message);
        throw err;
      }
    }
    if (opts.since === "now") return { events: [], cursor: head, hasMore: false };
    let from = 0;
    if (opts.since !== undefined) {
      const c = decodeFeedCursor(opts.since);
      // Rows at or below `lo - 1` are retained; an older cursor missed pruned rows.
      if (!c || c.store !== "do" || c.pos > hi || c.pos < lo - 1) {
        return { events: [], cursor: head, hasMore: false, reset: true };
      }
      from = c.pos;
    }
    type Row = {
      seq: number;
      at: string;
      task: string;
      kind: string;
      by: string | null;
      scope: string | null;
      points: number | null;
      backfilled: number | null;
      data: string | null;
    };
    const rows = this.#sql
      .exec<Row>(
        `SELECT seq, at, task, kind, by, scope, points, backfilled, data FROM task_event WHERE seq > ? ORDER BY seq LIMIT ?`,
        from,
        TASK_FEED_MAX_SCAN + 1,
      )
      .toArray();
    const entries: FeedEntry[] = rows.slice(0, TASK_FEED_MAX_SCAN).map((r) => {
      const e: TaskFeedEvent = { at: r.at, task: r.task, kind: r.kind as TaskFeedEvent["kind"] };
      if (r.by !== null) e.by = r.by;
      if (r.scope !== null) e.scope = r.scope;
      if (r.kind === "estimated") e.points = r.points === null ? null : Number(r.points);
      if (r.backfilled) e.backfilled = true;
      let hidden = false;
      let within: string[] | undefined;
      if (r.data) {
        try {
          const d = JSON.parse(r.data) as Partial<TaskFeedEvent> & { reconciled?: boolean; within?: unknown };
          hidden = d.reconciled === true;
          if (Array.isArray(d.within)) within = d.within.map(String);
          if (Array.isArray(d.fields)) e.fields = d.fields.map(String);
          if (typeof d.concept === "string") e.concept = d.concept;
          if (typeof d.change === "string") e.change = d.change;
          if (typeof d.via === "string") e.via = d.via;
          if (r.kind === "lane") e.lane = d.lane ? (normalizeLane(d.lane) ?? null) : null;
          if (typeof d.from === "string") e.from = d.from;
          if (typeof d.to === "string") e.to = d.to;
          if (typeof d.note === "string") e.note = d.note;
          if (typeof d.actor === "string") e.actor = d.actor;
          if (typeof d.option === "string") e.option = d.option;
          if (typeof d.text === "string") e.text = d.text;
          if (typeof d.askedBy === "string") e.askedBy = d.askedBy;
        } catch {
          /* a mangled payload: the event still carries its kind */
        }
      } else if (r.kind === "lane") {
        e.lane = null;
      }
      return { pos: Number(r.seq), event: e, ...(hidden ? { hidden: true } : {}), ...(within ? { within } : {}) };
    });
    const page = selectFeedPage(entries, feedLimit(opts.limit), match);
    return {
      events: page.events,
      cursor: encodeFeedCursor({ store: "do", pos: page.lastPos ?? from }),
      hasMore: page.hasMore || rows.length > TASK_FEED_MAX_SCAN,
    };
  }

  /**
   * set_lane (SPEC.md "Orchestration protocol"): merge `patch` into the task's
   * lane, stamp lane.updatedAt, and with `state` swap its job-* tag. Title,
   * body and lifecycle are kept. Synchronous (see #writeLane). Unknown id ⇒
   * 404, not a task ⇒ 400.
   */
  setLane(args: { id: string; lane?: TaskLanePatch; state?: LaneState | null }): { task: WireConcept } {
    const row = this.#getRow(args.id);
    if (!row) throw new NotFoundError(`unknown task: ${args.id}`);
    if (row.type !== "task") throw new Error(`not a task: ${args.id} (type ${row.type})`);
    const meta = this.#rowToMeta(row);
    const lane = applyLanePatch(meta.lane, args.lane ?? {}, new Date().toISOString());
    const tags = args.state !== undefined ? laneStateTags(meta.tags, args.state) : meta.tags;
    return { task: this.#writeLane(row, lane, tags) };
  }

  /** clear_lane: drop the task's lane and its job-* tags. */
  clearLane(args: { id: string }): { task: WireConcept } {
    const row = this.#getRow(args.id);
    if (!row) throw new NotFoundError(`unknown task: ${args.id}`);
    if (row.type !== "task") throw new Error(`not a task: ${args.id} (type ${row.type})`);
    return { task: this.#writeLane(row, null, laneStateTags(this.#rowToMeta(row).tags, null)) };
  }

  /**
   * The lane write: lane, tags (and their FTS row) and history in one
   * synchronous section over the row just read. No upsert round-trip, so no
   * await sits between the read and the write; title, body, claim and status
   * are not touched.
   */
  #writeLane(row: ConceptRow, lane: TaskLane | null, tags: string[]): WireConcept {
    return this.#atomic(() => this.#writeLaneNow(row, lane, tags));
  }

  #writeLaneNow(row: ConceptRow, lane: TaskLane | null, tags: string[]): WireConcept {
    const before = this.#taskState(row.id);
    const at = new Date().toISOString();
    this.#sql.exec(
      `UPDATE concept SET lane_json = ?, tags_json = ?, updated_at = ? WHERE id = ?`,
      lane ? JSON.stringify(lane) : null,
      JSON.stringify(tags),
      at,
      row.id,
    );
    if (JSON.stringify(tags) !== row.tags_json) this.#updateFts(row.id, row.title, row.body, tags);
    this.#recordTaskDiff(before, this.#taskState(row.id), at);
    // Clearing a lane drops the host and path details its earlier lane events carried.
    if (lane === null) this.#scrubLaneHistory(row.id);
    const saved = this.#getRow(row.id);
    if (!saved) throw new Error(`failed to store lane: ${row.id}`);
    return this.#rowToWire(saved);
  }

  /**
   * Privacy (SPEC-CLOUD.md "Task event feed and lanes"): once a task's lane is
   * cleared, or the task is deleted, its retained `lane` events keep the
   * lane's state (branch, head, review, gate, runner) but no longer the
   * machine name, worktree path or terminal handle. Only the payload column
   * changes; event order, cursors and burndown (which never reads lane
   * events) are unaffected.
   */
  #scrubLaneHistory(task: string): void {
    const rows = this.#sql
      .exec<{ seq: number; data: string | null }>(
        `SELECT seq, data FROM task_event WHERE task = ? AND kind = 'lane' AND data IS NOT NULL`,
        task,
      )
      .toArray();
    for (const r of rows) {
      let d: { lane?: Record<string, unknown> | null } & Record<string, unknown>;
      try {
        d = JSON.parse(r.data as string);
      } catch {
        continue;
      }
      if (!d.lane || typeof d.lane !== "object") continue;
      const { machine: _m, worktree: _w, terminal: _t, ...kept } = d.lane;
      if (Object.keys(kept).length === Object.keys(d.lane).length) continue;
      this.#sql.exec(`UPDATE task_event SET data = ? WHERE seq = ?`, JSON.stringify({ ...d, lane: kept }), r.seq);
    }
  }

  /** The recorded task history (of one task when `task` is given), in append order. */
  taskEvents(task?: string): TaskEvent[] {
    const kinds = new Set<string>(TASK_EVENT_KINDS);
    type Row = {
      at: string;
      task: string;
      kind: string;
      by: string | null;
      scope: string | null;
      points: number | null;
      backfilled: number | null;
    };
    const cols = `SELECT at, task, kind, by, scope, points, backfilled FROM task_event`;
    const cursor =
      task === undefined
        ? this.#sql.exec<Row>(`${cols} ORDER BY seq`)
        : this.#sql.exec<Row>(`${cols} WHERE task = ? ORDER BY seq`, task);
    return cursor
      .toArray()
      .filter((r) => kinds.has(r.kind))
      .map((r) => {
        const e: TaskEvent = { at: r.at, task: r.task, kind: r.kind as TaskEvent["kind"] };
        if (r.by !== null) e.by = r.by;
        if (r.scope !== null) e.scope = r.scope;
        if (r.kind === "estimated") e.points = r.points === null ? null : Number(r.points);
        if (r.backfilled) e.backfilled = true;
        return e;
      });
  }

  /** Burndown metrics (SPEC.md "Metrics"). Unknown scope ⇒ 404, bad window ⇒ 400. */
  burndown(opts: BurndownOptions = {}, now: Date = new Date()): BurndownResult {
    const concepts = this.#sql
      .exec<ConceptRow>(`SELECT * FROM concept`)
      .toArray()
      .map((row) => this.#rowToMeta(row));
    try {
      return computeBurndown({
        scope: opts.scope,
        from: opts.from,
        to: opts.to,
        bucket: opts.bucket,
        unit: opts.unit,
        staleAfterHours: opts.staleAfterHours,
        metrics: opts.metrics,
        concepts,
        edges: this.#edges(),
        events: this.taskEvents(),
        now,
      });
    } catch (err) {
      if (err instanceof UnknownScopeError) throw new NotFoundError(err.message);
      if (err instanceof BurndownInputError) throw new Error(err.message);
      throw err;
    }
  }

  #edges(): Edge[] {
    return this.#sql
      .exec<{ from_id: string; to_id: string; relation: string }>(
        `SELECT from_id, to_id, relation FROM edge ORDER BY from_id, to_id, relation`,
      )
      .toArray()
      .map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
  }
}

// ------------------------------------------------------------- wire types

/** The authenticated caller as a transition's `actor`, or nothing when the host named none. */
function actorOpt(actor: unknown): { actor?: string } {
  return typeof actor === "string" && actor ? { actor } : {};
}

export interface WireConcept {
  id: string;
  title: string;
  type: AnyConceptType;
  status: ConceptStatus;
  product?: string;
  tags: string[];
  codeAreas?: string[];
  taskStatus?: "open" | "taken" | "done";
  takenBy?: string;
  takenAt?: string;
  doneAt?: string;
  startDate?: string;
  endDate?: string;
  estimate?: number;
  lane?: TaskLane;
  /** Effective workflow state (tasks; SPEC.md "Task workflows"). */
  state?: string;
  refs?: TaskRef[];
  createdAt?: string;
  updatedAt?: string;
  /** Last access (SPEC.md "Last accessed"); side metadata, never in the row. */
  lastAccessedAt?: string;
  lastAccessedBy?: string;
  body: string;
  /** Typed values (SPEC.md "Typed concept schemas"); absent when none. */
  fields?: Record<string, unknown>;
}

export interface WireNeighbor {
  id: string;
  title: string;
  type: AnyConceptType;
  status: ConceptStatus;
  product?: string;
  tags: string[];
  codeAreas?: string[];
  relation: string;
  direction: "out" | "in";
}

export interface WireHit {
  id: string;
  title: string;
  type: AnyConceptType;
  score: number;
  snippet: string;
}

export interface WireRelated {
  id: string;
  title: string;
  type: AnyConceptType;
  status: ConceptStatus;
  product?: string;
  tags: string[];
  codeAreas?: string[];
  distance: number;
  via: Edge[];
}

interface InternalHit {
  meta: ConceptMeta;
  score: number;
  snippet: string;
}

export interface SearchArgs {
  query: string;
  mode?: "hybrid" | "keyword" | "semantic";
  product?: string;
  tags?: string[];
  type?: ConceptType;
  limit?: number;
  /** ISO day/date-time or "30d" (engine parseNotAccessedSince). */
  notAccessedSince?: string;
  /** Leave done tasks out (read surfaces set it unless asked; SPEC.md "Done tasks are hidden"). */
  hideDone?: boolean;
}

export interface ListArgs {
  product?: string;
  type?: ConceptType;
  tag?: string;
  /** ISO day/date-time or "30d" (engine parseNotAccessedSince). */
  notAccessedSince?: string;
  /** Only tasks in this state (`open` includes tasks with no status). */
  taskStatus?: TaskStatus;
  /** Leave done tasks out. */
  hideDone?: boolean;
}

export interface RelatedArgs {
  id: string;
  depth?: number;
  limit?: number;
  relations?: string[];
}

export interface ContextArgs {
  query?: string;
  ids?: string[];
  product?: string;
  depth?: number;
  tokenBudget?: number;
  /** Record the returned concepts as accessed by this label (omit: no record, e.g. public reads). */
  accessedBy?: string;
  /** Leave done tasks out of the search seeds and the expansion (explicit `ids` are kept). */
  hideDone?: boolean;
}

/** The decision fields of a stored `decision` event's data column. */
function decisionEventData(data: string | null): { concept?: string; change?: string } {
  if (!data) return {};
  try {
    const d = JSON.parse(data) as { concept?: unknown; change?: unknown };
    return {
      ...(typeof d.concept === "string" ? { concept: d.concept } : {}),
      ...(typeof d.change === "string" ? { change: d.change } : {}),
    };
  } catch {
    return {};
  }
}
