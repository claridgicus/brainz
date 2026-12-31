import type DatabaseType from "better-sqlite3";
import {
  DECISION_OUTCOME_RE,
  DecisionGraph,
  SCOPE_SUGGESTION_TYPES,
  capDecisions,
  checkClaimRetry,
  requestClaims,
  claimEnded,
  claimGone,
  END_CLAIM_REQUESTS_SQL,
  clearedLane,
  inheritedByMoveEvents,
  laneAsRead,
  membershipGrew,
  decisionsMark,
  isDecisionType,
  markNewDecisions,
  outcomeDecisionWarning,
  taskScopeSuggestions,
  unlinkedDecisionWarning,
  type ClaimRequestRecord,
  type RequestClaim,
  type DecisionFlowConcept,
  type InheritedDecision,
  type ScopeSuggestion,
  ACCESS_UPSERT_SQL,
  AccessThrottle,
  accessIds,
  accessUpsertParams,
  isNotAccessedSince,
  normalizeAccessor,
  parseNotAccessedSince,
  advanceSweep,
  assembleContext,
  computeBurndown,
  diffTaskEvents,
  missingTaskHistory,
  taskSnapshot,
  TASK_EVENT_KINDS,
  bfsRelated,
  cosineSim,
  decideEntry,
  diaryEntry,
  dreamId,
  dreamOptionsFromSettings,
  isEmptySweep,
  hasAttachProposals,
  markSkippedDeletes,
  DREAM_DEFAULTS,
  normalizeDreamSettings,
  patchDreamSettings,
  ONBOARDING_SUMMARY_ID,
  planDeep,
  renderDiaryEntry,
  selectProposals,
  startSweep,
  packVector,
  parseFields,
  FrontmatterLanguageError,
  hasYamlFrontmatter,
  parseNote,
  readFrontmatter,
  CONCEPT_TYPES as ENGINE_CONCEPT_TYPES,
  assertConceptWrite,
  conceptWriteRefusal,
  findSchemaViolations,
  normalizeTypeSchema,
  resolveFieldsInput,
  workflowEnums,
  type FieldError,
  type FieldValidationContext,
  type SchemaViolation,
  type TypeSchema,
  normalizeTaskGuardSettings,
  patchTaskGuardSettings,
  rrfFuse,
  runCreateTask,
  createSerialQueue,
  serializeNote,
  taskIdCandidate,
  slugify,
  unpackVector,
  ORPHAN_LIST_LIMIT,
  findOrphansFromEdges,
  isDoneTask,
  isOrphanExempt,
  checkOrphanWrite,
  linkTargetsOf,
  memoryOrphanView,
  normalizeRelations,
  orphanConflictMessage,
  pickAutoLink,
  orphanAttachReport,
  orphanWarning,
  planOrphanAttach,
  rankLinkSuggestions,
  TASK_BUCKETS,
  checkTransition,
  effectiveTaskState,
  isDefaultWorkflow,
  normalizeRefs,
  parseWorkflow,
  resolveTaskWrite,
  transitionLifecycle,
  workflowOrDefault,
  // git-native store (SPEC.md "Vault format")
  DECISION_TYPES,
  applyLanePatch,
  brainzTrailers,
  canonicalNote,
  claimHeartbeat,
  decisionScopeLinks,
  decodeGitFeedCursor,
  diffFeedEvents,
  decodeCommit,
  decodeTree,
  diffTrees,
  encodeCommit,
  encodeGitFeedCursor,
  fanOutDecisionEvents,
  feedEditedFields,
  feedLimit,
  feedSnapshot,
  formatCommitMessage,
  isClaimFresh,
  isSha,
  laneStateTags,
  listFiles,
  liveTasksInScope,
  mergeNode,
  nodePath,
  normalizeLane,
  parseNodeDoc,
  parseTrailers,
  readCommit,
  readPath,
  selectFeedPage,
  signatureAt,
  sortTaskEvents,
  taskFeedFilter,
  textBlob,
  updateTree,
  walkFirstParent,
  TASK_FEED_MAX_SCAN,
  UnknownScopeError,
  type BrainzOp,
  type Commit,
  type FeedEntry,
  type FeedSnapshot,
  type LaneState,
  type MergeConflict,
  type NodeDoc,
  type PathChange,
  type ScopeLinkState,
  type TaskFeedEvent,
  type TaskFeedOptions,
  type TaskFeedResult,
  type TaskLane,
  type TaskLanePatch,
} from "@brainz/engine";
import type {
  BurndownOptions,
  BurndownResult,
  Concept,
  CreateTaskOutcome,
  LinkSuggestion,
  OrphanAttachReport,
  OrphanGuardView,
  ParsedNote,
  TaskStatus,
  CreateTaskRequest,
  DuplicateMergeWrite,
  TaskCreateFields,
  ConceptMeta,
  ConceptType,
  ContextBundle,
  ContextOptions,
  DreamConcept,
  DreamDiaryEntry,
  DreamLlm,
  DreamOptions,
  DreamPlan,
  DreamSettings,
  DreamSettingsPatch,
  DreamSnapshot,
  DreamTrigger,
  Edge,
  RelatedNode,
  RelatedOptions,
  SearchHit,
  SearchOptions,
  TaskEvent,
  TaskGuardRecord,
  TaskGuardSettings,
  TaskSnapshot,
  TaskWorkflow,
  TransitionContext,
  UpsertInput,
  VaultStats,
} from "@brainz/engine";
import { watch as chokidarWatch } from "chokidar";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { configDistance, mergeConfig, parseConfigText } from "./config.js";
import { openDb } from "./db.js";
import { blobSha } from "./git/fs-objects.js";
import { acquireLock } from "./git/fs-refs.js";
import { type IndexEntry, parseIndex } from "./git/index-file.js";
import { GitRepo, type StageChange, damagedGitError, ignoredPaths, inspectGitDir, stagedSha } from "./git/repo.js";
import { openMetaDb, readLaneMeta, stateGet, stateSet, writeLaneMeta, type LaneMeta } from "./meta-db.js";
import { markClaimLanded, nextClaimTime, readClaimRequest, reserveClaim } from "./claim-requests.js";
import { dropStaleClaim } from "./claim.js";
import { serializeDreamConcept, type LocalDreamOp, type LocalDreamRecord } from "./dream.js";
import { createEmbedder, type Embedder, type EmbeddingConfig } from "./embeddings.js";

interface VaultConfig {
  name: string;
  embedding: EmbeddingConfig;
  /** ISO timestamp set when the onboard flow completes; absent → un-onboarded. */
  onboardedAt?: string;
  /** ISO timestamp of the last sync (or initial onboarding); absent → never synced. */
  lastSyncedAt?: string;
  /** Start of the last completed dream sweep; absent → never dreamed. */
  lastDreamAt?: string;
  /** Per-vault dreaming settings (engine DreamSettings; every field optional, defaults apply). */
  dreaming?: Partial<DreamSettings>;
  /** Per-vault create_task guard settings (engine TaskGuardSettings; defaults apply). */
  taskGuard?: Partial<TaskGuardSettings>;
  /** Per-vault task workflow (engine TaskWorkflow; SPEC.md "Task workflows"); absent = open/taken/done. */
  taskWorkflow?: unknown;
  /** `"git"`: the vault is a git repository and every write is a commit (set by `brainz migrate`). */
  store?: "git";
  /** The branch a git vault reads and writes (set by `brainz migrate`). */
  branch?: string;
  /** Typed concept schemas by type key (SPEC.md "Typed concept schemas"). */
  typeSchemas?: Record<string, TypeSchema>;
  /** The last schema version per type, kept when a schema is cleared (versions never restart). */
  typeSchemaVersions?: Record<string, number>;
  [key: string]: unknown;
}

/** A git-backed vault's store: the repository, the branch it writes, and the side-metadata db. */
interface GitStore {
  repo: GitRepo;
  branch: string;
  meta: DatabaseType.Database;
}

/** A node file as read from a tree. */
export interface NodeAt {
  /** Path in the tree (slash-separated, relative to the vault root). */
  path: string;
  raw: string;
  doc: NodeDoc;
}

/** What a commit's plan reads against: the head it was planned on. */
interface PlanCtx {
  head: string | null;
  tree: string | null;
  readNode(id: string): Promise<NodeAt | null>;
  readText(path: string): Promise<string | null>;
}

/** A planned write: the files it changes and how to read its result once it landed. */
interface CommitPlan<R> {
  writes: { path: string; content: string | null }[];
  op: BrainzOp;
  actor: string;
  summary: string;
  nodes: string[];
  /** Extra commit trailers (after Brainz's own). */
  trailers?: [string, string][];
  /**
   * Called with the commit's id right before the branch moves to it. Returns
   * how to undo that when the branch had moved first, or null to plan again.
   */
  reserve?(commit: string): (() => void) | null;
  done(rev: string | null): R | Promise<R>;
}

/** A plan that writes nothing (a refusal or a no-op): its result as is. */
interface NoCommit<R> {
  result: R;
}

/** A plan made against a head that has moved since: plan again. */
interface Replan {
  replan: true;
}

/** The full state of one node the event derivation diffs (SPEC.md "Task event feed"). */
interface NodeState {
  meta: ConceptMeta;
  edges: Edge[];
  snap: TaskSnapshot | null;
  feed: FeedSnapshot | null;
  scope: ScopeLinkState;
}

/** A feed event plus whether the feed hides it (reconstructed history). */
interface DerivedEvent {
  event: TaskFeedEvent;
  hidden: boolean;
}

/** The commit trailer marking `brainz migrate`'s import commit. */
const IMPORT_TRAILER = "Brainz-Import";
/** The commit trailer marking a replayed legacy history commit. */
const HISTORY_TRAILER = "Brainz-History";
/** Most attempts a write makes when other writers keep moving the branch. */
const COMMIT_ATTEMPTS = 24;
/**
 * The rules a git vault's task history is derived by. Change it whenever the
 * same commits would derive different events: an index built under another
 * value is rebuilt from history, so every clone agrees. 3: a move under a
 * scope delivers its decisions.
 */
const HISTORY_RULES = "3"; // 3: notes with unreadable frontmatter are not nodes
/**
 * Where a commit's event numbers start once the history holds a note whose
 * frontmatter can't be read. Rules 2 could count such notes, so a cursor it gave out
 * part-way through a commit (`tf2.<sha>.<n>`) may count events that are gone.
 * Numbered past any of those, the commit is read again from its start, never
 * short. Every other history keeps its numbers.
 */
const REFUSED_NOTE_EVENT_BASE = 1_000_000;

/** The vault's own config file (committed in a git-backed vault). */
const CONFIG_FILE = "brainz.config.json";

/** A tree mode of a plain file (not a symlink, submodule or directory). */
function isRegularFile(mode: string | null | undefined): boolean {
  return mode === "100644" || mode === "100755";
}

/** True for a path (relative, slash-separated) that holds a node: a .md file outside dot-dirs and node_modules. */
export function isNodePath(rel: string): boolean {
  if (!rel.toLowerCase().endsWith(".md")) return false;
  return rel.split("/").every((seg) => !seg.startsWith(".") && seg !== "node_modules");
}

/** A task's lane split into what is committed and what stays host-private (SPEC.md "Lane fields"). */
function splitLane(lane: TaskLane | undefined): { committed: TaskLane | undefined; meta: LaneMeta } {
  if (!lane) return { committed: undefined, meta: {} };
  const { machine, worktree, terminal, updatedAt, ...rest } = lane;
  return {
    committed: normalizeLane(rest),
    meta: {
      ...(machine ? { machine } : {}),
      ...(worktree ? { worktree } : {}),
      ...(terminal ? { terminal } : {}),
      ...(updatedAt ? { heartbeatAt: updatedAt } : {}),
    },
  };
}

/** Whether the configured provider can be expected to work (missing credentials and legacy providers can't). */
function embeddingStatusFor(config: VaultConfig): "ready" | "unavailable" {
  const provider: string = config.embedding?.provider ?? "none";
  if (provider === "openai") {
    // Removed in favor of "cloudflare" (Workers AI). Legacy configs degrade
    // to keyword-only with a hint — never a crash.
    process.stderr.write(
      'brainz: embedding provider "openai" was removed — set "cloudflare" in brainz.config.json (falling back to keyword-only search)\n',
    );
    return "unavailable";
  }
  if (provider === "none") return "unavailable";
  if (provider === "cloudflare" && !(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN)) {
    return "unavailable";
  }
  return "ready";
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function ensureNewline(body: string): string {
  return body.endsWith("\n") ? body : `${body}\n`;
}

interface ConceptRow {
  id: string;
  title: string;
  type: string;
  status: string;
  product: string | null;
  tags: string;
  code_areas: string;
  task_status: string | null;
  taken_by: string | null;
  taken_at: string | null;
  done_at: string | null;
  start_date: string | null;
  end_date: string | null;
  estimate: number | null;
  state: string | null;
  refs: string | null;
  fields: string | null;
  file_path: string;
  created_at: string | null;
  updated_at: string | null;
  body: string;
  hash: string;
  lane_json?: string | null;
}

interface PendingEmbedding {
  id: string;
  text: string;
  hash: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A frontmatter type as parseNote resolves it: a built-in key, else "concept". */
function noteType(value: unknown): string {
  return typeof value === "string" && (ENGINE_CONCEPT_TYPES as readonly string[]).includes(value)
    ? value
    : "concept";
}

function makeSnippet(body: string, maxLen = 200): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length <= maxLen ? flat : `${flat.slice(0, maxLen)}…`;
}

export class Vault {
  readonly dir: string;

  #db: DatabaseType.Database;
  #config: VaultConfig;
  #embeddingStatus: "ready" | "unavailable";
  #embedderPromise: Promise<Embedder | null> | null = null;
  /** Bumped when the embedding settings change: a failure of the old provider says nothing about the new one. */
  #embedderEpoch = 0;
  #closed = false;
  /** In-memory half of the last-accessed throttle (engine AccessThrottle). */
  #accessThrottle = new AccessThrottle();
  /** Set when the vault is a git repository (config `store: "git"`): every write is a commit. */
  #git: GitStore | null = null;
  /**
   * The branch head whose committed config this process uses (git vaults). The
   * index can't stand in for it: the index is shared, so another process may
   * have brought it to a commit this one has never seen.
   */
  #configCommit: string | null = null;
  /** The config file content last reported as not committable (one warning per content). */
  #configWarned: string | null = null;
  /** This process holds the working-tree lock (reentrancy guard). */
  #worktreeBusy = false;
  /** A sync was asked for while the lock was held here: run it before releasing. */
  #worktreeAgain = false;

  /** Where side metadata lives: `.brainz/meta.db` in a git vault, the index otherwise. */
  get #side(): DatabaseType.Database {
    return this.#git?.meta ?? this.#db;
  }

  /** True when the vault is backed by git (every write is a commit). */
  get isGit(): boolean {
    return this.#git !== null;
  }

  /** The commit the index reflects (the branch head after the last sync), or null (no git, or no commits). */
  get rev(): string | null {
    return this.#git ? this.#gitStateGet("indexed_commit") : null;
  }

  /** The branch a git vault reads and writes. */
  get branch(): string | null {
    return this.#git?.branch ?? null;
  }

  /** "ready" while embeddings are (believed) usable; "unavailable" once the
   * provider is "none", missing, or has failed. Extra field beyond SPEC.md. */
  get embeddingStatus(): "ready" | "unavailable" {
    return this.#embeddingStatus;
  }

  private constructor(dir: string, db: DatabaseType.Database, config: VaultConfig) {
    this.dir = dir;
    this.#db = db;
    this.#config = config;
    this.#embeddingStatus = embeddingStatusFor(config);
  }

  /** Open (creating dirs/config if missing) and reindex a vault directory. */
  static async open(dir: string): Promise<Vault> {
    let abs = path.resolve(dir);
    await fsp.mkdir(path.join(abs, "concepts"), { recursive: true });
    await fsp.mkdir(path.join(abs, ".brainz"), { recursive: true });

    const configPath = path.join(abs, "brainz.config.json");
    let config: VaultConfig;
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(await fsp.readFile(configPath, "utf8")) as Partial<VaultConfig>;
      config = {
        ...raw,
        name: typeof raw.name === "string" && raw.name ? raw.name : path.basename(abs),
        embedding: raw.embedding ?? { provider: "cloudflare" },
      };
    } else {
      config = { name: path.basename(abs), embedding: { provider: "cloudflare" } };
      await fsp.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    }

    // A git vault has one spelling: a symlink and the real path index the
    // same rows (its index stores absolute paths).
    if (config.store === "git") abs = await fsp.realpath(abs);
    if (config.store !== "git") {
      const vault = new Vault(abs, openDb(path.join(abs, ".brainz", "index.db")), config);
      await vault.reindex();
      return vault;
    }
    const own = inspectGitDir(abs);
    if (own.state === "damaged") throw damagedGitError(own);
    if (own.state !== "repo") {
      throw new Error(
        `${abs}: brainz.config.json says "store": "git" but the vault has no git repository (.git is missing or has no HEAD, objects and refs) — restore the repository or remove "store"`,
      );
    }
    const repo = new GitRepo(abs, own.dirs);
    const branch = vaultBranch(config, repo);
    const vault = new Vault(abs, openBranchIndex(path.join(abs, ".brainz"), branch), config);
    vault.#git = { repo, branch, meta: openMetaDb(path.join(abs, ".brainz", "meta.db")) };
    await vault.reindex();
    return vault;
  }

  // ---------------------------------------------------------------- indexing

  /** Full rebuild from markdown (source of truth). Unchanged files (by content
   * hash) are skipped; embeddings are only recomputed when the hash changed. */
  async reindex(): Promise<void> {
    if (this.#git) {
      await this.#gitRefresh();
      return;
    }
    const files = this.#scanMarkdownFiles();
    const pending: PendingEmbedding[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      seen.add(file);
      try {
        this.#indexFile(file, pending);
      } catch {
        // Unreadable/unparsable file: skip rather than crash the whole reindex.
      }
    }
    // Drop rows for files that no longer exist.
    const rows = this.#db
      .prepare("SELECT id, file_path FROM concepts")
      .all() as Pick<ConceptRow, "id" | "file_path">[];
    for (const row of rows) {
      if (!seen.has(row.file_path)) this.#removeConcept(row.id);
    }
    await this.#embedPending(pending);
  }

  /** Reindex a single file (or remove its rows if the file is gone). */
  async #reindexFile(filePath: string): Promise<void> {
    if (!fs.existsSync(filePath)) {
      const row = this.#db
        .prepare("SELECT id FROM concepts WHERE file_path = ?")
        .get(filePath) as { id: string } | undefined;
      if (row) this.#removeConcept(row.id);
      return;
    }
    const pending: PendingEmbedding[] = [];
    this.#indexFile(filePath, pending);
    await this.#embedPending(pending);
  }

  #indexFile(filePath: string, pending: PendingEmbedding[]): void {
    const raw = fs.readFileSync(filePath, "utf8");
    this.#indexNote(filePath, raw, sha256(raw), pending);
  }

  /**
   * Index one note's content under `filePath` (absolute). `hash` identifies
   * the content: sha256 of the file in a folder vault, the git blob id in a
   * git vault. Unchanged content (same hash at the same path) is skipped.
   */
  #indexNote(filePath: string, raw: string, hash: string, pending: PendingEmbedding[]): void {
    const existing = this.#db
      .prepare("SELECT id, hash FROM concepts WHERE file_path = ?")
      .get(filePath) as { id: string; hash: string } | undefined;
    // Unchanged: skip, unless a version that still read non-YAML notes indexed it.
    if (existing && existing.hash === hash && hasYamlFrontmatter(raw)) return;

    const fallbackId = path.basename(filePath).replace(/\.md$/i, "");
    let note: ParsedNote;
    try {
      note = parseNote(raw, { fallbackId });
    } catch (err) {
      // Refused for good, not a half-typed edit: what it said before is no longer in the vault.
      if (existing && err instanceof FrontmatterLanguageError) this.#removeConcept(existing.id);
      throw err;
    }
    const { meta, body, wikiLinks, relations, frontmatter, fields } = note;
    const concept: Concept = { ...meta, filePath, body };
    const lane = normalizeLane(frontmatter.lane);
    if (existing && existing.id !== concept.id) this.#removeConcept(existing.id);

    this.#db
      .prepare(
        `INSERT INTO concepts (id, title, type, status, product, tags, code_areas, task_status, taken_by, taken_at, done_at, start_date, end_date, estimate, state, refs, fields, file_path, created_at, updated_at, body, hash, lane_json)
         VALUES (@id, @title, @type, @status, @product, @tags, @code_areas, @task_status, @taken_by, @taken_at, @done_at, @start_date, @end_date, @estimate, @state, @refs, @fields, @file_path, @created_at, @updated_at, @body, @hash, @lane_json)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, type = excluded.type, status = excluded.status,
           product = excluded.product, tags = excluded.tags, code_areas = excluded.code_areas,
           task_status = excluded.task_status, taken_by = excluded.taken_by,
           taken_at = excluded.taken_at, done_at = excluded.done_at,
           start_date = excluded.start_date, end_date = excluded.end_date,
           estimate = excluded.estimate,
           state = excluded.state, refs = excluded.refs, fields = excluded.fields,
           file_path = excluded.file_path,
           created_at = excluded.created_at, updated_at = excluded.updated_at,
           body = excluded.body, hash = excluded.hash, lane_json = excluded.lane_json`,
      )
      .run({
        id: concept.id,
        title: concept.title,
        type: concept.type,
        status: concept.status,
        product: concept.product ?? null,
        tags: JSON.stringify(concept.tags),
        code_areas: JSON.stringify(concept.codeAreas ?? []),
        task_status: concept.taskStatus ?? null,
        taken_by: concept.takenBy ?? null,
        taken_at: concept.takenAt ?? null,
        done_at: concept.doneAt ?? null,
        start_date: concept.startDate ?? null,
        end_date: concept.endDate ?? null,
        estimate: concept.estimate ?? null,
        state: concept.state ?? null,
        refs: concept.refs ? JSON.stringify(concept.refs) : null,
        fields: Object.keys(fields).length > 0 ? JSON.stringify(fields) : null,
        file_path: filePath,
        created_at: concept.createdAt ?? null,
        updated_at: concept.updatedAt ?? null,
        body: concept.body,
        hash,
        lane_json: lane ? JSON.stringify(lane) : null,
      });

    const { rowid } = this.#db
      .prepare("SELECT rowid FROM concepts WHERE id = ?")
      .get(concept.id) as { rowid: number };
    this.#db.prepare("DELETE FROM concepts_fts WHERE rowid = ?").run(rowid);
    this.#db
      .prepare("INSERT INTO concepts_fts (rowid, title, body, tags) VALUES (?, ?, ?, ?)")
      .run(rowid, concept.title, concept.body, concept.tags.join(" "));

    // Rebuild outgoing edges: typed relations + inline wiki-links.
    this.#db.prepare("DELETE FROM edges WHERE from_id = ?").run(concept.id);
    const insertEdge = this.#db.prepare(
      "INSERT OR IGNORE INTO edges (from_id, to_id, relation) VALUES (?, ?, ?)",
    );
    for (const [relation, targets] of Object.entries(relations)) {
      for (const to of targets) insertEdge.run(concept.id, to, relation);
    }
    for (const to of wikiLinks) {
      if (to !== concept.id) insertEdge.run(concept.id, to, "references");
    }

    // Queue embedding only when content changed since the stored vector.
    if ((this.#config.embedding?.provider ?? "none") !== "none") {
      const emb = this.#db
        .prepare("SELECT hash FROM embeddings WHERE id = ?")
        .get(concept.id) as { hash: string } | undefined;
      if (!emb || emb.hash !== hash) {
        pending.push({ id: concept.id, text: `${concept.title}\n\n${concept.body}`, hash });
      }
    }
  }

  #removeConcept(id: string): void {
    const row = this.#db
      .prepare("SELECT rowid FROM concepts WHERE id = ?")
      .get(id) as { rowid: number } | undefined;
    if (row) this.#db.prepare("DELETE FROM concepts_fts WHERE rowid = ?").run(row.rowid);
    this.#db.prepare("DELETE FROM concepts WHERE id = ?").run(id);
    this.#db.prepare("DELETE FROM edges WHERE from_id = ?").run(id);
    this.#db.prepare("DELETE FROM embeddings WHERE id = ?").run(id);
    // A git vault keeps side metadata across a node's removal: a commit can
    // move a node (delete + add), and history can bring it back.
    if (!this.#git) {
      this.#db.prepare("DELETE FROM concept_access WHERE id = ?").run(id);
      this.#db.prepare("DELETE FROM decision_ack WHERE task = ?").run(id);
      this.#accessThrottle.forget(id);
    }
  }

  #scanMarkdownFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
      }
    };
    walk(this.dir);
    return out.sort();
  }

  // -------------------------------------------------------------- embeddings

  async #getEmbedder(): Promise<Embedder | null> {
    if (this.#embeddingStatus === "unavailable") return null;
    this.#embedderPromise ??= createEmbedder(this.#config.embedding ?? { provider: "none" });
    const epoch = this.#embedderEpoch;
    const embedder = await this.#embedderPromise;
    if (!embedder) this.#embedderFailed(epoch);
    return embedder;
  }

  /** Degrade to keyword-only search, unless the settings moved to another provider meanwhile. */
  #embedderFailed(epoch: number): void {
    if (epoch === this.#embedderEpoch) this.#embeddingStatus = "unavailable";
  }

  async #embedPending(pending: PendingEmbedding[]): Promise<void> {
    if (pending.length === 0) return;
    const epoch = this.#embedderEpoch;
    const embedder = await this.#getEmbedder();
    if (!embedder) return;
    const insert = this.#db.prepare(
      `INSERT INTO embeddings (id, vector, hash) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET vector = excluded.vector, hash = excluded.hash`,
    );
    try {
      // Providers batch internally (Cloudflare chunks texts per request).
      const vectors = await embedder.embed(pending.map((p) => p.text));
      pending.forEach((p, j) => {
        const packed = packVector(vectors[j]);
        // better-sqlite3 requires Buffer for BLOBs; this is a no-copy view.
        insert.run(p.id, Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength), p.hash);
      });
    } catch {
      this.#embedderFailed(epoch); // degrade gracefully; keyword search still works
    }
  }

  // ------------------------------------------------------------------ search

  async search(opts: SearchOptions): Promise<SearchHit[]> {
    const mode = opts.mode ?? "hybrid";
    const limit = opts.limit ?? 10;
    const fetchN = Math.max(limit * 3, 50);

    let hits: SearchHit[];
    if (mode === "keyword") {
      hits = this.#keywordSearch(opts.query, fetchN, opts.type);
    } else {
      const semantic = await this.#semanticSearch(opts.query, fetchN, opts.type);
      if (semantic === null) {
        // Embeddings unavailable: hybrid/semantic silently fall back to keyword.
        hits = this.#keywordSearch(opts.query, fetchN, opts.type);
      } else if (mode === "semantic") {
        hits = semantic;
      } else {
        hits = this.#fuse(this.#keywordSearch(opts.query, fetchN, opts.type), semantic);
      }
    }

    const cutoff =
      opts.notAccessedSince !== undefined ? parseNotAccessedSince(opts.notAccessedSince) : undefined;
    return hits
      .filter((h) => this.#matchesFilters(h.concept, opts))
      .filter((h) => cutoff === undefined || isNotAccessedSince(h.concept, cutoff))
      .slice(0, limit);
  }

  #matchesFilters(meta: ConceptMeta, opts: SearchOptions): boolean {
    if (opts.product && meta.product !== opts.product) return false;
    if (opts.type && meta.type !== opts.type) return false;
    if (opts.hideDone && isDoneTask(meta)) return false;
    if (opts.tags && opts.tags.length > 0) {
      const have = new Set(meta.tags);
      if (!opts.tags.every((t) => have.has(t))) return false;
    }
    return true;
  }

  /** `type` filters inside the query (not after the top `limit`), so other types can't crowd it out. */
  #keywordSearch(query: string, limit: number, type?: string): SearchHit[] {
    // Never pass raw user input to MATCH: build an FTS query from tokenized,
    // quoted terms only.
    const terms = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 32);
    if (terms.length === 0) return [];
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
    const rows = (
      type
        ? this.#db
            .prepare(
              `SELECT concepts_fts.rowid AS rowid, bm25(concepts_fts) AS rank,
                      snippet(concepts_fts, 1, '', '', '…', 16) AS snip
               FROM concepts_fts JOIN concepts ON concepts.rowid = concepts_fts.rowid
               WHERE concepts_fts MATCH ? AND concepts.type = ?
               ORDER BY rank LIMIT ?`,
            )
            .all(ftsQuery, type, limit)
        : this.#db
            .prepare(
              `SELECT rowid, bm25(concepts_fts) AS rank,
                      snippet(concepts_fts, 1, '', '', '…', 16) AS snip
               FROM concepts_fts WHERE concepts_fts MATCH ?
               ORDER BY rank LIMIT ?`,
            )
            .all(ftsQuery, limit)
    ) as { rowid: number; rank: number; snip: string | null }[];
    const hits: SearchHit[] = [];
    for (const row of rows) {
      const crow = this.#db
        .prepare("SELECT * FROM concepts WHERE rowid = ?")
        .get(row.rowid) as ConceptRow | undefined;
      if (!crow) continue;
      const meta = this.#rowToMeta(crow);
      hits.push({
        concept: meta,
        score: -row.rank, // bm25: lower is better → negate so higher is better
        snippet: row.snip?.trim() || makeSnippet(crow.body),
      });
    }
    return hits;
  }

  /** Returns null when embeddings are unavailable (caller falls back to keyword). */
  async #semanticSearch(query: string, limit: number, type?: string): Promise<SearchHit[] | null> {
    const epoch = this.#embedderEpoch;
    const embedder = await this.#getEmbedder();
    if (!embedder) return null;
    let queryVec: Float32Array;
    try {
      [queryVec] = await embedder.embed([query]);
    } catch {
      this.#embedderFailed(epoch);
      return null;
    }
    const rows = (
      type
        ? this.#db
            .prepare(
              "SELECT embeddings.id AS id, embeddings.vector AS vector FROM embeddings JOIN concepts ON concepts.id = embeddings.id WHERE concepts.type = ?",
            )
            .all(type)
        : // Vectors outlive an index rebuild (to be reused), so skip those whose concept is gone.
          this.#db.prepare("SELECT id, vector FROM embeddings WHERE id IN (SELECT id FROM concepts)").all()
    ) as { id: string; vector: Buffer }[];
    const scored: { id: string; score: number }[] = [];
    for (const row of rows) {
      scored.push({ id: row.id, score: cosineSim(queryVec, unpackVector(row.vector)) });
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const hits: SearchHit[] = [];
    for (const { id, score } of scored.slice(0, limit)) {
      const concept = this.getConcept(id);
      if (!concept) continue;
      const { body, ...meta } = concept;
      hits.push({ concept: meta, score, snippet: makeSnippet(body) });
    }
    return hits;
  }

  /** Reciprocal rank fusion (k = 60) of two ranked hit lists. */
  #fuse(a: SearchHit[], b: SearchHit[]): SearchHit[] {
    return rrfFuse(a, b, (hit) => hit.concept.id).map((e) => ({ ...e.item, score: e.score }));
  }

  // ------------------------------------------------------------------- reads

  getConcept(id: string): Concept | null {
    const row = this.#db
      .prepare("SELECT * FROM concepts WHERE id = ?")
      .get(id) as ConceptRow | undefined;
    if (!row) return null;
    const fields = row.fields ? (JSON.parse(row.fields) as Record<string, unknown>) : null;
    return { ...this.#rowToMeta(row), body: row.body, ...(fields ? { fields } : {}) };
  }

  #getMeta(id: string): ConceptMeta | null {
    const row = this.#db
      .prepare("SELECT * FROM concepts WHERE id = ?")
      .get(id) as ConceptRow | undefined;
    return row ? this.#rowToMeta(row) : null;
  }

  /** Every concept's last access, for bulk reads (one query instead of one per row). */
  /** The committed lane of an index row (frontmatter `lane`). */
  #committedLane(row: ConceptRow): TaskLane | undefined {
    if (!row.lane_json) return undefined;
    try {
      return normalizeLane(JSON.parse(row.lane_json));
    } catch {
      return undefined;
    }
  }

  /**
   * A row's lane as readers see it: the committed lane plus, in a git vault,
   * the host-private fields and the heartbeat (`updatedAt`) from meta.db.
   */
  #rowLane(row: ConceptRow): TaskLane | undefined {
    const committed = this.#committedLane(row);
    if (!this.#git) return committed;
    const meta = this.#laneMeta(row.id, row.taken_at, committed);
    if (!meta) return committed;
    return normalizeLane({
      ...(committed ?? {}),
      ...(meta.machine ? { machine: meta.machine } : {}),
      ...(meta.worktree ? { worktree: meta.worktree } : {}),
      ...(meta.terminal ? { terminal: meta.terminal } : {}),
      ...(meta.heartbeatAt ? { updatedAt: meta.heartbeatAt } : {}),
    });
  }

  /**
   * A task's meta.db lane fields. A bare heartbeat (engine clearedLane) counts
   * only for the claim it was made for: it is ignored, not deleted, once the
   * task has another, because meta.db is shared by every branch.
   */
  #laneMeta(id: string, takenAt: string | null | undefined, committed: TaskLane | undefined): LaneMeta | undefined {
    const meta = readLaneMeta(this.#git!.meta, id);
    const bare = !committed && !meta?.machine && !meta?.worktree && !meta?.terminal;
    return bare && meta?.claim !== undefined && meta.claim !== (takenAt ?? "") ? undefined : meta;
  }

  /** The claim a heartbeat written now belongs to (LaneMeta.claim). */
  #claimOf(id: string): { claim?: string } {
    const meta = this.#getMeta(id);
    return meta?.taskStatus === "taken" ? { claim: meta.takenAt ?? "" } : {};
  }

  #accessMap(): Map<string, { at: string; by: string }> {
    const rows = this.#side.prepare("SELECT id, at, by FROM concept_access").all() as {
      id: string;
      at: string;
      by: string;
    }[];
    return new Map(rows.map((r) => [r.id, { at: r.at, by: r.by }]));
  }

  /** `access` is a preloaded #accessMap() for bulk reads; otherwise one point lookup. */
  #rowToMeta(row: ConceptRow, access?: Map<string, { at: string; by: string }>): ConceptMeta {
    const meta: ConceptMeta = {
      id: row.id,
      title: row.title,
      type: row.type as ConceptMeta["type"],
      status: row.status as ConceptMeta["status"],
      tags: JSON.parse(row.tags) as string[],
      filePath: row.file_path,
    };
    const codeAreas = JSON.parse(row.code_areas ?? "[]") as string[];
    if (codeAreas.length > 0) meta.codeAreas = codeAreas;
    if (row.task_status !== null && row.task_status !== undefined)
      meta.taskStatus = row.task_status as ConceptMeta["taskStatus"];
    if (row.taken_by !== null && row.taken_by !== undefined) meta.takenBy = row.taken_by;
    if (row.taken_at !== null && row.taken_at !== undefined) meta.takenAt = row.taken_at;
    if (row.done_at !== null && row.done_at !== undefined) meta.doneAt = row.done_at;
    if (row.start_date !== null && row.start_date !== undefined) meta.startDate = row.start_date;
    if (row.end_date !== null && row.end_date !== undefined) meta.endDate = row.end_date;
    if (row.estimate !== null && row.estimate !== undefined) meta.estimate = Number(row.estimate);
    if (row.type === "task") {
      // The effective workflow state (SPEC.md "Task workflows"): every task has one.
      meta.state = effectiveTaskState(
        { ...(meta.taskStatus ? { taskStatus: meta.taskStatus } : {}), ...(row.state ? { state: row.state } : {}) },
        this.taskWorkflow(),
      );
      if (row.refs) {
        try {
          const refs = normalizeRefs(JSON.parse(row.refs));
          if (refs) meta.refs = refs;
        } catch {
          /* mangled refs read as none */
        }
      }
    }
    if (row.product !== null) meta.product = row.product;
    if (row.created_at !== null) meta.createdAt = row.created_at;
    if (row.updated_at !== null) meta.updatedAt = row.updated_at;
    const lane = laneAsRead(meta.taskStatus, this.#rowLane(row));
    if (lane) meta.lane = lane;
    const last = access
      ? access.get(row.id)
      : (this.#side.prepare("SELECT at, by FROM concept_access WHERE id = ?").get(row.id) as
          | { at: string; by: string }
          | undefined);
    if (last) {
      meta.lastAccessedAt = last.at;
      meta.lastAccessedBy = last.by;
    }
    return meta;
  }

  /**
   * Record an access to these concepts (SPEC.md "Last accessed"): get_concept,
   * the ids a briefing returned, a claimed task. Unknown ids are skipped; one
   * concept bumps at most once per ACCESS_THROTTLE_MS per accessor (in-memory
   * throttle + the conditional ACCESS_UPSERT_SQL). Never touches the notes.
   */
  recordAccess(ids: Iterable<string>, by: string | undefined, now: Date = new Date()): void {
    const accessor = normalizeAccessor(by, "local");
    const exists = this.#db.prepare("SELECT 1 FROM concepts WHERE id = ?");
    const known = accessIds(ids).filter((id) => exists.get(id) !== undefined);
    const due = this.#accessThrottle.take(known, accessor, now.getTime());
    if (due.length === 0) return;
    const upsert = this.#side.prepare(ACCESS_UPSERT_SQL);
    this.#side.transaction(() => {
      for (const id of due) upsert.run(...accessUpsertParams(id, now, accessor));
    })();
  }

  edges(): Edge[] {
    const rows = this.#db
      .prepare("SELECT from_id, to_id, relation FROM edges ORDER BY from_id, to_id, relation")
      .all() as { from_id: string; to_id: string; relation: string }[];
    return rows.map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
  }

  listConcepts(filter?: {
    product?: string;
    type?: ConceptType;
    tag?: string;
    /** ISO day/date-time or "30d" (engine parseNotAccessedSince). */
    notAccessedSince?: string;
    /** Only tasks in this state (`open` includes tasks with no status). */
    taskStatus?: TaskStatus;
    /** Leave done tasks out (read surfaces set it unless asked; SPEC.md "Done tasks are hidden"). */
    hideDone?: boolean;
  }): ConceptMeta[] {
    const cutoff =
      filter?.notAccessedSince !== undefined
        ? parseNotAccessedSince(filter.notAccessedSince)
        : undefined;
    const rows = this.#db
      .prepare("SELECT * FROM concepts ORDER BY id")
      .all() as ConceptRow[];
    const access = this.#accessMap();
    return rows
      .map((r) => this.#rowToMeta(r, access))
      .filter((m) => {
        if (filter?.product && m.product !== filter.product) return false;
        if (filter?.type && m.type !== filter.type) return false;
        if (filter?.tag && !m.tags.includes(filter.tag)) return false;
        if (cutoff !== undefined && !isNotAccessedSince(m, cutoff)) return false;
        if (filter?.hideDone && isDoneTask(m)) return false;
        if (filter?.taskStatus && (m.type !== "task" || (m.taskStatus ?? "open") !== filter.taskStatus)) return false;
        return true;
      });
  }

  // ------------------------------------------------------------------- graph

  related(id: string, opts: RelatedOptions = {}): RelatedNode[] {
    return bfsRelated(this.edges(), id, opts, (nodeId) => this.#getMeta(nodeId));
  }

  // ---------------------------------------------------------------- context

  async assembleContext(opts: ContextOptions): Promise<ContextBundle> {
    if (!opts.query && (!opts.ids || opts.ids.length === 0)) {
      throw new Error("assembleContext requires at least one of `query` or `ids`");
    }

    // Seeds: explicit ids first (given order), then search hits ranked by score.
    const seedIds = [...(opts.ids ?? [])];
    if (opts.query) {
      const hits = await this.search({ query: opts.query, product: opts.product, limit: 10, hideDone: opts.hideDone });
      seedIds.push(...hits.map((hit) => hit.concept.id));
    }

    return assembleContext(
      seedIds,
      {
        edges: this.edges(),
        getMeta: (id) => this.#getMeta(id),
        getConcept: (id) => this.getConcept(id),
      },
      { depth: opts.depth, tokenBudget: opts.tokenBudget, product: opts.product, hideDone: opts.hideDone },
    );
  }

  // ----------------------------------------------------------- decision flow

  /**
   * The graph indexed for decision flow (SPEC.md "Decision flow"). Pass one
   * to {@link taskDecisions} when reading several tasks.
   */
  decisionGraph(): DecisionGraph {
    const metas = new Map<string, DecisionFlowConcept>();
    for (const m of this.listConcepts()) {
      // Local notes rarely carry updatedAt: a decision's file mtime dates its last write.
      if (isDecisionType(m.type) && m.updatedAt === undefined) {
        let mtime: string | undefined;
        try {
          mtime = fs.statSync(m.filePath).mtime.toISOString();
        } catch {
          mtime = undefined;
        }
        metas.set(m.id, mtime ? { ...m, updatedAt: mtime } : m);
      } else {
        metas.set(m.id, m);
      }
    }
    return new DecisionGraph(this.edges(), (id) => metas.get(id));
  }

  /** A task's last decision acknowledgement (ack_decisions). */
  decisionAck(taskId: string): { at: string; by: string } | undefined {
    return this.#side.prepare("SELECT at, by FROM decision_ack WHERE task = ?").get(taskId) as
      | { at: string; by: string }
      | undefined;
  }

  /**
   * A task's inherited decisions, the new ones flagged. Locally a decision is
   * new when it was written after the task's mark (takenAt / last ack); there
   * is no feed, so a link added from the scope's side is not flagged.
   * `markOverride` replaces the stored mark (take_task measures from the
   * claim before its own). Null for an unknown id or a non-task.
   */
  taskDecisions(
    taskId: string,
    opts: { markOverride?: { mark: string | undefined }; graph?: DecisionGraph } = {},
  ): TaskDecisionFields | null {
    const meta = this.#getMeta(taskId);
    if (!meta || meta.type !== "task") return null;
    const ack = this.decisionAck(taskId);
    const mark = opts.markOverride ? opts.markOverride.mark : decisionsMark(meta, ack?.at);
    // Mark the whole list, then cap: a new decision never falls outside the cap.
    const flow = (opts.graph ?? this.decisionGraph()).inherited(taskId, Number.POSITIVE_INFINITY);
    const marked = markNewDecisions(flow.decisions, mark);
    return {
      decisions: capDecisions(marked.decisions),
      decisionsTotal: flow.total,
      decisionsSince: marked.since,
      ...(ack ? { decisionsAckedAt: ack.at } : {}),
    };
  }

  /** ack_decisions: record that a task's decisions were read; returns the ids that were new. */
  ackDecisions(taskId: string, by?: string): { task: string; ackedAt: string; acked: string[] } {
    const current = this.taskDecisions(taskId);
    if (!current) {
      const meta = this.#getMeta(taskId);
      throw new Error(meta ? `concept "${taskId}" is not a task` : `no task with id "${taskId}"`);
    }
    const ackedAt = new Date().toISOString();
    this.#side
      .prepare(
        `INSERT INTO decision_ack (task, at, by) VALUES (?, ?, ?)
         ON CONFLICT(task) DO UPDATE SET at = excluded.at, by = excluded.by`,
      )
      .run(taskId, ackedAt, normalizeAccessor(by, "local"));
    return { task: taskId, ackedAt, acked: current.decisionsSince };
  }

  /**
   * The upsert_concept nudge: a decision/constraint linked to no existing
   * concept (suggestedScopes), or any other concept linked to nothing in the
   * graph (suggestedLinks; SPEC.md "Orphan guard").
   */
  async unlinkedDecisionNudge(concept: ConceptMeta & { body?: string }): Promise<DecisionNudge> {
    const linked = this.edges().some((e) => {
      const other = e.from === concept.id ? e.to : e.to === concept.id ? e.from : undefined;
      return other !== undefined && other !== concept.id && this.#getMeta(other) !== null;
    });
    if (linked) return {};
    const query = `${concept.title}\n\n${(concept.body ?? "").slice(0, 400)}`;
    if (!isDecisionType(concept.type)) {
      if (isOrphanExempt(concept)) return {};
      let suggestedLinks: LinkSuggestion[] = [];
      try {
        // Keyword only: a nudge never spends the embedding budget.
        const hits = await this.search({ query, mode: "keyword", limit: 30 });
        const pool = (await Promise.all(hits.map((h) => this.#guardRecord(h.concept.id)))).filter(
          (r): r is TaskGuardRecord => r !== null,
        );
        suggestedLinks = rankLinkSuggestions({ id: concept.id, title: concept.title, type: concept.type, body: concept.body ?? "" }, pool);
      } catch {
        /* suggestions are best-effort */
      }
      return { warning: orphanWarning(concept.id, concept.type, suggestedLinks), suggestedLinks };
    }
    let suggestedScopes: ScopeSuggestion[] = [];
    try {
      const hits = await this.search({ query, mode: "keyword", limit: 20 });
      suggestedScopes = hits
        .filter((h) => h.concept.id !== concept.id && SCOPE_SUGGESTION_TYPES.includes(h.concept.type))
        .slice(0, 3)
        .map((h) => ({ id: h.concept.id, title: h.concept.title, type: h.concept.type }));
    } catch {
      /* suggestions are best-effort */
    }
    return { warning: unlinkedDecisionWarning(concept.id, concept.type, suggestedScopes), suggestedScopes };
  }

  /** The complete_task nudge: an outcome that reads like a decision. */
  outcomeDecisionNudge(taskId: string, outcome: string): DecisionNudge {
    if (!DECISION_OUTCOME_RE.test(outcome)) return {};
    const suggestedScopes = taskScopeSuggestions(this.decisionGraph(), taskId, (id) => this.#getMeta(id));
    return { warning: outcomeDecisionWarning(suggestedScopes), suggestedScopes };
  }

  // ----------------------------------------------------------------- writes

  /**
   * Create or replace a concept note. The orphan invariant (SPEC.md "Orphan
   * guard") applies: a new concept must link to an existing one (one clear
   * suggestion is linked for it, reported as `autoLinked`), and no edit may
   * take the last edge from any concept. A refusal throws an Error whose
   * message is the error line plus the conflict JSON. `allowOrphan` (admin /
   * migration only, logged) skips the check. `baseCommit` (git vaults):
   * the commit the caller read the note at; when the note changed since, the
   * write 3-way merges onto it instead of overwriting, and overlapping body
   * edits throw {@link MergeConflictError}.
   *
   * The resulting typed `fields` and body are checked against the type's
   * schema (SPEC.md "Typed concept schemas") unless `lifecycle` is set: the
   * internal state writes (take, complete, transition, the onboarding/sync
   * summary) keep the stored values and never re-validate, so a concept that
   * fails a newly added schema can still move through its lifecycle.
   */
  async upsertConcept(
    input: UpsertInput & { baseCommit?: string },
    opts: { allowOrphan?: boolean; lifecycle?: boolean } & TransitionContext = {},
  ): Promise<Concept & { autoLinked?: { id: string; relation: string }; rev?: string }> {
    return this.#serialized(() => this.#upsertConceptLocked(input, opts));
  }

  /**
   * Writes that can take an edge away (upsert, delete, a task's create) run
   * one at a time per vault, each checking the orphan invariant and writing
   * with no other such write in between (their own awaits included), so two
   * concurrent writes can't each pass the check and together leave an orphan.
   */
  #writeChain: Promise<unknown> = Promise.resolve();

  #serialized<R>(fn: () => Promise<R>): Promise<R> {
    const run = this.#writeChain.then(fn, fn);
    this.#writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #upsertConceptLocked(
    input: UpsertInput & { baseCommit?: string },
    opts: { allowOrphan?: boolean; lifecycle?: boolean } & TransitionContext,
  ): Promise<Concept & { autoLinked?: { id: string; relation: string }; rev?: string }> {
    const title = input.title?.trim();
    if (!title) throw new Error("upsertConcept requires a non-empty title");
    const id = input.id?.trim() || slugify(title);
    if (!id) throw new Error(`could not derive an id from title: ${JSON.stringify(input.title)}`);
    if (this.#git) return this.#gitUpsert(input, id, title, opts);
    if (input.baseCommit !== undefined) throw new Error(gitStoreRequired("baseCommit"));

    const existing = this.getConcept(id);
    let filePath: string;
    let data: Record<string, unknown>;
    let held: string | null; // the file as it is now, if there is one
    if (existing) {
      filePath = existing.filePath;
      held = await fsp.readFile(filePath, "utf8");
      if (!readable(held)) throw new Error(unreadableNote(id, this.#rel(filePath)));
      data = readFrontmatter(held).frontmatter; // preserve unknown keys
    } else {
      filePath = path.join(this.dir, "concepts", `${id}.md`);
      held = readRegularFile(filePath);
      if (held !== null) assertOwnNote(this.#rel(filePath), held, id);
      data = {};
    }

    const body = input.body.endsWith("\n") ? input.body : `${input.body}\n`;
    // Typed fields (SPEC.md "Typed concept schemas"): the resulting map and
    // body must satisfy the resulting type's schema, else nothing is written.
    // Lifecycle writes keep the stored values and skip the check.
    const type = noteType(input.type ?? data.type);
    const resolvedFields = resolveFieldsInput(input.fields, parseFields(data.fields));
    const fields = opts.lifecycle
      ? (resolvedFields as Record<string, unknown>)
      : assertConceptWrite(type, this.typeSchema(type), resolvedFields, body, this.fieldValidationContext());
    // Absent `fields` leaves the frontmatter key exactly as stored (even a
    // hand-written value that isn't a map); only an explicit input writes it.
    this.#applyUpsertFields(data, { ...input, fields: input.fields === undefined ? undefined : fields }, id, title);

    // Frontmatter may hold a single string per relation (`part_of: auth`): normalised like parseNote.
    const relationsOf = () =>
      normalizeRelations(
        data.relations && typeof data.relations === "object" && !Array.isArray(data.relations)
          ? (data.relations as Record<string, unknown>)
          : {},
      );
    let autoLinked: { id: string; relation: string } | undefined;
    if (opts.allowOrphan) {
      console.warn(`brainz: upsert_concept wrote "${id}" past the orphan guard (allowOrphan)`);
    } else {
      const verdict = checkOrphanWrite(this.orphanView(), { kind: "upsert", id, targets: linkTargetsOf(relationsOf(), body) });
      if (!verdict.ok && verdict.conflict === "unlinked") {
        const suggestions = await this.#linkSuggestions({ id, title, type: String(data.type ?? "concept"), body });
        const pick = pickAutoLink(suggestions, this.taskGuardSettings());
        if (!pick) throw new Error(orphanConflictMessage(verdict, suggestions));
        const rel = relationsOf();
        data.relations = { ...rel, [pick.relation]: [...(rel[pick.relation] ?? []), pick.id] };
        autoLinked = { id: pick.id, relation: pick.relation };
      } else if (!verdict.ok) {
        throw new Error(orphanConflictMessage(verdict));
      }
    }
    const before = this.#taskState(id);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    // Saved by hand since it was read above: one that no longer reads as a note is never replaced.
    const inTheWay = `can't write "${id}": ${this.#rel(filePath)} is in the way (saved meanwhile, or not a regular file); nothing was written`;
    const now = held === null ? null : readRegularFile(filePath);
    if (now !== held && now !== null && (!existing || !readable(now))) throw new Error(inTheWay);
    try {
      // A new file is created exclusively: nothing there is truncated, nor a symlink followed.
      fs.writeFileSync(filePath, serializeNote(data, body), { flag: held === null ? "wx" : "w" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      throw new Error(inTheWay);
    }
    await this.#reindexFile(filePath);
    this.#recordTaskDiff(before, this.#taskState(id), { ...(opts.by ? { by: opts.by } : {}), ...(opts.note ? { note: opts.note } : {}) });

    const saved = this.getConcept(id);
    if (!saved) throw new Error(`failed to index upserted concept: ${id}`);
    return autoLinked ? { ...saved, autoLinked } : saved;
  }

  /** The store as the orphan invariant reads it (engine checkOrphanWrite). */
  orphanView(): OrphanGuardView {
    const edges = this.edges();
    const ids = (this.#db.prepare("SELECT id FROM concepts").all() as { id: string }[]).map((r) => r.id);
    return memoryOrphanView(ids, edges);
  }

  /** Link suggestions for a concept about to be written (keyword search only). */
  async #linkSuggestions(subject: { id: string; title: string; type: string; body: string }): Promise<LinkSuggestion[]> {
    try {
      const hits = await this.search({ query: `${subject.title}\n\n${subject.body.slice(0, 400)}`, mode: "keyword", limit: 30 });
      const pool = (await Promise.all(hits.map((h) => this.#guardRecord(h.concept.id)))).filter(
        (r): r is TaskGuardRecord => r !== null,
      );
      return rankLinkSuggestions(subject, pool);
    } catch {
      return [];
    }
  }

  /**
   * Move a task to another workflow state (SPEC.md "Task workflows"): checks
   * the move against the vault's workflow (throws TransitionError with the
   * allowed list), sets the state's bucket as taskStatus (entering taken
   * records takenBy/takenAt and clears doneAt, entering done records doneAt,
   * entering open clears all three) and records a `transition`
   * line in the task history with `by`, the time and `note`.
   */
  async transitionTask(args: { id: string; to: string; note?: string; by?: string }): Promise<{
    task: Concept;
    from: string;
    to: string;
  }> {
    // A git vault: the check and the write are one commit planned against the
    // head, so two processes can't both move a task from the same state.
    if (this.#git) {
      return this.#commit(async (ctx) => {
        const task = this.getConcept(args.id);
        if (!task) throw new Error(`no task with id "${args.id}"`);
        if (task.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
        const wf = this.taskWorkflow();
        const from = task.state ?? effectiveTaskState(task, wf);
        const target = checkTransition(wf, from, args.to);
        const by = args.by?.trim() || "local";
        const lifecycle = transitionLifecycle(target, task.taskStatus ?? "open", by, new Date().toISOString());
        const note = args.note?.trim();
        const plan = await this.#gitUpsertPlan(
          ctx,
          { id: task.id, title: task.title, body: task.body, state: target.id, ...lifecycle },
          task.id,
          task.title,
          { by, lifecycle: true, ...(note ? { note } : {}) },
        );
        return { ...plan, done: async (rev: string | null) => ({ task: await plan.done(rev), from, to: target.id }) };
      });
    }
    // Read, check and write inside the vault's write chain, so two moves of
    // one task in this process can't both pass the check against the same
    // state (the cloud does the same in one #atomic section).
    return this.#serialized(async () => {
      const task = this.getConcept(args.id);
      if (!task) throw new Error(`no task with id "${args.id}"`);
      if (task.type !== "task") throw new Error(`concept "${args.id}" is not a task`);
      const wf = this.taskWorkflow();
      const from = task.state ?? effectiveTaskState(task, wf);
      const target = checkTransition(wf, from, args.to);
      const by = args.by?.trim() || "local";
      const now = new Date().toISOString();
      const lifecycle = transitionLifecycle(target, task.taskStatus ?? "open", by, now);
      const note = args.note?.trim();
      const saved = await this.#upsertConceptLocked(
        { id: task.id, title: task.title, body: task.body, state: target.id, ...lifecycle },
        { by, lifecycle: true, ...(note ? { note } : {}) },
      );
      return { task: saved, from, to: target.id };
    });
  }

  /** Write an upsert's fields into frontmatter `data` (undefined keeps, null clears claim/dates/estimate). */
  #applyUpsertFields(data: Record<string, unknown>, input: UpsertInput, id: string, title: string): void {
    // Read before the type is overwritten: a new note, or one retyped to task, creates the task.
    const wasTask = data.type === "task";
    const before = { type: data.type, task_status: data.task_status };
    data.id = id;
    data.title = title;
    if (input.type !== undefined) data.type = input.type;
    else if (data.type === undefined) data.type = "concept";
    if (input.status !== undefined) data.status = input.status;
    else if (data.status === undefined) data.status = "active";
    if (input.product !== undefined) data.product = input.product;
    if (input.tags !== undefined) data.tags = input.tags;
    if (input.codeAreas !== undefined) data.code_areas = input.codeAreas;
    // Workflow state + refs (SPEC.md "Task workflows"): validated against the
    // vault's workflow (throws TaskFieldsError); an explicit state sets the
    // bucket, and a bucket change by any other path clears a stale state.
    const resolved = resolveTaskWrite(this.taskWorkflow(), {
      type: String(data.type),
      prevStatus: TASK_BUCKETS.includes(data.task_status as TaskStatus) ? (data.task_status as TaskStatus) : null,
      prevState: typeof data.state === "string" ? data.state : null,
      input,
      isNew: !wasTask,
    });
    if (resolved.taskStatus !== null) data.task_status = resolved.taskStatus;
    if (resolved.state !== null) data.state = resolved.state;
    else delete data.state;
    if (input.refs === null || data.type !== "task") delete data.refs;
    else if (input.refs !== undefined) data.refs = normalizeRefs(input.refs);
    if (data.refs === undefined) delete data.refs;
    for (const [key, value] of [
      ["taken_by", input.takenBy],
      ["taken_at", input.takenAt],
      ["done_at", input.doneAt],
      ["start_date", input.startDate],
      ["end_date", input.endDate],
      ["estimate", input.estimate],
    ] as const) {
      if (value === null) delete data[key];
      else if (value !== undefined) data[key] = value;
    }
    dropStaleClaim(data, before);
    if (input.relations !== undefined) data.relations = input.relations;
    if (input.fields === null || (input.fields && Object.keys(input.fields).length === 0)) delete data.fields;
    else if (input.fields !== undefined) data.fields = input.fields;
  }

  /**
   * Delete a concept: remove its markdown file and its index rows (concept,
   * FTS, edges, embedding). Idempotent — deleting an id that doesn't exist is a
   * no-op that returns `{ deleted: false }`.
   */
  async deleteConcept(
    id: string,
    opts: { reparentTo?: string } = {},
  ): Promise<{ deleted: boolean; reparented?: string[] }> {
    return this.#serialized(() => this.#deleteConceptLocked(id, opts));
  }

  async #deleteConceptLocked(
    id: string,
    opts: { reparentTo?: string },
  ): Promise<{ deleted: boolean; reparented?: string[] }> {
    if (this.#git) return this.#gitDelete(id, opts);
    const existing = this.getConcept(id);
    if (!existing) return { deleted: false };
    // The orphan invariant: no neighbour may be left linked to nothing,
    // unless reparentTo links them elsewhere first (SPEC.md "Orphan guard").
    const verdict = checkOrphanWrite(this.orphanView(), {
      kind: "delete",
      id,
      ...(opts.reparentTo !== undefined ? { reparentTo: opts.reparentTo } : {}),
    });
    if (!verdict.ok) throw new Error(orphanConflictMessage(verdict));
    for (const n of verdict.reparent ?? []) await this.#linkLocked(n, opts.reparentTo!, "related_to");
    const before = this.#taskState(id);
    await fsp.rm(existing.filePath, { force: true });
    // File is gone → #reindexFile drops the concept's rows (and its edges/FTS/
    // embedding via #removeConcept).
    await this.#reindexFile(existing.filePath);
    this.#recordTaskDiff(before, null);
    return verdict.reparent && verdict.reparent.length > 0 ? { deleted: true, reparented: verdict.reparent } : { deleted: true };
  }

  async link(from: string, to: string, relation = "related_to"): Promise<void> {
    return this.#serialized(() => this.#linkLocked(from, to, relation));
  }

  /** link() inside the write chain (delete's re-parent calls it from there; the public link() queues). */
  async #linkLocked(from: string, to: string, relation: string): Promise<void> {
    if (this.#git) return this.#gitLink(from, to, relation);
    const source = this.getConcept(from);
    if (!source) throw new Error(`unknown concept: ${from}`);

    const raw = await fsp.readFile(source.filePath, "utf8");
    const parsed = readFrontmatter(raw);
    const data = parsed.frontmatter;
    const relations =
      data.relations && typeof data.relations === "object" && !Array.isArray(data.relations)
        ? { ...(data.relations as Record<string, unknown>) }
        : {};
    const current = relations[relation];
    const list = Array.isArray(current)
      ? current.map((v) => String(v))
      : typeof current === "string" && current
        ? [current]
        : [];
    if (!list.includes(to)) list.push(to);
    relations[relation] = list;
    data.relations = relations;

    const before = this.#taskState(from);
    await fsp.writeFile(source.filePath, serializeNote(data, parsed.content));
    await this.#reindexFile(source.filePath);
    this.#recordTaskDiff(before, this.#taskState(from));
  }

  // ---------------------------------------------------------- task history

  /** Path of the append-only task history log (vault content, not derived). */
  get taskEventsPath(): string {
    return path.join(this.dir, "history", "task-events.jsonl");
  }

  /** A task's burndown state (snapshot + the meta/edges it came from); snap is null for non-tasks. */
  #taskState(id: string): { meta: ConceptMeta; edges: Edge[]; snap: TaskSnapshot | null } | null {
    const meta = this.#getMeta(id);
    if (!meta) return null;
    const edges = (
      this.#db
        .prepare("SELECT from_id, to_id, relation FROM edges WHERE from_id = ?")
        .all(id) as { from_id: string; to_id: string; relation: string }[]
    ).map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    return { meta: this.#datedMeta(meta), edges, snap: taskSnapshot(meta, edges) };
  }

  /**
   * Task meta with `createdAt` filled from the note's file birth time when the
   * frontmatter lacks it. Folder vaults only: a git vault's history comes from
   * its commits alone, and the files of a fresh clone are born at the clone.
   */
  #datedMeta(m: ConceptMeta): ConceptMeta {
    if (this.#git || m.type !== "task" || m.createdAt) return m;
    const born = fileBirth(m.filePath);
    return born === undefined ? m : { ...m, createdAt: born };
  }

  #recordTaskDiff(
    before: { meta: ConceptMeta; edges: Edge[]; snap: TaskSnapshot | null } | null,
    after: { meta: ConceptMeta; snap: TaskSnapshot | null } | null,
    ctx: TransitionContext = {},
  ): void {
    if (claimEnded(before?.meta, after?.meta)) this.#side.prepare(END_CLAIM_REQUESTS_SQL).run(before!.meta.id);
    const at = new Date().toISOString();
    const events: object[] = diffTaskEvents(before?.snap ?? null, after?.snap ?? null, at);
    // A workflow state change (SPEC.md "Task workflows"), whichever path made
    // it: a `transition` line burndown ignores (taskEvents() filters by kind).
    const from = before?.meta.type === "task" ? before.meta.state : undefined;
    const to = after?.meta.type === "task" ? after.meta.state : undefined;
    if (before?.snap && after?.snap && to !== undefined && from !== to) {
      events.push({
        at,
        task: after.meta.id,
        kind: "transition",
        ...(from !== undefined ? { from } : {}),
        to,
        ...(ctx.by ? { by: ctx.by } : {}),
        ...(ctx.note ? { note: ctx.note } : {}),
      });
    }
    if (events.length === 0) return;
    // Any recorded change overwrites (or deletes) the frontmatter backfill
    // reads: status, claim, memberships, estimate. First persist the history
    // it can still rebuild (a note from before the log has none recorded), so
    // its past contribution survives the edit. `before` was captured while the
    // note still had those fields, so its file dates it too. Once the log
    // agrees with the frontmatter this adds nothing.
    // Strictly append-only (several processes may write this log): the
    // synthesized pre-log events carry `backfilled`, which keeps their replay
    // order however they land in the file (engine sortTaskEvents).
    const missing = before?.snap
      ? missingTaskHistory(
          before.meta,
          before.edges,
          this.taskEvents().filter((e) => e.task === before.meta.id),
        )
      : [];
    fs.mkdirSync(path.dirname(this.taskEventsPath), { recursive: true });
    fs.appendFileSync(
      this.taskEventsPath,
      [...missing, ...events].map((e) => `${JSON.stringify(e)}\n`).join(""),
    );
  }

  /** The recorded task history (malformed lines are skipped), in file order. */
  taskEvents(): TaskEvent[] {
    if (this.#git) return this.#loggedTaskEvents();
    let raw: string;
    try {
      raw = fs.readFileSync(this.taskEventsPath, "utf8");
    } catch {
      return [];
    }
    const kinds = new Set<string>(TASK_EVENT_KINDS);
    const out: TaskEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Partial<TaskEvent>;
        if (
          typeof e.at === "string" &&
          typeof e.task === "string" &&
          typeof e.kind === "string" &&
          kinds.has(e.kind) &&
          !Number.isNaN(Date.parse(e.at))
        ) {
          if (e.backfilled !== undefined && e.backfilled !== true) delete e.backfilled;
          out.push(e as TaskEvent);
        }
      } catch {
        /* skip a torn or hand-mangled line */
      }
    }
    return out;
  }

  /**
   * Burndown metrics for a scope (SPEC.md "Burndown"). A task note with no
   * `createdAt` frontmatter is dated by its file's birth time for backfill
   * (in a git vault, by the commits that made it).
   */
  burndown(opts: BurndownOptions = {}, now: Date = new Date()): BurndownResult {
    const concepts = this.listConcepts().map((m) => this.#datedMeta(m));
    return computeBurndown({
      ...opts,
      concepts,
      edges: this.edges(),
      events: this.taskEvents(),
      now,
    });
  }

  // ------------------------------------------------------------------ watch

  watch(onChange?: () => void): () => void {
    const watcher = chokidarWatch(this.dir, {
      ignored: (p: string) =>
        p.split(path.sep).some((seg) => seg === ".brainz" || seg === "node_modules" || seg === ".git"),
      ignoreInitial: true,
    });
    const pendingPaths = new Set<string>();
    let timer: NodeJS.Timeout | null = null;
    const configPath = path.join(this.dir, CONFIG_FILE);
    const schedule = (p: string): void => {
      // In a git vault a hand edit to the settings is committed like a note's.
      const isConfig = this.#git !== null && path.resolve(p) === configPath;
      if (!isConfig && !p.toLowerCase().endsWith(".md")) return;
      pendingPaths.add(path.resolve(p));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const paths = [...pendingPaths];
        pendingPaths.clear();
        void (async () => {
          if (this.#git) {
            // A git vault commits hand edits (and catches up with the branch).
            try {
              await this.#gitRefresh();
            } catch {
              // keep watching
            }
            onChange?.();
            return;
          }
          for (const fp of paths) {
            try {
              await this.#reindexFile(fp);
            } catch {
              // keep watching even if one file fails
            }
          }
          onChange?.();
        })();
      }, 200);
    };
    watcher.on("add", schedule);
    watcher.on("change", schedule);
    watcher.on("unlink", schedule);
    // A git vault also follows its branch: commits from other processes (or
    // a human's git commit) move the ref without touching a note here.
    let poll: NodeJS.Timeout | null = null;
    if (this.#git) {
      const g = this.#git;
      let busy = false;
      poll = setInterval(() => {
        if (busy || this.#closed) return;
        let head: string | null;
        try {
          head = g.repo.refs.readSync(g.branch);
        } catch {
          return;
        }
        // Another process may have indexed the head already: this one still
        // has its settings to load and its caller to tell.
        if (head === this.rev && head === this.#configCommit) return;
        busy = true;
        void (async () => {
          try {
            await this.#syncIndex();
            await this.#syncWorktree();
            onChange?.();
          } catch {
            // keep watching
          } finally {
            busy = false;
          }
        })();
      }, 500);
    }
    return () => {
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      void watcher.close();
    };
  }

  // ------------------------------------------------------------------- misc

  stats(): VaultStats {
    const concepts = (
      this.#db.prepare("SELECT COUNT(*) AS n FROM concepts").get() as { n: number }
    ).n;
    const edgeCount = (
      this.#db.prepare("SELECT COUNT(*) AS n FROM edges").get() as { n: number }
    ).n;
    const products = (
      this.#db
        .prepare(
          "SELECT DISTINCT product FROM concepts WHERE product IS NOT NULL ORDER BY product",
        )
        .all() as { product: string }[]
    ).map((r) => r.product);
    const tagSet = new Set<string>();
    for (const row of this.#db.prepare("SELECT tags FROM concepts").all() as { tags: string }[]) {
      for (const tag of JSON.parse(row.tags) as string[]) tagSet.add(tag);
    }
    const byType: Record<string, number> = {};
    for (const row of this.#db
      .prepare("SELECT type, COUNT(*) AS n FROM concepts GROUP BY type ORDER BY type")
      .all() as { type: string; n: number }[]) {
      byType[row.type] = row.n;
    }
    const openTasks = (
      this.#db
        .prepare(
          "SELECT COUNT(*) AS n FROM concepts WHERE type = 'task' AND (task_status IS NULL OR task_status = 'open')",
        )
        .get() as { n: number }
    ).n;
    const orphanIds = this.orphans();
    return {
      concepts,
      edges: edgeCount,
      products,
      tags: [...tagSet].sort(),
      byType,
      onboarded: this.onboardedAt !== null,
      openTasks,
      orphans: orphanIds.length,
      orphanIds: orphanIds.slice(0, ORPHAN_LIST_LIMIT),
    };
  }

  /** Ids of concepts with no edge to or from another existing concept, sorted. */
  orphans(): string[] {
    const metas = this.#db.prepare("SELECT id, type, task_status FROM concepts").all() as {
      id: string;
      type: string;
      task_status: string | null;
    }[];
    return findOrphansFromEdges(
      metas.map((m) => ({ id: m.id, type: m.type, taskStatus: (m.task_status ?? undefined) as TaskStatus | undefined })),
      this.edges(),
    );
  }

  // -------------------------------------------------------------- onboarding

  /** ISO timestamp of onboarding completion (brainz.config.json), or null. */
  get onboardedAt(): string | null {
    return typeof this.#config.onboardedAt === "string" && this.#config.onboardedAt
      ? this.#config.onboardedAt
      : null;
  }

  /** Persist (or clear, with null) the onboarded timestamp in brainz.config.json. */
  async setOnboardedAt(iso: string | null): Promise<void> {
    await this.#updateConfig((config) => {
      if (iso === null) delete config.onboardedAt;
      else config.onboardedAt = iso;
    });
  }

  /**
   * Complete onboarding: store the summary as the spec-type
   * `product-onboarding-summary` concept and mark the vault onboarded.
   * Onboarding IS the initial sync point, so last_synced_at is stamped too.
   */
  async completeOnboarding(summary: string): Promise<Concept> {
    const text = summary.trim();
    if (!text) throw new Error("completeOnboarding requires a non-empty summary");
    const saved = await this.upsertConcept({
      id: ONBOARDING_SUMMARY_ID,
      title: "Product onboarding summary",
      type: "spec",
      body: text,
    }, { lifecycle: true });
    const now = new Date().toISOString();
    await this.setOnboardedAt(now);
    await this.setLastSyncedAt(now);
    return saved;
  }

  // --------------------------------------------------------------------- sync

  /** ISO timestamp of the last sync (or initial onboarding), or null. */
  get lastSyncedAt(): string | null {
    return typeof this.#config.lastSyncedAt === "string" && this.#config.lastSyncedAt
      ? this.#config.lastSyncedAt
      : null;
  }

  /** Persist (or clear, with null) the last-synced timestamp in brainz.config.json. */
  async setLastSyncedAt(iso: string | null): Promise<void> {
    await this.#updateConfig((config) => {
      if (iso === null) delete config.lastSyncedAt;
      else config.lastSyncedAt = iso;
    });
  }

  /**
   * Complete a sync: APPEND the summary to the running sync log on the
   * `product-onboarding-summary` concept (never overwrite) and stamp
   * last_synced_at as the new drift baseline.
   */
  async completeSync(summary: string): Promise<Concept> {
    const text = summary.trim();
    if (!text) throw new Error("completeSync requires a non-empty summary");
    const stamp = new Date().toISOString();
    const existing = this.getConcept(ONBOARDING_SUMMARY_ID);
    const prior = existing?.body?.trimEnd();
    const note = `## Sync ${stamp}\n\n${text}`;
    const body = prior ? `${prior}\n\n${note}` : note;
    const saved = await this.upsertConcept({
      id: ONBOARDING_SUMMARY_ID,
      title: "Product onboarding summary",
      type: "spec",
      body,
    }, { lifecycle: true });
    await this.setLastSyncedAt(stamp);
    return saved;
  }

  // ---------------------------------------------------------------- dreaming

  /** Start of the last completed dream sweep (brainz.config.json), or null. */
  get lastDreamAt(): string | null {
    return typeof this.#config.lastDreamAt === "string" && this.#config.lastDreamAt
      ? this.#config.lastDreamAt
      : null;
  }

  /** Every dreaming setting, defaults filled in and clamped to bounds. */
  dreamSettings(): DreamSettings {
    return normalizeDreamSettings(this.#config.dreaming);
  }

  /** The schedule part of the settings: on by default, 24h cadence. */
  dreamConfig(): { enabled: boolean; cadenceHours: number } {
    const { enabled, cadenceHours } = this.dreamSettings();
    return { enabled, cadenceHours };
  }

  /** Merge a settings change into brainz.config.json `dreaming` (nested objects field by field). */
  async configureDreaming(patch: DreamSettingsPatch): Promise<DreamSettings> {
    let next = patchDreamSettings(this.dreamSettings(), patch);
    await this.#updateConfig((config) => {
      next = patchDreamSettings(normalizeDreamSettings(config.dreaming), patch);
      config.dreaming = next;
    });
    return next;
  }

  // ---------------------------------------------------------- task workflow

  /**
   * The parsed workflow and the raw config value it came from: the row-to-meta
   * step reads the workflow once per task row, so it is parsed once per config
   * value (a configure or a config reload stores a new object, which misses).
   */
  #workflowCache: { raw: unknown; wf: TaskWorkflow } | null = null;

  /** The vault's task workflow (brainz.config.json `taskWorkflow`; an absent or invalid one is the default). */
  taskWorkflow(): TaskWorkflow {
    const raw = this.#config.taskWorkflow;
    if (this.#workflowCache && this.#workflowCache.raw === raw) return this.#workflowCache.wf;
    const wf = workflowOrDefault(raw);
    this.#workflowCache = { raw, wf };
    return wf;
  }

  /** Whether the vault uses the built-in open/taken/done workflow. */
  get hasDefaultWorkflow(): boolean {
    return isDefaultWorkflow(this.taskWorkflow());
  }

  /**
   * Replace the task workflow in brainz.config.json (validated; throws
   * WorkflowConfigError), or with null go back to the default. Tasks keep
   * their stored state; one the new workflow lacks reads as its bucket's
   * first state. A folder vault logs a `transition` for every task whose
   * effective state this changes (a git vault's history is its commits, and
   * this one changes no task).
   */
  async configureTaskWorkflow(raw: unknown): Promise<TaskWorkflow> {
    const parsed = raw === null ? null : parseWorkflow(raw);
    const save = () =>
      this.#updateConfig((config) => {
        if (parsed === null) delete config.taskWorkflow;
        else config.taskWorkflow = parsed;
      });
    if (this.#git) {
      await save();
      return this.taskWorkflow();
    }
    const next = workflowOrDefault(parsed ?? undefined);
    const at = new Date().toISOString();
    const stored = this.#db.prepare("SELECT id, task_status, state FROM concepts WHERE type = 'task' ORDER BY id").all() as Pick<
      ConceptRow,
      "id" | "task_status" | "state"
    >[];
    const moved = stored.flatMap((t) => {
      const task = {
        ...(t.task_status ? { taskStatus: t.task_status as NonNullable<ConceptMeta["taskStatus"]> } : {}),
        ...(t.state ? { state: t.state } : {}),
      };
      const from = effectiveTaskState(task, this.taskWorkflow());
      const to = effectiveTaskState(task, next);
      return from === to ? [] : [{ at, task: t.id, kind: "transition", from, to, note: "workflow changed" }];
    });
    // History first: saved the other way round, a failed append would lose the
    // moves (a retry starts from the new states). If the settings then can't be
    // saved, the moves are logged back; the shared log is only ever appended to.
    const append = (events: object[]): void => {
      if (events.length === 0) return;
      fs.mkdirSync(path.dirname(this.taskEventsPath), { recursive: true });
      fs.appendFileSync(this.taskEventsPath, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    };
    const before = this.#config.taskWorkflow;
    append(moved);
    try {
      await save();
    } catch (err) {
      if (before === undefined) delete this.#config.taskWorkflow;
      else this.#config.taskWorkflow = before;
      append(moved.map((e) => ({ ...e, from: e.to, to: e.from, note: "workflow change not saved" })));
      throw err;
    }
    return this.taskWorkflow();
  }

  // -------------------------------------------------------------- task guard

  /** The create_task guard settings (brainz.config.json `taskGuard`), defaults filled in. */
  taskGuardSettings(): TaskGuardSettings {
    return normalizeTaskGuardSettings(this.#config.taskGuard);
  }

  /** Merge a change into brainz.config.json `taskGuard`. */
  async configureTaskGuard(patch: Partial<TaskGuardSettings>): Promise<TaskGuardSettings> {
    let next = patchTaskGuardSettings(this.taskGuardSettings(), patch);
    await this.#updateConfig((config) => {
      next = patchTaskGuardSettings(normalizeTaskGuardSettings(config.taskGuard), patch);
      config.taskGuard = next;
    });
    return next;
  }

  // --------------------------------------------------------- typed schemas

  /** The type's schema (brainz.config.json `typeSchemas.<type>`), or null when schemaless. */
  typeSchema(type: string): TypeSchema | null {
    const stored = this.#config.typeSchemas?.[type];
    if (!stored) return null;
    try {
      // Stored: a pattern the matcher now refuses stays (and fails closed on a write) instead of dropping the schema.
      return normalizeTypeSchema(stored, Number.isInteger(stored.version) ? stored.version : 1, { stored: true });
    } catch {
      // A hand-edited schema that no longer parses is ignored (schemaless), never a crash.
      return null;
    }
  }

  /** Every configured type schema, by type key. */
  typeSchemas(): Record<string, TypeSchema> {
    const out: Record<string, TypeSchema> = {};
    for (const key of Object.keys(this.#config.typeSchemas ?? {})) {
      const s = this.typeSchema(key);
      if (s) out[key] = s;
    }
    return out;
  }

  /**
   * Per-vault inputs a schema may reference (`x-enumFrom`): the vault's task
   * workflow states as `taskStates` (engine workflowEnums).
   */
  fieldValidationContext(): FieldValidationContext {
    return { enums: workflowEnums(this.taskWorkflow()) };
  }

  /**
   * Set (or with null, remove) a type's schema in brainz.config.json. The
   * version is the previous one + 1. Local vaults have no custom types, so the
   * key must be a built-in type. Returns the saved schema and the existing
   * concepts of the type that fail it (reported, never changed).
   */
  async setTypeSchema(
    type: string,
    input: unknown,
  ): Promise<{
    type: string;
    schema: TypeSchema | null;
    count: number;
    violations: SchemaViolation[];
    schemaErrors?: FieldError[];
  }> {
    if (!(ENGINE_CONCEPT_TYPES as readonly string[]).includes(type)) {
      throw new Error(
        `unknown type "${type}": local vaults carry the built-in types only (${ENGINE_CONCEPT_TYPES.join(", ")})`,
      );
    }
    // Check the schema before anything is written (an invalid one throws).
    normalizeTypeSchema(input, 1);
    let schema: TypeSchema | null = null;
    // Through #updateConfig: a commit ("Update vault settings") in a git vault,
    // applied to the config at the head, so it never drops another setting.
    await this.#updateConfig((config) => {
      // The version only ever goes up, removal included: the last one is kept
      // in `typeSchemaVersions` even after the schema itself is cleared.
      const prev = config.typeSchemas?.[type];
      const last = Math.max(
        prev && Number.isInteger(prev.version) ? prev.version : 0,
        Number.isInteger(config.typeSchemaVersions?.[type]) ? config.typeSchemaVersions![type] : 0,
      );
      const version = last + 1;
      config.typeSchemaVersions = { ...(config.typeSchemaVersions ?? {}), [type]: version };
      schema = normalizeTypeSchema(input, version);
      const all = { ...(config.typeSchemas ?? {}) };
      if (schema) all[type] = schema;
      else delete all[type];
      if (Object.keys(all).length > 0) config.typeSchemas = all;
      else delete config.typeSchemas;
    });
    return { type, schema, ...this.schemaViolations(type) };
  }

  /** The concepts of `type` that fail its current schema (none when schemaless). */
  schemaViolations(type: string): { count: number; violations: SchemaViolation[]; schemaErrors?: FieldError[] } {
    const rows = this.#db
      .prepare("SELECT id, title, body, fields FROM concepts WHERE type = ? ORDER BY id")
      .all(type) as { id: string; title: string; body: string; fields: string | null }[];
    return findSchemaViolations(
      this.typeSchema(type),
      rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        fields: r.fields ? (JSON.parse(r.fields) as Record<string, unknown>) : {},
      })),
      this.fieldValidationContext(),
    );
  }

  /**
   * `create_task` through the engine guard (SPEC.md "create_task guard"):
   * never overwrites, refuses similar tasks with candidates, and resolves
   * with `duplicateOf` / `force`. Used by the stdio MCP server and the CLI.
   */
  async createTask(req: CreateTaskRequest, opts: { allowOrphan?: boolean } = {}): Promise<CreateTaskOutcome<Concept>> {
    const outcome = this.#git
      ? await this.#gitCreateTask(req, opts.allowOrphan === true)
      : await runCreateTask<Concept>(
      req,
      {
        get: (id) => this.#guardRecord(id),
        isEmpty: () => this.orphanView().conceptCount() === 0,
        search: async (query, limit, type) =>
          (await this.search({ query, limit, ...(type ? { type } : {}) })).map((h) => ({ id: h.concept.id })),
        cosine: (text, ids) => this.#cosineTo(text, ids),
        commitCreate: (base, fields, { unique }) =>
          this.#serialized(() => this.#commitTaskCreate(base, fields, unique, opts.allowOrphan === true)),
        // On the write chain too: a merge rewrites the task's relations, which
        // must not race a delete's re-parent link (orphan invariant).
        commitMerge: (id, plan) => this.#withTaskLock(id, () => this.#serialized(() => this.#commitTaskMerge(id, plan))),
        serialize: this.#createQueue,
        checkFields: (fields, body) =>
          conceptWriteRefusal("task", this.typeSchema("task"), fields, body, this.fieldValidationContext()),
      },
      { settings: this.taskGuardSettings(), allowOrphan: opts.allowOrphan === true, workflow: this.taskWorkflow() },
    );
    // The orphan guard's escape hatch is logged (SPEC.md "Orphan guard").
    if (outcome.ok && outcome.unlinked) console.warn(`brainz: create_task wrote an unlinked task (allowOrphan): ${outcome.task.id}`);
    return outcome;
  }

  /**
   * create_task's check-and-commit, one at a time in this process (engine
   * TaskGuardHost.serialize): near-duplicates sent together are refused
   * `similar` like ones sent in turn. Another process writing the same vault
   * can still interleave on a folder vault (dreaming's merge pass catches those); a
   * git-backed vault re-runs the guard against the head it commits on.
   */
  #createQueue = createSerialQueue();

  /**
   * create_task on a git vault: the guard's similarity check and the create
   * are planned against the same head, and a create whose CAS loses re-runs
   * the whole guard against the new head, so of two near-duplicates created
   * at once the second is refused (spec-git-native-datamodel section 6).
   */
  async #gitCreateTask(req: CreateTaskRequest, allowOrphan: boolean): Promise<CreateTaskOutcome<Concept>> {
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const guardHead = await this.#syncIndex();
      try {
        return await runCreateTask<Concept>(
          req,
          {
            get: (id) => this.#guardRecord(id),
            isEmpty: () => this.orphanView().conceptCount() === 0,
            search: async (query, limit, type) =>
              (await this.search({ query, limit, ...(type ? { type } : {}) })).map((h) => ({ id: h.concept.id })),
            cosine: (text, ids) => this.#cosineTo(text, ids),
            commitCreate: (base, fields, { unique }) => this.#gitCommitTaskCreate(base, fields, unique, guardHead, allowOrphan),
            commitMerge: (id, plan) => this.#gitCommitTaskMerge(id, plan),
            // The task type's schema, checked before any commit (SPEC.md "Typed concept schemas").
            checkFields: (fields, body) =>
              conceptWriteRefusal("task", this.typeSchema("task"), fields, body, this.fieldValidationContext()),
            // In this process too, one create at a time (no wasted re-plans).
            serialize: this.#createQueue,
          },
          { settings: this.taskGuardSettings(), allowOrphan, workflow: this.taskWorkflow() },
        );
      } catch (err) {
        if (!(err instanceof HeadMoved)) throw err;
      }
    }
    throw new Error("the vault kept changing while the task was created; retry");
  }

  async #gitCommitTaskCreate(
    base: string,
    fields: TaskCreateFields,
    unique: boolean,
    guardHead: string | null,
    allowOrphan: boolean,
  ): Promise<{ task: Concept } | { existing: TaskGuardRecord } | { unlinked: true }> {
    const title = fields.title.trim();
    return this.#commit<{ task: Concept } | { existing: TaskGuardRecord } | { unlinked: true }>(async (ctx) => {
      const now = new Date().toISOString();
      // The guard checked against `guardHead`; a newer head needs a new check.
      if (ctx.head !== guardHead) throw new HeadMoved();
      for (let n = 1; n < 10_000; n++) {
        const id = taskIdCandidate(base, n);
        if (await ctx.readNode(id)) {
          if (!unique) return { result: { existing: (await this.#guardRecord(id))! } };
          continue;
        }
        // A file the index doesn't hold (its frontmatter can't be read) is never overwritten.
        const notePath = nodePath({ id, type: "task", createdAt: now });
        if ((await ctx.readText(notePath)) !== null || this.#unreadableInWorktree(notePath) !== null) {
          if (!unique) return { result: { existing: await this.#fileClaimant(this.#abs(notePath), id) } };
          continue;
        }
        // The orphan invariant against the head this commit lands on.
        if (!allowOrphan) {
          const verdict = checkOrphanWrite(this.orphanView(), {
            kind: "upsert",
            id,
            targets: linkTargetsOf(fields.relations, ensureNewline(fields.body)),
          });
          if (!verdict.ok) return { result: { unlinked: true } };
        }
        const data: Record<string, unknown> = {};
        this.#applyUpsertFields(data, { ...fields, id }, id, title);
        data.createdAt = now;
        data.updatedAt = now;
        return {
          writes: [{ path: notePath, content: canonicalNote(data, ensureNewline(fields.body)) }],
          op: "create",
          actor: this.actor,
          summary: `Create task ${id}`,
          nodes: [id],
          done: () => ({ task: this.#savedConcept(id) }),
        };
      }
      throw new Error(`no free task id for "${base}"`);
    });
  }

  async #gitCommitTaskMerge(
    id: string,
    plan: (current: TaskGuardRecord) => DuplicateMergeWrite,
  ): Promise<{ task: Concept; reopened: boolean } | null> {
    return this.#commit<{ task: Concept; reopened: boolean } | null>(async (ctx) => {
      const cur = await ctx.readNode(id);
      if (!cur) return { result: null };
      const current = this.#recordFromRaw(cur.raw, id);
      if (current.type !== "task") return { result: null };
      const write = plan(current);
      const data = { ...cur.doc.frontmatter };
      this.#applyUpsertFields(
        data,
        { id, title: write.title, body: write.body, type: "task", tags: write.tags, codeAreas: write.codeAreas, relations: write.relations },
        id,
        write.title,
      );
      if (write.reopen) {
        data.task_status = "open";
        delete data.state; // back to the open bucket's first state, as the folder path does
        delete data.taken_by;
        delete data.taken_at;
        delete data.done_at;
      }
      data.updatedAt = new Date().toISOString();
      return {
        writes: [{ path: cur.path, content: canonicalNote(data, ensureNewline(write.body)) }],
        op: "edit",
        actor: this.actor,
        summary: `Merge a duplicate report into ${id}`,
        nodes: [id],
        done: () => ({ task: this.#savedConcept(id), reopened: write.reopen }),
      };
    });
  }

  /** Per-id promise chain: merges of one task in this process run one at a time. */
  #taskLocks = new Map<string, Promise<unknown>>();

  async #withTaskLock<R>(id: string, fn: () => Promise<R>): Promise<R> {
    const prev = this.#taskLocks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#taskLocks.set(id, settled);
    try {
      return await run;
    } finally {
      if (this.#taskLocks.get(id) === settled) this.#taskLocks.delete(id);
    }
  }

  /**
   * Insert a new task note with an exclusive create (`wx`), so it never
   * truncates a file: a taken filename, or an indexed concept with the id,
   * refuses (or, with `unique`, moves on to the next `-N` suffix).
   */
  async #commitTaskCreate(
    base: string,
    fields: TaskCreateFields,
    unique: boolean,
    allowOrphan = false,
  ): Promise<{ task: Concept } | { existing: TaskGuardRecord } | { unlinked: true }> {
    const title = fields.title.trim();
    const body = fields.body.endsWith("\n") ? fields.body : `${fields.body}\n`;
    await fsp.mkdir(path.join(this.dir, "concepts"), { recursive: true });
    for (let n = 1; n < 10_000; n++) {
      const id = taskIdCandidate(base, n);
      const filePath = path.join(this.dir, "concepts", `${id}.md`);
      const claimed = this.getConcept(id);
      if (claimed) {
        if (!unique) return { existing: (await this.#guardRecord(id))! };
        continue;
      }
      const data: Record<string, unknown> = {};
      this.#applyUpsertFields(data, { ...fields, id }, id, title);
      const before = this.#taskState(id);
      // The orphan invariant, re-checked right before the write (no await in
      // between): a link target deleted since the guard's check must not
      // leave the new task an orphan.
      if (!allowOrphan) {
        const verdict = checkOrphanWrite(this.orphanView(), { kind: "upsert", id, targets: linkTargetsOf(fields.relations, body) });
        if (!verdict.ok) return { unlinked: true };
      }
      try {
        await fsp.writeFile(filePath, serializeNote(data, body), { flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (!unique) return { existing: await this.#fileClaimant(filePath, id) };
        continue;
      }
      await this.#reindexFile(filePath);
      this.#recordTaskDiff(before, this.#taskState(id));
      const saved = this.getConcept(id);
      if (!saved) throw new Error(`failed to index created task: ${id}`);
      return { task: saved };
    }
    throw new Error(`no free task id for "${base}"`);
  }

  /** The concept that owns `filePath` (indexed, else parsed from the file). */
  async #fileClaimant(filePath: string, id: string): Promise<TaskGuardRecord> {
    const row = this.#db.prepare("SELECT id FROM concepts WHERE file_path = ?").get(filePath) as
      | { id: string }
      | undefined;
    if (row) {
      const rec = await this.#guardRecord(row.id);
      if (rec) return rec;
    }
    try {
      const raw = readRegularFile(filePath);
      if (raw !== null) return this.#recordFromRaw(raw, id);
    } catch {
      /* can't be parsed: only its path is known */
    }
    return { id, title: id, type: "concept", body: "", tags: [], codeAreas: [], relations: {} };
  }

  /**
   * Fold a report into task `id` against the CURRENT file: read it, apply the
   * plan, and write only if the file is unchanged since that read (else retry).
   * Reopening happens in the same write and only from done.
   */
  async #commitTaskMerge(
    id: string,
    plan: (current: TaskGuardRecord) => DuplicateMergeWrite,
  ): Promise<{ task: Concept; reopened: boolean } | null> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const c = this.getConcept(id);
      if (!c) return null;
      let raw: string;
      try {
        raw = await fsp.readFile(c.filePath, "utf8");
      } catch {
        return null;
      }
      const current = this.#recordFromRaw(raw, id);
      if (current.type !== "task") return null;
      const write = plan(current);
      const data = readFrontmatter(raw).frontmatter;
      this.#applyUpsertFields(
        data,
        { id, title: write.title, body: write.body, type: "task", tags: write.tags, codeAreas: write.codeAreas, relations: write.relations },
        id,
        write.title,
      );
      if (write.reopen) {
        data.task_status = "open";
        delete data.state; // back to the open bucket's first state (SPEC.md "Task workflows")
        delete data.taken_by;
        delete data.taken_at;
        delete data.done_at;
      }
      const body = write.body.endsWith("\n") ? write.body : `${write.body}\n`;
      // Another process may have written the file meanwhile: compare, then write.
      if ((await fsp.readFile(c.filePath, "utf8")) !== raw) continue;
      const before = this.#taskState(id);
      await fsp.writeFile(c.filePath, serializeNote(data, body));
      await this.#reindexFile(c.filePath);
      this.#recordTaskDiff(before, this.#taskState(id));
      const saved = this.getConcept(id);
      if (!saved) throw new Error(`failed to index merged task: ${id}`);
      return { task: saved, reopened: write.reopen };
    }
    throw new Error(`task "${id}" kept changing while a report was merged into it; retry`);
  }

  /** A guard record parsed from a note's current file content (not the index). */
  #recordFromRaw(raw: string, id: string): TaskGuardRecord {
    const note = parseNote(raw, { fallbackId: id });
    return {
      id: note.meta.id,
      title: note.meta.title,
      type: note.meta.type,
      body: note.body,
      tags: note.meta.tags,
      codeAreas: note.meta.codeAreas ?? [],
      relations: note.relations,
      ...(note.meta.taskStatus !== undefined ? { taskStatus: note.meta.taskStatus } : {}),
    };
  }

  /** The guard's view of `id`, read from its current file (the index only locates it). */
  async #guardRecord(id: string): Promise<TaskGuardRecord | null> {
    const c = this.getConcept(id);
    if (!c) return null;
    try {
      if (this.#git) {
        const node = await this.#readNodeAt(await this.#treeOf(this.rev), id);
        if (node) return { ...this.#recordFromRaw(node.raw, id), id: c.id };
      }
      return { ...this.#recordFromRaw(await fsp.readFile(c.filePath, "utf8"), id), id: c.id };
    } catch {
      return {
        id: c.id,
        title: c.title,
        type: c.type,
        body: c.body,
        tags: c.tags,
        codeAreas: c.codeAreas ?? [],
        relations: {},
        ...(c.taskStatus !== undefined ? { taskStatus: c.taskStatus } : {}),
      };
    }
  }

  /** Cosine of `text` against each id's stored embedding; null when embeddings are unavailable. */
  async #cosineTo(text: string, ids: string[]): Promise<Map<string, number> | null> {
    if (ids.length === 0) return new Map();
    const embedder = await this.#getEmbedder();
    if (!embedder) return null;
    let vec: Float32Array;
    try {
      [vec] = await embedder.embed([text]);
    } catch {
      return null;
    }
    const out = new Map<string, number>();
    const stmt = this.#db.prepare("SELECT vector FROM embeddings WHERE id = ?");
    for (const id of ids) {
      const row = stmt.get(id) as { vector: Buffer } | undefined;
      if (row) out.set(id, cosineSim(vec, unpackVector(row.vector)));
    }
    return out;
  }

  async #writeConfig(): Promise<void> {
    const configPath = path.join(this.dir, "brainz.config.json");
    await fsp.writeFile(configPath, `${JSON.stringify(this.#config, null, 2)}\n`);
  }

  #dreamsDir(): string {
    return path.join(this.dir, ".dreams");
  }

  /**
   * The one-off orphan backfill (SPEC.md "Orphan guard"; `brainz orphans
   * --attach`): link each orphan to its one clear match (the create_task
   * auto-link thresholds), list the ambiguous and unmatched ones. `dryRun`
   * writes nothing.
   */
  async attachOrphans(opts: { dryRun?: boolean } = {}): Promise<OrphanAttachReport> {
    const { snapshot } = await this.#dreamSnapshot();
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
          if (!this.getConcept(l.to)) continue;
          await this.link(l.from, l.to, l.relation);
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

  /** Every note as dreaming sees it, plus the raw file behind each id. */
  async #dreamSnapshot(): Promise<{
    snapshot: DreamSnapshot;
    files: Map<string, { filePath: string; raw: string }>;
  }> {
    const files = new Map<string, { filePath: string; raw: string }>();
    const concepts: DreamConcept[] = [];
    // A git vault reads the notes from the head the index reflects.
    const tree = this.#git ? await this.#treeOf(this.rev) : null;
    for (const meta of this.listConcepts()) {
      let raw: string;
      let mtime: string;
      let parsed: ParsedNote;
      try {
        if (this.#git) {
          const node = await this.#readNodeAt(tree, meta.id);
          if (!node) continue;
          raw = node.raw;
          try {
            mtime = (await fsp.stat(meta.filePath)).mtime.toISOString();
          } catch {
            mtime = new Date(0).toISOString();
          }
        } else {
          raw = await fsp.readFile(meta.filePath, "utf8");
          mtime = (await fsp.stat(meta.filePath)).mtime.toISOString();
        }
        parsed = parseNote(raw, { fallbackId: path.basename(meta.filePath, ".md") });
      } catch {
        continue; // unreadable or unparsable: the dream leaves the note alone
      }
      files.set(meta.id, { filePath: meta.filePath, raw });
      concepts.push({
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
        relations: parsed.relations,
        body: parsed.body,
        ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
        // Local notes rarely carry updatedAt; the file mtime marks recent change.
        updatedAt: meta.updatedAt ?? mtime,
      });
    }
    const vectors = new Map<string, Float32Array>();
    const rows = this.#db.prepare("SELECT id, vector FROM embeddings").all() as {
      id: string;
      vector: Buffer;
    }[];
    for (const row of rows) vectors.set(row.id, unpackVector(row.vector));
    return { snapshot: { concepts, vector: (id) => vectors.get(id) ?? null }, files };
  }

  /**
   * Run one dream sweep to completion (light → REM → deep) with the engine.
   * Without an `llm` only light runs and the diary records REM/deep skipped.
   * An empty sweep (nothing changed since the last dream) writes no entry.
   */
  async dream(
    opts: { llm?: DreamLlm | null; trigger?: DreamTrigger; options?: Partial<DreamOptions> } = {},
  ): Promise<{ status: "done" | "idle"; id: string | null; entry?: DreamDiaryEntry }> {
    const now = new Date().toISOString();
    const { snapshot } = await this.#dreamSnapshot();
    let id = dreamId(now);
    for (let n = 2; fs.existsSync(path.join(this.#dreamsDir(), `${id}.json`)); n++) {
      id = `${dreamId(now)}-${n}`;
    }
    const settings = this.dreamSettings();
    const options = { ...dreamOptionsFromSettings(settings), ...(opts.options ?? {}) };
    // Light-only never runs deep, so attach proposals would only repeat every sweep.
    const lightOptions =
      settings.mode === "light-only" ? { ...options, phases: { ...DREAM_DEFAULTS.phases, ...options.phases, attach: false } } : options;
    let state = startSweep({ id, trigger: opts.trigger ?? "manual", now, since: this.lastDreamAt, snapshot, options: lightOptions });
    if (isEmptySweep(state)) {
      await this.#updateConfig((config) => {
        config.lastDreamAt = now;
      });
      return { status: "idle", id: null };
    }
    const lightOnly = settings.mode === "light-only";
    const llm = lightOnly ? null : (opts.llm ?? null);
    const skipReason = lightOnly ? "light-only mode" : undefined;
    while (state.phase !== "deep") {
      // REM a call at a time, each quoting the vault as it is by then.
      const now = state.phase === "rem" && llm ? (await this.#dreamSnapshot()).snapshot : snapshot;
      state = await advanceSweep(state, now, { llm, options: { ...options, maxLlmCallsPerStep: 1 }, skipReason });
    }
    // Deep runs after REM, or on light's staged orphan links alone (no LLM
    // needed); light-only mode only reports them. Planned on the vault as it
    // is NOW (REM awaited a model, another writer may have written since), so
    // the orphan check in planDeep sees every concept the plan could orphan.
    const live = await this.#dreamSnapshot();
    const plan =
      state.rem.status === "ok" || (!lightOnly && hasAttachProposals(state))
        ? planDeep(state, live.snapshot, { now, options, finishing: true })
        : null;
    const proposing = settings.mode === "propose" && plan?.status === "apply";

    const result = plan?.status === "apply" && !proposing ? await this.#applyDreamPlan(plan, live.files) : null;
    const ops = result?.ops ?? [];
    // An aborted apply (a file changed since the plan) wrote nothing: the
    // diary says so, and the baseline stays put so the next sweep retries.
    const appliedPlan = plan && result ? (result.aborted ? abortedPlan(plan, result.skippedWrites) : markSkippedDeletes(plan, result.skipped, result.skippedWrites)) : plan;
    const entry = diaryEntry(state, appliedPlan, new Date().toISOString(), {
      mode: settings.mode,
    });
    const record: LocalDreamRecord = {
      entry,
      ops,
      // Propose mode keeps the staged material + only the accepted proposals for `applyDream`.
      ...(proposing && plan ? { pending: { ...state, rem: { ...state.rem, proposals: plan.accepted } } } : {}),
    };
    await fsp.mkdir(this.#dreamsDir(), { recursive: true });
    await fsp.writeFile(
      path.join(this.#dreamsDir(), `${id}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
    );
    // The sweep's START is the next baseline, so edits made during it are seen next time.
    if (!result?.aborted) {
      await this.#updateConfig((config) => {
        config.lastDreamAt = now;
      });
    }
    return { status: "done", id, entry };
  }

  /** Test seam: awaited right before a dream's plan is applied (after it was planned). */
  // (Write a plan's ops as markdown and return them with their preimages: #applyDreamPlan below.)
  beforeDreamApply?: () => Promise<void>;

  /**
   * Apply a dream plan on the write chain (no upsert / delete / task create
   * interleaves): its writes first, then its deletes, each delete re-checked
   * against the store as it is now. planDeep judged a snapshot; a concept
   * written since, linked only to a merged-away one, must not be orphaned, so
   * such a delete is skipped (the merged survivor stays; logged) and left out
   * of the ops a revert would undo. Returns the ops applied and the ids skipped.
   */
  async #applyDreamPlan(
    plan: DreamPlan,
    files: Map<string, { filePath: string; raw: string }>,
  ): Promise<{ ops: LocalDreamOp[]; skipped: string[]; skippedWrites: string[]; aborted: boolean }> {
    await this.beforeDreamApply?.();
    if (this.#git) return this.#gitApplyDreamPlan(plan, files);
    return this.#serialized(async () => {
      const all: LocalDreamOp[] = [];
      for (const op of plan.ops) {
        const prior = files.get(op.id);
        const filePath = prior?.filePath ?? path.join(this.dir, "concepts", `${op.id}.md`);
        const beforeRaw = prior?.raw ?? null;
        const afterRaw = op.after ? serializeDreamConcept(op.after, beforeRaw) : null;
        all.push({ id: op.id, filePath, beforeRaw, afterRaw });
      }
      // The plan applies only to the revisions it read (like the cloud's
      // #writeDreamConcept), and all or nothing: if any file it writes changed
      // since (an upsert landed between planning and now), nothing of the plan
      // is written, since a half-applied merge (a referrer redirected, its
      // survivor not) could orphan the merged-away concept.
      const writesPlanned = all.filter((x) => x.afterRaw !== null);
      const skippedWrites: string[] = [];
      // Every file the plan touches (writes and deletes) must be as it read it.
      for (const o of all) {
        let current: string | null = null;
        try {
          current = await fsp.readFile(o.filePath, "utf8");
        } catch {
          current = null;
        }
        if (current !== o.beforeRaw) skippedWrites.push(o.id);
      }
      const deletes = all.filter((x) => x.afterRaw === null);
      if (skippedWrites.length > 0) {
        console.warn(`brainz: dream left the vault alone: ${skippedWrites.join(", ")} changed since it planned`);
        return { ops: [], skipped: [], skippedWrites, aborted: true };
      }
      await this.#writeDreamFiles(writesPlanned.map((o) => ({ filePath: o.filePath, raw: o.afterRaw })));
      const applied = [...writesPlanned];
      const skipped: string[] = [];
      for (const o of deletes) {
        const verdict = checkOrphanWrite(this.orphanView(), { kind: "delete", id: o.id });
        if (!verdict.ok) {
          console.warn(`brainz: dream kept "${o.id}": deleting it now would orphan a concept written during the sweep`);
          skipped.push(o.id);
          continue;
        }
        await this.#writeDreamFiles([{ filePath: o.filePath, raw: null }]);
        applied.push(o);
      }
      return { ops: applied, skipped, skippedWrites, aborted: false };
    });
  }

  /**
   * Decide a `proposed` dream (propose mode): approve `proposals` (positions;
   * omitted ⇒ all), reject the rest. Approved ones are re-gated and re-planned
   * against the vault as it is NOW, then applied with preimages (revertible).
   */
  async applyDream(
    id: string,
    proposals?: number[],
  ): Promise<{
    id: string;
    status: "applied" | "nothing-applied" | "rejected" | "dismissed";
    applied: number;
    rejected: number;
    entry: DreamDiaryEntry;
  }> {
    const record = await this.#readDream(id);
    if (!record) throw new Error(`no dream with id "${id}"`);
    if (record.entry.status !== "proposed" || !record.pending) {
      throw new Error(`dream "${id}" has no pending proposals (status ${record.entry.status})`);
    }
    const all = (record.entry.proposals ?? []).map((p) => p.n);
    const selected = proposals === undefined ? all : all.filter((n) => proposals.includes(n));
    const now = new Date().toISOString();
    let plan: DreamPlan | null = null;
    let ops: LocalDreamOp[] = [];
    if (selected.length > 0) {
      const { snapshot, files } = await this.#dreamSnapshot();
      const pending = record.pending;
      const state = { ...pending, rem: { ...pending.rem, proposals: selectProposals(pending.rem.proposals, selected) } };
      plan = planDeep(state, snapshot, { now, options: dreamOptionsFromSettings(this.dreamSettings()) });
      if (plan.status === "apply") {
        const result = await this.#applyDreamPlan(plan, files);
        // The vault changed under the approved proposals: nothing was written,
        // and the proposals stay pending (decide again on the current vault).
        if (result.aborted) {
          throw new Error(
            `dream "${id}": ${result.skippedWrites.join(", ")} changed since it was planned; nothing was applied, decide again`,
          );
        }
        ops = result.ops;
        plan = markSkippedDeletes(plan, result.skipped, result.skippedWrites);
      }
    }
    const entry = decideEntry(record.entry, plan, selected, now);
    const next: LocalDreamRecord = { entry, ops };
    await fsp.writeFile(path.join(this.#dreamsDir(), `${id}.json`), `${JSON.stringify(next, null, 2)}\n`);
    const applied = plan?.status === "apply" ? plan.applied.length : 0;
    return {
      id,
      status: entry.status as "applied" | "nothing-applied" | "rejected" | "dismissed",
      applied,
      rejected: all.length - applied,
      entry,
    };
  }

  async #writeDreamFiles(writes: { filePath: string; raw: string | null }[]): Promise<void> {
    for (const w of writes) {
      if (w.raw === null) await fsp.rm(w.filePath, { force: true });
      else {
        await fsp.mkdir(path.dirname(w.filePath), { recursive: true });
        await fsp.writeFile(w.filePath, w.raw);
      }
    }
    for (const w of writes) await this.#reindexFile(w.filePath);
  }

  async #readDream(id: string): Promise<LocalDreamRecord | null> {
    if (!/^[a-z0-9-]+$/.test(id)) return null;
    try {
      return JSON.parse(
        await fsp.readFile(path.join(this.#dreamsDir(), `${id}.json`), "utf8"),
      ) as LocalDreamRecord;
    } catch {
      return null;
    }
  }

  /** Dream Diary entries, newest first. */
  async dreamDiary(limit = 10): Promise<DreamDiaryEntry[]> {
    let names: string[];
    try {
      names = (await fsp.readdir(this.#dreamsDir())).filter((n) => n.endsWith(".json"));
    } catch {
      return [];
    }
    const entries: DreamDiaryEntry[] = [];
    for (const name of names) {
      const record = await this.#readDream(name.slice(0, -5));
      if (record) entries.push(record.entry);
    }
    entries.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
    return entries.slice(0, limit);
  }

  /**
   * Undo one dream byte-for-byte from its preimages. Refuses (listing the
   * conflicts) when any file it wrote has changed since, so later work is
   * never clobbered.
   */
  async revertDream(
    id: string,
  ): Promise<{ id: string; reverted: boolean; restored: number; conflicts: string[] }> {
    const record = await this.#readDream(id);
    if (!record) throw new Error(`no dream with id "${id}"`);
    if (record.entry.revertedAt) throw new Error(`dream "${id}" was already reverted`);
    if (record.entry.status === "proposed") {
      throw new Error(`dream "${id}" is still proposed — nothing was written; decide it with apply`);
    }
    if (this.#git) {
      // One `revert` commit planned against the head: the conflict check and
      // the restore see the same commit, so nothing written meanwhile is lost.
      const conflicts = await this.#commit<string[]>(async (ctx) => {
        const found: string[] = [];
        for (const op of record.ops) {
          if ((await ctx.readText(this.#rel(op.filePath))) !== op.afterRaw) found.push(op.id);
        }
        if (found.length > 0) return { result: found };
        return {
          writes: [...record.ops].reverse().map((op) => ({ path: this.#rel(op.filePath), content: op.beforeRaw })),
          op: "revert",
          actor: "dream",
          summary: `Revert dream ${id}`,
          nodes: [...new Set(record.ops.map((o) => o.id))].sort(),
          done: () => [],
        };
      });
      if (conflicts.length > 0) return { id, reverted: false, restored: 0, conflicts };
    } else {
      const conflicts: string[] = [];
      for (const op of record.ops) {
        let current: string | null = null;
        try {
          current = await fsp.readFile(op.filePath, "utf8");
        } catch {
          current = null;
        }
        if (current !== op.afterRaw) conflicts.push(op.id);
      }
      if (conflicts.length > 0) return { id, reverted: false, restored: 0, conflicts };
      await this.#writeDreamFiles(
        [...record.ops].reverse().map((op) => ({ filePath: op.filePath, raw: op.beforeRaw })),
      );
    }
    const entry: DreamDiaryEntry = {
      ...record.entry,
      status: "reverted",
      revertedAt: new Date().toISOString(),
    };
    entry.markdown = renderDiaryEntry(entry);
    await fsp.writeFile(
      path.join(this.#dreamsDir(), `${id}.json`),
      `${JSON.stringify({ ...record, entry }, null, 2)}\n`,
    );
    return { id, reverted: true, restored: record.ops.length, conflicts: [] };
  }

  // ======================================================= git-backed store
  //
  // SPEC.md "Vault format" (git-backed vaults), per the vault spec
  // spec-git-native-datamodel sections 4–7. The branch's commits are the
  // source of truth: every write plans against the head, writes objects,
  // then compare-and-swaps the ref (lockfile CAS) and re-plans when another
  // writer won. The index (one file per branch, see openBranchIndex) is a cache keyed by the commit
  // it reflects, brought forward commit by commit; the task history and the
  // feed are derived from those commits in the same step.

  #gitStateGet(key: string): string | null {
    return stateGet(this.#db, "git_state", key);
  }

  #gitStateSet(key: string, value: string | null): void {
    stateSet(this.#db, "git_state", key, value);
  }

  /** A vault-relative, slash-separated path for an absolute one. */
  #rel(filePath: string): string {
    return path.relative(this.dir, filePath).split(path.sep).join("/");
  }

  /** The absolute path of a tree path; refuses one that escapes the vault. */
  #abs(rel: string): string {
    const abs = path.resolve(this.dir, ...rel.split("/"));
    if (abs !== this.dir && !abs.startsWith(this.dir + path.sep)) throw new Error(`git: path escapes the vault: ${rel}`);
    return abs;
  }

  #blobText(sha: string): string {
    const obj = this.#git!.repo.objects.getSync(sha);
    if (!obj || obj.type !== "blob") throw new Error(`git: blob ${sha} not found`);
    return Buffer.from(obj.data).toString("utf8");
  }

  /** The working tree's text at `rel` when its frontmatter can't be read (a hand edit not committed yet), else null. */
  #unreadableInWorktree(rel: string): string | null {
    const raw = readRegularFile(this.#abs(rel));
    return raw === null || readable(raw) ? null : raw;
  }

  async #treeOf(commit: string | null): Promise<string | null> {
    return commit ? (await readCommit(this.#git!.repo.objects, commit)).tree : null;
  }

  async #readTextAt(tree: string | null, rel: string): Promise<string | null> {
    if (!tree) return null;
    const entry = await readPath(this.#git!.repo.objects, tree, rel);
    if (!entry || entry.mode === "40000" || entry.mode === "040000") return null;
    return this.#blobText(entry.sha);
  }

  /** Node `id` in `tree`, located through the index (which is at least as new as the tree). */
  async #readNodeAt(tree: string | null, id: string): Promise<NodeAt | null> {
    if (!tree) return null;
    const row = this.#db.prepare("SELECT file_path FROM concepts WHERE id = ?").get(id) as
      | { file_path: string }
      | undefined;
    if (!row) return null;
    const rel = this.#rel(row.file_path);
    const raw = await this.#readTextAt(tree, rel);
    if (raw === null) return null;
    if (!readable(raw)) throw new Error(unreadableNote(id, rel));
    return { path: rel, raw, doc: parseNodeDoc(raw) };
  }

  /** Node `id` as it was at commit `sha` (a caller's baseCommit). */
  async #nodeAtCommit(sha: string, id: string, hint?: string): Promise<NodeAt | null> {
    const objects = this.#git!.repo.objects;
    if (!isSha(sha) || !objects.hasSync(sha)) throw new Error(`unknown baseCommit "${sha}"`);
    const tree = await this.#treeOf(sha);
    if (!tree) return null;
    const nodeIn = (rel: string, raw: string, fallbackId: string): NodeAt | null => {
      try {
        return parseNote(raw, { fallbackId }).meta.id === id ? { path: rel, raw, doc: parseNodeDoc(raw) } : null;
      } catch {
        return null; // can't be parsed: not a node
      }
    };
    if (hint) {
      const raw = await this.#readTextAt(tree, hint);
      const node = raw === null ? null : nodeIn(hint, raw, id);
      if (node) return node;
    }
    for (const f of await listFiles(objects, tree)) {
      if (!isNodePath(f.path)) continue;
      const node = nodeIn(f.path, this.#blobText(f.sha), path.posix.basename(f.path).replace(/\.md$/i, ""));
      if (node) return node;
    }
    return null;
  }

  /** The config file in a root tree (a plain file only), or null. */
  #configIn(tree: string): { sha: string; text: string } | null {
    const root = this.#git!.repo.objects.getSync(tree);
    const entry = root && decodeTree(root.data).find((e) => e.name === CONFIG_FILE);
    return entry && isRegularFile(entry.mode) ? { sha: entry.sha, text: this.#blobText(entry.sha) } : null;
  }

  /**
   * Use the config committed at `head`: the one every process on the vault
   * uses, whatever the working tree holds. A commit without a readable config
   * keeps the last good one. Synchronous, so a sync that started on an older
   * head can't put its settings back over a newer one's.
   */
  #loadCommittedConfig(head: string): void {
    if (head === this.#configCommit) return;
    const commit = this.#git!.repo.objects.getSync(head);
    if (!commit) throw new Error(`git: commit ${head} not found`);
    const raw = parseConfigText(this.#configIn(decodeCommit(commit.data).tree)?.text ?? null);
    this.#configCommit = head;
    if (!raw) return;
    const next: VaultConfig = {
      ...raw,
      name: typeof raw.name === "string" && raw.name ? raw.name : path.basename(this.dir),
      embedding: (raw.embedding as EmbeddingConfig | undefined) ?? { provider: "cloudflare" },
    };
    if (sameJson(next, this.#config)) return;
    const embeddingChanged = !sameJson(next.embedding, this.#config.embedding);
    this.#config = next;
    if (embeddingChanged) {
      this.#embedderEpoch++;
      this.#embedderPromise = null;
      this.#embeddingStatus = embeddingStatusFor(next);
    }
  }

  /** Drop the rows an earlier version indexed from notes with non-YAML frontmatter (once per set of rules). */
  #dropRefusedRows(): void {
    if (this.#gitStateGet("refused_swept") === HISTORY_RULES) return;
    this.#db
      .transaction(() => {
        for (const row of this.#db.prepare("SELECT id, hash FROM concepts").all() as { id: string; hash: string }[]) {
          if (isSha(row.hash) && this.#git!.repo.objects.hasSync(row.hash) && !hasYamlFrontmatter(this.#blobText(row.hash))) {
            this.#removeConcept(row.id);
          }
        }
        this.#gitStateSet("refused_swept", HISTORY_RULES);
      })
      .immediate();
  }

  /** Forget the index (rows, history, position) so the next sync replays from the root commit. */
  #clearGitIndex(): void {
    this.#db.exec(`
      DELETE FROM concepts; DELETE FROM concepts_fts; DELETE FROM edges;
      DELETE FROM git_commit; DELETE FROM git_event; DELETE FROM git_state WHERE key IN ('indexed_commit', 'refused_note');
    `);
  }

  /**
   * Bring the index up to the branch head, one first-parent commit at a time
   * (each in one SQLite transaction that first checks no other process got
   * there first). History the index never saw, or a head that is not a
   * descendant of the indexed commit, rebuilds from the root. Returns the head.
   */
  async #syncIndex(): Promise<string | null> {
    const g = this.#git!;
    const objects = g.repo.objects;
    // The index holds absolute paths: built for another location (the vault
    // was moved, copied or cloned with its .brainz/), it is rebuilt from
    // history. So is one whose history was derived by older rules.
    const current = (): boolean =>
      this.#gitStateGet("vault_root") === this.dir && this.#gitStateGet("history_rules") === HISTORY_RULES;
    // (Older rules with no branch to replay: the index is kept, as below, without the notes no longer accepted.)
    const replayable = this.#gitStateGet("vault_root") !== this.dir || g.repo.refs.readSync(g.branch) !== null;
    if (!current() && !replayable) this.#dropRefusedRows();
    else if (!current()) {
      this.#db
        .transaction(() => {
          if (current()) return;
          this.#clearGitIndex();
          this.#gitStateSet("vault_root", this.dir);
          this.#gitStateSet("history_rules", HISTORY_RULES);
        })
        .immediate();
    }
    for (let round = 0; round < 32; round++) {
      const head = g.repo.refs.readSync(g.branch);
      const indexed = this.#gitStateGet("indexed_commit");
      if (head !== null) this.#loadCommittedConfig(head);
      if (head === indexed) return head;
      const chain: { sha: string; commit: Commit }[] = [];
      let found = indexed === null;
      if (head !== null) {
        for await (const c of walkFirstParent(objects, head)) {
          if (c.sha === indexed) {
            found = true;
            break;
          }
          chain.push(c);
        }
      }
      // The vault's branch is missing (HEAD detached on a repo whose branch
      // was never recorded, or the branch deleted): keep the index as it is,
      // never clear it for a ref that isn't there.
      if (head === null) return indexed;
      if (!found) {
        this.#db
          .transaction(() => {
            if (this.#gitStateGet("indexed_commit") === indexed) this.#clearGitIndex();
          })
          .immediate();
        continue;
      }
      chain.reverse();
      // Commits before `brainz migrate`'s import (a repository that was in git
      // without a task log) are backfill: burndown counts their events, the
      // feed hides them, so a read from the start begins after the migration.
      let importAt = -1;
      chain.forEach(({ commit }, i) => {
        if (parseTrailers(commit.message).some(([k]) => k === IMPORT_TRAILER)) importAt = i;
      });
      for (const [i, { sha, commit }] of chain.entries()) {
        const parent = commit.parents[0] ?? null;
        const changes = await diffTrees(objects, await this.#treeOf(parent), commit.tree);
        const files = changes
          .filter((c) => isNodePath(c.path))
          .map((c) => ({ ...c, text: c.newSha !== null ? this.#blobText(c.newSha) : null }));
        const pending: PendingEmbedding[] = [];
        const applied = this.#db
          .transaction(() => {
            if (this.#gitStateGet("indexed_commit") !== parent) return false;
            if (parent === null) this.#clearGitIndex();
            this.#applyCommit(sha, commit, files, pending, i < importAt);
            this.#gitStateSet("indexed_commit", sha);
            return true;
          })
          .immediate();
        if (!applied) break;
        await this.#embedPending(pending);
      }
    }
    throw new Error("the vault index kept moving while it was being brought up to date; retry");
  }

  /** Apply one commit's node changes to the index and record the events they make. */
  #applyCommit(
    sha: string,
    commit: Commit,
    files: { path: string; oldSha: string | null; newSha: string | null; text: string | null }[],
    pending: PendingEmbedding[],
    preImport = false,
  ): void {
    const at = new Date(commit.committer.timestamp * 1000).toISOString();
    const trailers = parseTrailers(commit.message);
    const kind = trailers.some(([k]) => k === HISTORY_TRAILER)
      ? "history"
      : trailers.some(([k]) => k === IMPORT_TRAILER)
        ? "import"
        : "normal";
    const pos = Number(this.#db.prepare("INSERT INTO git_commit (sha, at) VALUES (?, ?)").run(sha, at).lastInsertRowid);
    const idAtPath = this.#db.prepare("SELECT id FROM concepts WHERE file_path = ?");
    const touched = new Set<string>();
    for (const f of files) {
      if (f.oldSha !== null) {
        const row = idAtPath.get(this.#abs(f.path)) as { id: string } | undefined;
        if (row) touched.add(row.id);
      }
      if (f.text !== null) {
        try {
          touched.add(parseNote(f.text, { fallbackId: path.posix.basename(f.path).replace(/\.md$/i, "") }).meta.id);
        } catch {
          /* unparsable: not indexed */
          this.#gitStateSet("refused_note", "1");
        }
      }
    }
    const ids = [...touched].sort();
    const before = new Map(ids.map((id) => [id, this.#nodeState(id)]));
    // Adds and edits first, then deletions: a node moved within the commit keeps its rows.
    for (const f of files) {
      if (f.text === null) continue;
      try {
        this.#indexNote(this.#abs(f.path), f.text, f.newSha!, pending);
      } catch {
        /* unparsable: skipped, like a folder reindex */
      }
    }
    for (const f of files) {
      if (f.text !== null) continue;
      const row = idAtPath.get(this.#abs(f.path)) as { id: string } | undefined;
      if (row) this.#removeConcept(row.id);
    }
    const after = new Map(ids.map((id) => [id, this.#nodeState(id)]));
    const events =
      kind === "history"
        ? historyEvents(commit.message)
        : kind === "import"
          ? this.#importEvents(ids, after, importedBirths(commit.message), at)
          : this.#deriveEvents(ids, before, after, at, {
              by: trailers.find(([k]) => k === "Brainz-Actor")?.[1],
              note: trailers.find(([k]) => k === "Brainz-Note")?.[1],
            });
    const insert = this.#db.prepare(
      `INSERT INTO git_event (pos, n, at, task, kind, by, scope, points, backfilled, hidden, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const firstN = this.#gitStateGet("refused_note") ? REFUSED_NOTE_EVENT_BASE : 0;
    events.forEach(({ event: e, hidden: derivedHidden }, n) => {
      const hidden = derivedHidden || preImport;
      const data: Record<string, unknown> = {};
      if (e.fields !== undefined) data.fields = e.fields;
      if (e.concept !== undefined) data.concept = e.concept;
      if (e.change !== undefined) data.change = e.change;
      if (e.via !== undefined) data.via = e.via;
      if (e.lane !== undefined) data.lane = e.lane;
      if (e.from !== undefined) data.from = e.from;
      if (e.to !== undefined) data.to = e.to;
      if (e.note !== undefined) data.note = e.note;
      insert.run(
        pos,
        firstN + n,
        e.at,
        e.task,
        e.kind,
        e.by ?? null,
        e.scope ?? null,
        e.points ?? null,
        e.backfilled ? 1 : null,
        hidden ? 1 : null,
        Object.keys(data).length > 0 ? JSON.stringify(data) : null,
      );
    });
  }

  /** A node's state for event derivation: meta, edges, burndown and feed snapshots, scope links. */
  #nodeState(id: string): NodeState | null {
    const row = this.#db.prepare("SELECT * FROM concepts WHERE id = ?").get(id) as ConceptRow | undefined;
    if (!row) return null;
    const meta = this.#rowToMeta(row);
    // The feed sees the committed lane only: heartbeats and host details never make events.
    const committed = this.#committedLane(row);
    const feedMeta: ConceptMeta = { ...meta };
    if (committed) feedMeta.lane = committed;
    else delete feedMeta.lane;
    const touching = (
      this.#db
        .prepare("SELECT from_id, to_id, relation FROM edges WHERE from_id = ? OR to_id = ?")
        .all(id, id) as { from_id: string; to_id: string; relation: string }[]
    ).map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    const out = touching.filter((e) => e.from === id);
    const typeStmt = this.#db.prepare("SELECT type FROM concepts WHERE id = ?");
    const typeOf = (other: string): string | undefined =>
      other === id ? meta.type : (typeStmt.get(other) as { type: string } | undefined)?.type;
    return {
      meta,
      edges: out,
      snap: taskSnapshot(meta, out),
      feed: feedSnapshot(feedMeta, row.body, touching, typeOf),
      scope: { links: decisionScopeLinks(id, touching, typeOf), isDecision: DECISION_TYPES.includes(meta.type) },
    };
  }

  /** The lifecycle events recorded so far for one task, in history order. */
  #loggedTaskEvents(task?: string): TaskEvent[] {
    const kinds = new Set<string>(TASK_EVENT_KINDS);
    const sql = `SELECT at, task, kind, by, scope, points, backfilled FROM git_event ${task === undefined ? "" : "WHERE task = ?"} ORDER BY pos, n`;
    const rows = (task === undefined ? this.#db.prepare(sql).all() : this.#db.prepare(sql).all(task)) as {
      at: string;
      task: string;
      kind: string;
      by: string | null;
      scope: string | null;
      points: number | null;
      backfilled: number | null;
    }[];
    return rows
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

  /**
   * The events one commit makes (SPEC.md "Task event feed"): per changed
   * node, burndown's lifecycle diff, the feed-only diff and the decision
   * fan-out, the same rules the cloud applies per write. History a task had
   * before the log (rebuilt from its fields) is recorded hidden first.
   */
  #deriveEvents(
    ids: string[],
    before: Map<string, NodeState | null>,
    after: Map<string, NodeState | null>,
    at: string,
    commit: { by?: string; note?: string } = {},
  ): DerivedEvent[] {
    const out: DerivedEvent[] = [];
    let edges: Edge[] | null = null;
    let status: Map<string, string> | null = null;
    for (const id of ids) {
      const b = before.get(id) ?? null;
      const a = after.get(id) ?? null;
      const life = diffTaskEvents(b?.snap ?? null, a?.snap ?? null, at);
      // A workflow state change is a `transition` (engine diffFeedEvents): by =
      // the commit's actor, note = its Brainz-Note trailer (transition_task).
      const feed = diffFeedEvents(b?.feed ?? null, a?.feed ?? null, at, {
        ...(commit.by ? { by: commit.by } : {}),
        ...(commit.note ? { note: commit.note } : {}),
      });
      if (b?.snap && life.length > 0) {
        for (const e of missingTaskHistory(b.meta, b.edges, this.#loggedTaskEvents(id), at)) {
          out.push({ event: e, hidden: true });
        }
      }
      for (const e of life) out.push({ event: e, hidden: false });
      for (const e of feed) out.push({ event: e, hidden: false });
      const prev = b?.scope ?? null;
      const next = a?.scope ?? null;
      if ((prev?.links.length ?? 0) > 0 || (next?.links.length ?? 0) > 0) {
        edges ??= this.edges();
        status ??= new Map(
          (
            this.#db.prepare("SELECT id, task_status FROM concepts WHERE type = 'task'").all() as {
              id: string;
              task_status: string | null;
            }[]
          ).map((r) => [r.id, r.task_status ?? "open"]),
        );
        const allEdges = edges;
        const statusOf = status;
        const editedFields = next?.isDecision ? feedEditedFields(b?.feed ?? null, a?.feed ?? null) : [];
        const tasksIn = (scope: string): string[] => liveTasksInScope(scope, allEdges, (t) => statusOf.get(t) ?? null);
        for (const e of fanOutDecisionEvents(prev, next, at, tasksIn, { editedFields, existing: feed })) {
          out.push({ event: e, hidden: false });
        }
      }
    }
    const inbound = this.#db.prepare("SELECT 1 FROM edges WHERE to_id = ? AND relation IN ('part_of', 'realizes') LIMIT 1");
    const grew = ids.some((id) => {
      const b = before.get(id) ?? null;
      const a = after.get(id) ?? null;
      // A new concept nothing is part of yet reaches no task: skip reading the graph.
      return membershipGrew(b, a) && ((b !== null && a!.meta.type === "task") || inbound.get(id) !== undefined);
    });
    if (grew) {
      const metas = new Map(this.listConcepts().map((m) => [m.id, m]));
      for (const e of inheritedByMoveEvents({
        moved: new Map(ids.map((id) => [id, { before: before.get(id) ?? null, after: after.get(id) ?? null }])),
        edges: edges ?? this.edges(),
        metaOf: (id) => metas.get(id),
        at,
        existing: out.map((d) => d.event),
      })) {
        out.push({ event: e, hidden: false });
      }
    }
    // A commit that changes a decision and a task linked to it reports the link once.
    const seen = new Set<string>();
    return out.filter((d) => {
      const key = JSON.stringify(d.event);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * `brainz migrate`'s import commit: each task's history from its fields,
   * recorded hidden (backfill). A task note without `createdAt` is dated by the
   * birth time the commit's message carries for it, else by the commit (`at`).
   */
  #importEvents(
    ids: string[],
    after: Map<string, NodeState | null>,
    births: Map<string, string>,
    at: string,
  ): DerivedEvent[] {
    const out: DerivedEvent[] = [];
    for (const id of ids) {
      const a = after.get(id);
      if (!a || a.meta.type !== "task") continue;
      const meta = a.meta.createdAt ? a.meta : { ...a.meta, createdAt: births.get(id) ?? at };
      for (const e of missingTaskHistory(meta, a.edges, this.#loggedTaskEvents(id))) {
        out.push({ event: e, hidden: true });
      }
    }
    return out;
  }

  /** The concept as indexed after a write landed. */
  #savedConcept(id: string): Concept {
    const saved = this.getConcept(id);
    if (!saved) throw new Error(`failed to index written concept: ${id}`);
    return saved;
  }

  /**
   * THE write path of a git vault (spec-git-native-datamodel section 6):
   * bring the index to the head, plan against it, write the blobs, trees and
   * the commit, then CAS the branch from that head. A lost CAS (another
   * process, the CLI, a human's `git commit` got there first) re-plans
   * against the new head, so no write is lost and no check goes stale. A
   * crash mid-write leaves only unreachable objects.
   */
  async #commit<R>(plan: (ctx: PlanCtx) => Promise<CommitPlan<R> | NoCommit<R> | Replan>): Promise<R> {
    const g = this.#git!;
    this.#assertWritable();
    const objects = g.repo.objects;
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const head = await this.#syncIndex();
      const tree = await this.#treeOf(head);
      const ctx: PlanCtx = {
        head,
        tree,
        readNode: (id) => this.#readNodeAt(tree, id),
        readText: (rel) => this.#readTextAt(tree, rel),
      };
      const p = await plan(ctx);
      if ("replan" in p) continue;
      if ("result" in p) return p.result;
      const changes: PathChange[] = p.writes.map((w) => ({
        path: w.path,
        sha: w.content === null ? null : objects.writeSync(textBlob(w.content)),
      }));
      const nextTree = await updateTree(objects, tree, changes);
      if (nextTree === tree) return p.done(head);
      const actor = p.actor.replace(/[\s<>]+/g, " ").trim() || "brainz";
      const sig = signatureAt(actor, "brainz@localhost", new Date());
      const message = formatCommitMessage(p.summary, [
        ...brainzTrailers({ actor, op: p.op, nodes: p.nodes }),
        ...(p.trailers ?? []),
      ]);
      const sha = objects.writeSync(
        encodeCommit({ tree: nextTree, parents: head ? [head] : [], author: sig, committer: sig, message }),
      );
      const undo = p.reserve?.(sha);
      if (undo === null) continue;
      const cas = g.repo.refs.casSync(g.branch, head, sha, {
        name: actor,
        email: sig.email,
        message: `brainz ${p.op}: ${p.summary}`,
      });
      if (cas.ok) {
        await this.#syncIndex();
        await this.#syncWorktree();
        return p.done(sha);
      }
      undo?.();
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4 * (attempt + 1))));
    }
    throw new Error(`the vault's "${g.branch}" branch kept moving while this write was planned; retry`);
  }

  /** Who a write is attributed to when the caller names no one (`BRAINZ_ACTOR`, else "local"). */
  actor: string = process.env.BRAINZ_ACTOR?.trim() || "local";

  /** Run `fn` holding the working-tree lock (`.brainz/worktree.lock`); skipped when another process holds it. */
  async #withWorktreeLock(fn: () => Promise<void>, waitMs = 5_000): Promise<void> {
    if (this.#worktreeBusy) {
      // This process holds the lock (a commit made under it, or a concurrent
      // call): the holder syncs again before letting go.
      this.#worktreeAgain = true;
      return;
    }
    const lockPath = path.join(this.dir, ".brainz", "worktree.lock");
    let fd = acquireLock(lockPath, waitMs);
    if (fd === null && worktreeLockHolderGone(lockPath)) {
      // Our own lock (never git's), left by a process that has exited. The
      // work under it only writes a file still holding the content it
      // expects, and the git index has its own lock, so even two holders
      // after a racing break do no harm.
      fs.rmSync(lockPath, { force: true });
      fd = acquireLock(lockPath, waitMs);
    }
    if (fd === null) return;
    fs.writeSync(fd, `${process.pid} ${os.hostname()}\n`);
    this.#worktreeBusy = true;
    try {
      await fn();
      for (let i = 0; i < 8 && this.#worktreeAgain; i++) {
        this.#worktreeAgain = false;
        await this.#syncWorktreeLocked();
      }
    } finally {
      this.#worktreeAgain = false;
      this.#worktreeBusy = false;
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
      fs.rmSync(lockPath, { force: true });
    }
  }

  /**
   * Keep the checked-out files (and `.git/index`) in step with the branch:
   * write the files that changed since the commit the working tree was last
   * synced to. A file edited by hand since is left alone (reindex/watch
   * commits it). Only when HEAD names the vault's branch.
   */
  async #syncWorktree(): Promise<void> {
    if (this.#git!.repo.headBranch() !== this.#git!.branch) return;
    await this.#withWorktreeLock(() => this.#syncWorktreeLocked());
  }

  async #syncWorktreeLocked(): Promise<void> {
    const g = this.#git!;
    if (g.repo.headBranch() !== g.branch || g.repo.operationInProgress()) return;
    for (let round = 0; round < 8; round++) {
      const recorded = stateGet(g.meta, "store_state", "worktree_commit");
      const base = recorded && g.repo.objects.hasSync(recorded) ? recorded : null;
      const head = g.repo.refs.readSync(g.branch);
      const unstaged = new Map(
        (
          g.meta.prepare("SELECT path, index_sha, file_wins FROM worktree_unstaged").all() as {
            path: string;
            index_sha: string | null;
            file_wins: number;
          }[]
        ).map((r) => [r.path, r]),
      );
      const pins = new Map(
        (g.meta.prepare("SELECT path, base_sha FROM worktree_pin").all() as { path: string; base_sha: string | null }[]).map(
          (r) => [r.path, r.base_sha],
        ),
      );
      if (base === head && unstaged.size === 0 && pins.size === 0) return;
      const headTree = await this.#treeOf(head);
      const changes = base === head ? [] : await diffTrees(g.repo.objects, await this.#treeOf(base), headTree);
      // Whether a file the branch dropped is ours to remove:
      // - a note (node path) is the vault's: the branch dropping it is a
      //   delete (by brainz, or a human's `git rm --cached` + commit of a
      //   note), so its file goes, else the next import would commit it back;
      // - any other file goes only when git's index tracks it or brainz wrote
      //   it unstaged (worktree_unstaged). A file the user untracked here is
      //   theirs to keep. An index we can't read keeps such files.
      const index = this.#readGitIndex();
      const indexSha = (rel: string): string | null => stagedSha(index?.get(rel));
      const staged: StageChange[] = [];
      const lagging = new Map<string, string | null>();
      // Move a path's index entry to the branch's blob. An entry at one of
      // `behind` (blobs the branch, or an earlier sync, left it at) is only
      // behind; any other is the user's own `git add`, kept and merged with
      // what the branch changed since `from`: since the last commit the entry
      // took in, which is older when a sync missed git's lock. Left behind, an
      // entry would put the old blob back on the next plain `git commit`.
      const stage = (rel: string, sha: string | null, mode: string | null, synced: string | null, behind: Iterable<string | null>): void => {
        const left = unstaged.get(rel)?.index_sha;
        const from = typeof left === "string" ? left || null : synced;
        const known = new Set<string | null>([synced, from, ...behind]);
        const unknown = base === null || left === null;
        if (pins.has(rel)) known.add(pins.get(rel)!);
        const fileWins = unstaged.get(rel)?.file_wins === 1;
        staged.push({
          path: rel,
          sha,
          mode,
          resolve: (current) =>
            unknown || current === sha || known.has(current) ? sha : this.#mergeStaged(rel, from, sha, current, fileWins),
        });
        const now = indexSha(rel);
        lagging.set(rel, index === null || unknown ? null : ((now === sha || known.has(now) ? now : from) ?? ""));
      };
      const versions = await this.#versionsBetween(base, head, changes);
      for (const c of changes) {
        if (c.newMode !== null && !isRegularFile(c.newMode)) continue;
        const between = versions.get(c.path) ?? new Set<string | null>();
        let file: string;
        try {
          file = this.#abs(c.path);
        } catch {
          continue;
        }
        let current: Buffer | null = null;
        try {
          current = fs.readFileSync(file);
        } catch {
          current = null;
        }
        const currentSha = current ? blobSha(current) : null;
        if (currentSha !== c.newSha) {
          if (currentSha !== c.oldSha && !between.has(currentSha)) {
            // Edited by hand since: not ours to overwrite. Pin the blob the
            // edit was based on, so committing it later merges against that:
            // the one a human's `git commit` left in the index, if any.
            if (isNodePath(c.path) || c.path === CONFIG_FILE) {
              const now = indexSha(c.path);
              const from = now !== null && (now === c.newSha || between.has(now)) ? now : c.oldSha;
              g.meta.prepare("INSERT OR IGNORE INTO worktree_pin (path, base_sha) VALUES (?, ?)").run(c.path, from);
            }
            stage(c.path, c.newSha, c.newMode, c.oldSha, between);
            continue;
          }
          if (c.newSha === null) {
            if (!isNodePath(c.path) && !unstaged.has(c.path) && !index?.has(c.path)) continue;
            fs.rmSync(file, { force: true });
            this.#pruneEmptyDirs(path.dirname(file));
          } else {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, g.repo.objects.getSync(c.newSha)!.data);
            if (c.newMode === "100755") fs.chmodSync(file, 0o755);
          }
        }
        stage(c.path, c.newSha, c.newMode, c.oldSha, between);
        g.meta.prepare("DELETE FROM worktree_pin WHERE path = ?").run(c.path);
      }
      // Paths whose entry may be behind though this round changed nothing in
      // them: written while git held .git/index.lock, or with a hand edit
      // pending (an older brainz left those entries behind).
      for (const rel of new Set([...unstaged.keys(), ...pins.keys()])) {
        if (lagging.has(rel)) continue;
        // A pin alone needs git's lock only while the entry is still at the
        // blob the edit was based on.
        if (!unstaged.has(rel) && (index === null || indexSha(rel) !== pins.get(rel))) continue;
        const entry = headTree ? await readPath(g.repo.objects, headTree, rel) : undefined;
        if (entry && !isRegularFile(entry.mode)) continue;
        const sha = entry?.sha ?? null;
        if (!unstaged.has(rel) && indexSha(rel) === sha) continue;
        stage(rel, sha, entry?.mode ?? null, sha, []);
      }
      // The files are written, so the base always advances (it records what
      // the working tree holds). When a git command holds .git/index.lock the
      // index entries lag: remember those paths and stage them next time.
      if (g.repo.stageWorktree(staged)) {
        g.meta.prepare("DELETE FROM worktree_unstaged").run();
      } else {
        const add = g.meta.prepare("INSERT OR IGNORE INTO worktree_unstaged (path, index_sha) VALUES (?, ?)");
        for (const [rel, sha] of lagging) add.run(rel, sha);
      }
      stateSet(g.meta, "store_state", "worktree_commit", head);
      if (base === head) return;
    }
  }

  /** git's index by path (a path in a merge conflict only when it has a resolved entry), empty when there is none; null when it can't be read. */
  #readGitIndex(): Map<string, IndexEntry> | null {
    const file = path.join(this.#git!.repo.dirs.gitDir, "index");
    try {
      const index = parseIndex(fs.readFileSync(file));
      return index ? new Map(index.entries.filter((e) => e.stage === 0).map((e) => [e.path, e])) : null;
    } catch {
      return fs.existsSync(file) ? null : new Map();
    }
  }

  /**
   * The blobs each changed path held on the branch between two commits (a
   * human's `git commit`s since the last sync): a file or index entry at one
   * of them is behind the branch, not edited. Empty when `head` doesn't
   * descend from `base`.
   */
  async #versionsBetween(
    base: string | null,
    head: string | null,
    changes: readonly { path: string }[],
  ): Promise<Map<string, Set<string | null>>> {
    const out = new Map<string, Set<string | null>>();
    if (base === null || head === null || changes.length === 0) return out;
    const objects = this.#git!.repo.objects;
    const trees: string[] = [];
    let last: string | null = null;
    for await (const { sha, commit } of walkFirstParent(objects, head, { until: base, limit: 1_000 })) {
      if (sha !== head) trees.push(commit.tree);
      last = commit.parents[0] ?? null;
    }
    if (last !== base) return out;
    const paths = new Set(changes.map((c) => c.path));
    let newer = await this.#treeOf(head);
    for (const tree of trees) {
      for (const c of await diffTrees(objects, tree, newer)) {
        if (!paths.has(c.path)) continue;
        const seen = out.get(c.path) ?? new Set<string | null>();
        out.set(c.path, seen.add(c.oldSha));
      }
      newer = tree;
    }
    return out;
  }

  /**
   * The blob to stage for a path the user staged their own version of
   * (`git add`) while the branch moved it from `from` to `to`: both changes,
   * 3-way merged. Where they overlap (one setting, field or run of lines) the
   * staged version wins over a brainz write, and the file's over an older
   * staged one when `to` is the user's own hand edit, just committed
   * (`fileWins`): else the next plain `git commit` would undo that edit.
   */
  #mergeStaged(rel: string, from: string | null, to: string | null, staged: string | null, fileWins: boolean): string | null {
    if (staged === null || to === null || from === to || !(isNodePath(rel) || rel === CONFIG_FILE)) return staged;
    const say = (what: string): void => void process.stderr.write(`brainz: ${rel} is staged in git ${what}\n`);
    try {
      const base = from ? this.#blobText(from) : null;
      const [branch, mine] = [this.#blobText(to), this.#blobText(staged)];
      const text = fileWins ? mergePreferring(rel, base, mine, branch, true) : mergePreferring(rel, base, branch, mine);
      if (!fileWins && !sameContent(rel, text, mergePreferring(rel, base, mine, branch))) {
        say("with changes that overlap a brainz write; keeping what you staged there");
      }
      return this.#git!.repo.objects.writeSync(textBlob(text));
    } catch {
      say(`but can't be parsed; ${fileWins ? "staging the file's committed version instead" : "keeping it as you staged it"}`);
      return fileWins ? to : staged;
    }
  }

  #pruneEmptyDirs(dir: string): void {
    let cur = dir;
    while (cur.startsWith(this.dir + path.sep)) {
      try {
        fs.rmdirSync(cur);
      } catch {
        return;
      }
      cur = path.dirname(cur);
    }
  }

  /**
   * Commit notes and settings edited by hand in the working tree (SPEC.md
   * "Git-backed vaults"): every node file, and the config, that differs from
   * the commit the working tree was synced to. Planned against the head like
   * any write; a node the head changed meanwhile 3-way merges (base = the
   * synced commit, ours = head, theirs = the file), and on overlapping body
   * edits the hand edit wins. The config merges the same way, setting by
   * setting (mergeConfig).
   */
  async #importWorktreeLocked(): Promise<void> {
    const g = this.#git!;
    // Mid merge / cherry-pick / revert / rebase the files hold git's work in
    // progress (conflict markers included): never ours to commit.
    if (g.repo.headBranch() !== g.branch || g.repo.operationInProgress()) return;
    const recorded = stateGet(g.meta, "store_state", "worktree_commit");
    if (!recorded || !g.repo.objects.hasSync(recorded)) {
      // No record of what the files were synced to (a fresh clone, a lost
      // meta.db): take the head as the base rather than guess at edits.
      const head = g.repo.refs.readSync(g.branch);
      if (head) stateSet(g.meta, "store_state", "worktree_commit", head);
      return;
    }
    const baseFiles = new Map<string, string>();
    for (const f of await listFiles(g.repo.objects, await this.#treeOf(recorded))) {
      // Regular files only: a tracked symlink (or submodule) is never a note
      // the scan sees, so it must not read as deleted by hand.
      if ((isNodePath(f.path) || f.path === CONFIG_FILE) && isRegularFile(f.mode)) baseFiles.set(f.path, f.sha);
    }
    const worktree = new Map<string, string>();
    // A note git ignores is not the vault's: never committed as a hand edit.
    // (A tracked one stays: git never reports tracked paths as ignored.)
    const scanned = this.#scanMarkdownFiles();
    const configPath = path.join(this.dir, CONFIG_FILE);
    if (fs.lstatSync(configPath, { throwIfNoEntry: false })?.isFile()) scanned.push(configPath);
    const ignored = ignoredPaths(this.dir, g.repo.dirs, scanned.map((f) => this.#rel(f)));
    for (const file of scanned) {
      if (ignored.has(this.#rel(file))) continue;
      try {
        worktree.set(this.#rel(file), fs.readFileSync(file, "utf8"));
      } catch {
        /* vanished mid-scan */
      }
    }
    await this.#adoptConfigDrift(recorded, worktree.get(CONFIG_FILE) ?? null);
    // A pinned file's base is the blob it was edited from, not the synced commit's.
    const pins = new Map(
      (g.meta.prepare("SELECT path, base_sha FROM worktree_pin").all() as { path: string; base_sha: string | null }[]).map(
        (r) => [r.path, r.base_sha],
      ),
    );
    const index = this.#readGitIndex();
    const edits: { path: string; content: string | null; baseSha: string | null }[] = [];
    const stale: string[] = [];
    for (const rel of new Set([...worktree.keys(), ...baseFiles.keys(), ...pins.keys()])) {
      const content = worktree.get(rel) ?? null;
      const base = pins.has(rel) ? pins.get(rel)! : (baseFiles.get(rel) ?? null);
      const sha = content === null ? null : blobSha(content);
      if (sha !== base && rel === CONFIG_FILE && !this.#committableConfig(content)) continue;
      if (sha !== base) edits.push({ path: rel, content, baseSha: base });
      else if (pins.has(rel)) stale.push(rel); // reverted to its base: just behind, not edited
    }
    // Files put back as they were: bring them up to the synced commit.
    for (const rel of stale) {
      const want = baseFiles.get(rel) ?? null;
      const file = this.#abs(rel);
      if (want === null) fs.rmSync(file, { force: true });
      else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, g.repo.objects.getSync(want)!.data);
      }
      // The sync that follows brings the index entry along.
      g.meta.prepare("INSERT OR IGNORE INTO worktree_unstaged (path, index_sha) VALUES (?, ?)").run(rel, pins.get(rel) ?? "");
      g.meta.prepare("DELETE FROM worktree_pin WHERE path = ?").run(rel);
    }
    if (edits.length === 0) return;
    const rewrite = await this.#commit<Map<string, string | null>>(async (ctx) => {
      const writes: { path: string; content: string | null }[] = [];
      for (const e of edits) {
        const ours = await ctx.readText(e.path);
        const base = e.baseSha ? this.#blobText(e.baseSha) : null;
        if (ours === e.content) continue;
        const merged = mergeHandEdit(e.path, base, ours, e.content);
        if (merged.conflict) {
          process.stderr.write(`brainz: ${e.path} was edited by hand and by a brainz write; keeping the hand edit\n`);
        }
        writes.push({ path: e.path, content: merged.conflict ? e.content : merged.text });
      }
      if (writes.length === 0) return { result: new Map() };
      const notes = writes.filter((w) => w.path !== CONFIG_FILE);
      const what = [
        ...(notes.length > 0 ? [`${notes.length} note${notes.length === 1 ? "" : "s"}`] : []),
        ...(notes.length < writes.length ? ["the vault settings"] : []),
      ].join(" and ");
      return {
        writes,
        op: "edit",
        actor: this.actor,
        summary: `Commit hand edits to ${what}`,
        nodes: [...new Set(notes.map((w) => noteIdAt(w.path, w.content ?? edits.find((e) => e.path === w.path)?.content ?? null)))].sort(),
        done: () => new Map(writes.map((w) => [w.path, w.content])),
      };
    });
    // The hand edits are committed: their pins are done.
    for (const e of edits) g.meta.prepare("DELETE FROM worktree_pin WHERE path = ?").run(e.path);
    // Their index entries follow the committed file. Content the user staged
    // is merged under it by the sync (file_wins): an earlier state of the same
    // edit gives way, a change only the index has stays staged.
    for (const e of edits) {
      const now = stagedSha(index?.get(e.path));
      const synced = baseFiles.get(e.path) ?? null;
      const committed = rewrite.has(e.path) ? rewrite.get(e.path)! : e.content;
      const userStaged = committed !== null && index !== null && now !== null && now !== synced && now !== e.baseSha;
      g.meta
        .prepare("INSERT OR REPLACE INTO worktree_unstaged (path, index_sha, file_wins) VALUES (?, ?, ?)")
        .run(e.path, index === null ? null : ((userStaged ? synced : now) ?? ""), userStaged ? 1 : 0);
    }
    // Where a merge changed the hand edit, put the merged note in the file
    // (it still holds exactly what we read), so the working tree is clean.
    for (const [rel, content] of rewrite) {
      const edit = edits.find((e) => e.path === rel);
      if (!edit || content === edit.content) continue;
      const file = this.#abs(rel);
      let now: string | null = null;
      try {
        now = fs.readFileSync(file, "utf8");
      } catch {
        now = null;
      }
      if (now !== edit.content) continue;
      if (content === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, content);
    }
  }

  /**
   * Once per vault: find the base of a config edited by hand under a brainz
   * that never committed such edits. That one moved the synced commit past
   * the file without pinning what the edit was based on, so taking the synced
   * config as the base would commit the old file over every settings change
   * made since. The base is the committed version the file differs least from
   * (the newest of equals), and is pinned like any other hand edit's.
   */
  async #adoptConfigDrift(synced: string, content: string | null): Promise<void> {
    const g = this.#git!;
    if (stateGet(g.meta, "store_state", "config_base_known") !== null) return;
    const file = parseConfigText(content);
    if (content === null || file?.store !== "git") return; // not committable yet: decide when it is
    let best: { sha: string; distance: number } | null = null;
    const seen = new Set<string>();
    for await (const { commit } of walkFirstParent(g.repo.objects, synced)) {
      const version = this.#configIn(commit.tree);
      if (!version || seen.has(version.sha)) continue;
      const first = seen.size === 0;
      seen.add(version.sha);
      if (first && version.sha === blobSha(content)) break; // as synced: nothing drifted
      const parsed = parseConfigText(version.text);
      if (!parsed) continue;
      const distance = configDistance(parsed, file);
      if (best === null || distance < best.distance) best = { sha: version.sha, distance };
      if (distance === 0) break;
    }
    if (best) g.meta.prepare("INSERT OR REPLACE INTO worktree_pin (path, base_sha) VALUES (?, ?)").run(CONFIG_FILE, best.sha);
    stateSet(g.meta, "store_state", "config_base_known", "1");
  }

  /**
   * Whether a hand-edited config can be committed: a JSON object that still
   * says `"store": "git"`. A deleted, half-typed or replaced file is left as
   * it is (committing it would leave every clone without a git vault), and
   * running processes keep the committed settings.
   */
  #committableConfig(content: string | null): boolean {
    if (parseConfigText(content)?.store === "git") return true;
    const seen = content ?? "";
    if (this.#configWarned !== seen) {
      this.#configWarned = seen;
      process.stderr.write(
        `brainz: ${CONFIG_FILE} was edited by hand but not committed (it must be a JSON object with "store": "git"); running processes keep the committed settings, but a new one reads this file to find the git store, so fix it before starting one\n`,
      );
    }
    return false;
  }

  /** reindex() of a git vault: catch up with the branch, commit hand edits, sync the working tree. */
  async #gitRefresh(): Promise<void> {
    await this.#syncIndex();
    await this.#withWorktreeLock(async () => {
      await this.#importWorktreeLocked();
      await this.#syncWorktreeLocked();
    });
    await this.#syncIndex();
  }

  /**
   * Bring the index and the settings up to the branch head (git vaults; a no-op otherwise).
   * Long-running readers (the MCP server, the web app) call it before a read
   * so writes from other processes are seen.
   */
  async refresh(): Promise<void> {
    if (this.#git) await this.#syncIndex();
  }

  /** Merge a change into the vault settings (brainz.config.json); a commit in a git vault. */
  async #updateConfig(mutate: (config: VaultConfig) => void): Promise<void> {
    if (!this.#git) {
      mutate(this.#config);
      await this.#writeConfig();
      return;
    }
    await this.#commit(async (ctx) => {
      const raw = await ctx.readText(CONFIG_FILE);
      let config: VaultConfig;
      try {
        config = raw ? (JSON.parse(raw) as VaultConfig) : { ...this.#config };
      } catch {
        config = { ...this.#config };
      }
      mutate(config);
      const text = `${JSON.stringify(config, null, 2)}\n`;
      return {
        writes: [{ path: CONFIG_FILE, content: text }],
        op: "edit",
        actor: this.actor,
        summary: "Update vault settings",
        nodes: [],
        // The sync that followed the commit loaded the settings.
        done: () => undefined,
      };
    });
  }

  /**
   * Writes go to the vault's branch only while HEAD names it: with HEAD
   * detached (a rebase, a bisect, a tag checked out) or on another branch, a
   * write would land where nothing reads it. Reads keep working.
   */
  #assertWritable(): void {
    const g = this.#git!;
    const op = g.repo.operationInProgress();
    if (op) throw new Error(`a git ${op} is in progress: finish or abort it, then retry; reads still work`);
    const head = g.repo.headBranch();
    if (head === g.branch) return;
    throw new Error(
      head === null
        ? `HEAD is detached: check out ${g.branch} (git switch ${g.branch}) to write to this vault; reads still work`
        : `HEAD is on ${head}, but this vault writes ${g.branch}: check out ${g.branch} (git switch ${g.branch}) to write; reads still work`,
    );
  }

  /** Refuse an operation that needs a git-backed vault. */
  #requireGit(what: string): GitStore {
    if (!this.#git) throw new Error(gitStoreRequired(what));
    return this.#git;
  }

  // ------------------------------------------------------------- git writes

  async #gitUpsert(
    input: UpsertInput & { baseCommit?: string },
    id: string,
    title: string,
    opts: { allowOrphan?: boolean } & TransitionContext,
  ): Promise<Concept & { autoLinked?: { id: string; relation: string }; rev?: string }> {
    if (opts.allowOrphan) console.warn(`brainz: upsert_concept wrote "${id}" past the orphan guard (allowOrphan)`);
    return this.#commit((ctx) => this.#gitUpsertPlan(ctx, input, id, title, opts));
  }

  /**
   * An upsert planned against `ctx`'s head (the git write of upsertConcept,
   * and of transition_task). `by`/`note` (a workflow move) become the
   * commit's actor and its `Brainz-Note` trailer, which the derived
   * `transition` feed event carries.
   */
  async #gitUpsertPlan(
    ctx: PlanCtx,
    input: UpsertInput & { baseCommit?: string },
    id: string,
    title: string,
    opts: { allowOrphan?: boolean; lifecycle?: boolean } & TransitionContext,
  ): Promise<CommitPlan<Concept & { autoLinked?: { id: string; relation: string }; rev?: string }>> {
    {
      const now = new Date().toISOString();
      const cur = await ctx.readNode(id);
      const build = (from: NodeDoc | null): NodeDoc => {
        const data: Record<string, unknown> = from ? { ...from.frontmatter } : {};
        this.#applyUpsertFields(data, input, id, title);
        if (!from && data.createdAt === undefined) data.createdAt = now;
        data.updatedAt = now;
        return { frontmatter: data, body: ensureNewline(input.body) };
      };
      let next = build(cur?.doc ?? null);
      if (input.baseCommit !== undefined) {
        const base = await this.#nodeAtCommit(input.baseCommit, id, cur?.path);
        const baseRaw = base ? canonicalNote(base.doc.frontmatter, base.doc.body) : null;
        const oursRaw = cur ? canonicalNote(cur.doc.frontmatter, cur.doc.body) : null;
        if (baseRaw !== oursRaw) {
          // The node changed since the caller's base: 3-way merge instead of overwriting.
          const theirs = build(base?.doc ?? null);
          const merged = mergeNode(base?.doc ?? null, cur?.doc ?? null, theirs, { id, theirsTime: now });
          if (merged.status === "conflict") throw new MergeConflictError({ conflict: "merge", nodes: [merged.conflict] });
          next = merged.node ?? theirs;
          // Per-field merging can pair this edit's bucket with a stamp the
          // head gained since the base (released here, completed there).
          if (cur) dropStaleClaim(next.frontmatter, cur.doc.frontmatter);
        }
      }
      // Typed fields (SPEC.md "Typed concept schemas"): the node this commit
      // writes must satisfy its type's schema; lifecycle writes skip the check.
      if (!opts.lifecycle) {
        const type = noteType(next.frontmatter.type);
        assertConceptWrite(type, this.typeSchema(type), parseFields(next.frontmatter.fields), next.body, this.fieldValidationContext());
      }
      // The orphan invariant (SPEC.md "Orphan guard"), checked against the
      // head this commit lands on: a lost CAS re-checks against the new head.
      let autoLinked: { id: string; relation: string } | undefined;
      if (!opts.allowOrphan) {
        const relationsOf = () =>
          normalizeRelations(
            next.frontmatter.relations && typeof next.frontmatter.relations === "object" && !Array.isArray(next.frontmatter.relations)
              ? (next.frontmatter.relations as Record<string, unknown>)
              : {},
          );
        const verdict = checkOrphanWrite(this.orphanView(), { kind: "upsert", id, targets: linkTargetsOf(relationsOf(), next.body) });
        if (!verdict.ok && verdict.conflict === "unlinked") {
          const suggestions = await this.#linkSuggestions({ id, title, type: String(next.frontmatter.type ?? "concept"), body: next.body });
          const pick = pickAutoLink(suggestions, this.taskGuardSettings());
          if (!pick) throw new Error(orphanConflictMessage(verdict, suggestions));
          const rel = relationsOf();
          next.frontmatter.relations = { ...rel, [pick.relation]: [...(rel[pick.relation] ?? []), pick.id] };
          autoLinked = { id: pick.id, relation: pick.relation };
        } else if (!verdict.ok) {
          throw new Error(orphanConflictMessage(verdict));
        }
      }
      const type = typeof next.frontmatter.type === "string" ? next.frontmatter.type : "concept";
      const filePath = cur?.path ?? nodePath({ id, type, createdAt: next.frontmatter.createdAt });
      if (!cur) {
        const held = (await ctx.readText(filePath)) ?? this.#unreadableInWorktree(filePath);
        if (held !== null) assertOwnNote(filePath, held, id);
      }
      const note = opts.note?.replace(/\s+/g, " ").trim();
      return {
        writes: [{ path: filePath, content: canonicalNote(next.frontmatter, next.body) }],
        op: cur ? "edit" : "create",
        actor: opts.by?.trim() || this.actor,
        summary: `${cur ? "Edit" : "Create"} ${id}`,
        nodes: [id],
        ...(note ? { trailers: [["Brainz-Note", note] as [string, string]] } : {}),
        // `rev` is the commit this write made, never a later one: the content
        // read back can only be as new or newer, so a caller that passes it as
        // baseCommit merges against what it saw rather than overwriting.
        done: (rev) => {
          const saved = this.#savedConcept(id);
          return { ...saved, ...(autoLinked ? { autoLinked } : {}), ...(rev ? { rev } : {}) };
        },
      };
    }
  }

  /**
   * delete_concept on a git vault: the orphan check (and a `reparentTo`'s
   * links for the neighbours it would orphan) and the delete are one commit.
   */
  async #gitDelete(id: string, opts: { reparentTo?: string }): Promise<{ deleted: boolean; reparented?: string[] }> {
    return this.#commit<{ deleted: boolean; reparented?: string[] }>(async (ctx) => {
      const cur = await ctx.readNode(id);
      if (!cur) return { result: { deleted: false } };
      const verdict = checkOrphanWrite(this.orphanView(), {
        kind: "delete",
        id,
        ...(opts.reparentTo !== undefined ? { reparentTo: opts.reparentTo } : {}),
      });
      if (!verdict.ok) throw new Error(orphanConflictMessage(verdict));
      const writes: { path: string; content: string | null }[] = [];
      const reparented = verdict.reparent ?? [];
      for (const n of reparented) {
        const node = await ctx.readNode(n);
        if (!node) continue;
        const data = { ...node.doc.frontmatter };
        const rel = normalizeRelations(
          data.relations && typeof data.relations === "object" && !Array.isArray(data.relations)
            ? (data.relations as Record<string, unknown>)
            : {},
        );
        const list = rel.related_to ?? [];
        if (!list.includes(opts.reparentTo!)) data.relations = { ...rel, related_to: [...list, opts.reparentTo!] };
        writes.push({ path: node.path, content: canonicalNote(data, node.doc.body) });
      }
      writes.push({ path: cur.path, content: null });
      return {
        writes,
        op: "delete",
        actor: this.actor,
        summary: `Delete ${id}`,
        nodes: [id, ...reparented],
        done: () => (reparented.length > 0 ? { deleted: true, reparented } : { deleted: true }),
      };
    });
  }

  async #gitLink(from: string, to: string, relation: string): Promise<void> {
    await this.#commit<void>(async (ctx) => {
      const cur = await ctx.readNode(from);
      if (!cur) throw new Error(`unknown concept: ${from}`);
      const data = { ...cur.doc.frontmatter };
      const relations =
        data.relations && typeof data.relations === "object" && !Array.isArray(data.relations)
          ? { ...(data.relations as Record<string, unknown>) }
          : {};
      const current = relations[relation];
      const list = Array.isArray(current)
        ? current.map((v) => String(v))
        : typeof current === "string" && current
          ? [current]
          : [];
      if (list.includes(to)) return { result: undefined };
      list.push(to);
      relations[relation] = list;
      data.relations = relations;
      data.updatedAt = new Date().toISOString();
      return {
        writes: [{ path: cur.path, content: canonicalNote(data, cur.doc.body) }],
        op: "edit",
        actor: this.actor,
        summary: `Link ${from} ${relation} ${to}`,
        nodes: [from],
        done: () => undefined,
      };
    });
  }

  /**
   * A dream plan on a git vault: one `dream` commit planned against the head.
   * Like the folder path it applies only onto the revisions it read, all or
   * nothing (any note it touches changed at the head: nothing is written and
   * the sweep retries), and a delete that would now orphan a concept is
   * skipped; but the checks run against the head the commit lands on, and a
   * lost CAS re-runs them, so a concurrent write is never erased.
   */
  async #gitApplyDreamPlan(
    plan: DreamPlan,
    files: Map<string, { filePath: string; raw: string }>,
  ): Promise<{ ops: LocalDreamOp[]; skipped: string[]; skippedWrites: string[]; aborted: boolean }> {
    type Out = { ops: LocalDreamOp[]; skipped: string[]; skippedWrites: string[]; aborted: boolean };
    const all: LocalDreamOp[] = plan.ops.map((op) => {
      const prior = files.get(op.id);
      const filePath =
        prior?.filePath ??
        this.#abs(nodePath({ id: op.id, type: op.after?.type ?? "concept", createdAt: new Date().toISOString() }));
      const beforeRaw = prior?.raw ?? null;
      return { id: op.id, filePath, beforeRaw, afterRaw: op.after ? serializeDreamConcept(op.after, beforeRaw) : null };
    });
    return this.#commit<Out>(async (ctx) => {
      const skippedWrites: string[] = [];
      for (const o of all) if ((await ctx.readText(this.#rel(o.filePath))) !== o.beforeRaw) skippedWrites.push(o.id);
      if (skippedWrites.length > 0) {
        console.warn(`brainz: dream left the vault alone: ${skippedWrites.join(", ")} changed since it planned`);
        return { result: { ops: [], skipped: [], skippedWrites, aborted: true } };
      }
      const writesPlanned = all.filter((o) => o.afterRaw !== null);
      // The store as it will be after the writes, for the deletes' orphan check.
      const written = new Set(writesPlanned.map((o) => o.id));
      const ids = new Set((this.#db.prepare("SELECT id FROM concepts").all() as { id: string }[]).map((r) => r.id));
      let edges = this.edges().filter((e) => !written.has(e.from));
      for (const o of writesPlanned) {
        ids.add(o.id);
        const note = parseNote(o.afterRaw!, { fallbackId: o.id });
        for (const to of linkTargetsOf(note.relations, note.body)) edges.push({ from: o.id, to, relation: "related_to" });
      }
      const applied = [...writesPlanned];
      const skipped: string[] = [];
      for (const o of all.filter((x) => x.afterRaw === null)) {
        const verdict = checkOrphanWrite(memoryOrphanView(ids, edges), { kind: "delete", id: o.id });
        if (!verdict.ok) {
          console.warn(`brainz: dream kept "${o.id}": deleting it now would orphan a concept written during the sweep`);
          skipped.push(o.id);
          continue;
        }
        ids.delete(o.id);
        edges = edges.filter((e) => e.from !== o.id && e.to !== o.id);
        applied.push(o);
      }
      const out: Out = { ops: applied, skipped, skippedWrites: [], aborted: false };
      if (applied.length === 0) return { result: out };
      return {
        writes: applied.map((o) => ({ path: this.#rel(o.filePath), content: o.afterRaw })),
        op: "dream",
        actor: "dream",
        summary: `Dream: ${applied.length} change${applied.length === 1 ? "" : "s"}`,
        nodes: [...new Set(applied.map((o) => o.id))].sort(),
        done: () => out,
      };
    });
  }

  // ---------------------------------------------------- task lifecycle (both)

  /**
   * take_task (SPEC.md "Orchestration protocol"): claim `id`, or the oldest
   * claimable task. Claimable = open, or (git vaults) a `taken` claim whose
   * heartbeat is past the claim TTL. In a git vault the check and the claim
   * are one commit planned against the head, so two processes racing for a
   * task can't both win: the loser re-plans, sees it taken and is refused.
   * Returns the claimed task and the decisions mark from before this claim.
   * A repeated `requestId` returns the task its first call claimed, claiming
   * nothing (SPEC.md "take_task retries").
   */
  async takeTask(args: { id?: string; takenBy?: string; requestId?: string } = {}): Promise<{ task: Concept; priorMark: string | undefined }> {
    const requestId = args.requestId?.trim() || undefined;
    if (!requestId) return this.#claimTask(args, undefined);
    // Calls with one id made here run one after the other: the later ones find the first one's claim.
    const earlier = this.#claimsRunning.get(requestId);
    const run = (earlier ?? Promise.resolve()).catch(() => undefined).then(() => this.#claimTask(args, requestId));
    this.#claimsRunning.set(requestId, run);
    try {
      return await run;
    } finally {
      if (this.#claimsRunning.get(requestId) === run) this.#claimsRunning.delete(requestId);
    }
  }

  /** The take_task calls in progress here, by requestId (the last one of each). */
  #claimsRunning = new Map<string, Promise<unknown>>();

  /**
   * What the history says of a request's claims (engine checkClaimRetry). In a
   * git vault a claim is its commit: it landed if the branch has that commit,
   * and stands while no later one changed who holds the task, so a release and
   * a retake that restore the same holder and time never pass for it. In a
   * folder vault the write that ends a claim closes the record; one whose call
   * died first landed if the task was taken since (someone else's take counts
   * too, which only makes the retry refuse).
   */
  #claimHistory(record: ClaimRequestRecord): { landed: boolean; stands?: (claim: RequestClaim) => boolean } {
    const claims = requestClaims(record);
    if (!this.#git) {
      const landed =
        record.landed === 1 ||
        this.taskEvents().some((e) => e.task === record.task && e.kind === "taken" && Date.parse(e.at) >= Date.parse(claims[0].at));
      return { landed };
    }
    const onBranch = this.#db.prepare("SELECT 1 FROM git_commit WHERE sha = ?");
    return {
      landed: record.landed === 1 || claims.some((c) => c.commit !== undefined && onBranch.get(c.commit) !== undefined),
      stands: (c) => c.commit !== undefined && this.#claimStands(record.task, c.commit),
    };
  }

  /** Is `commit` on the branch, with no later one that took, released, completed, reopened or deleted the task? */
  #claimStands(task: string, commit: string): boolean {
    const row = this.#db.prepare("SELECT pos FROM git_commit WHERE sha = ?").get(commit) as { pos: number } | undefined;
    if (!row) return false;
    return !this.#db
      .prepare(
        "SELECT 1 FROM git_event WHERE task = ? AND pos > ? AND kind IN ('taken', 'released', 'done', 'reopened', 'deleted') LIMIT 1",
      )
      .get(task, row.pos);
  }

  async #claimTask(
    args: { id?: string; takenBy?: string },
    requestId: string | undefined,
  ): Promise<{ task: Concept; priorMark: string | undefined }> {
    const takenBy = args.takenBy?.trim() || "an agent";
    if (!this.#git) return this.#legacyTake(args.id, takenBy, requestId);
    return this.#commit<{ task: Concept; priorMark: string | undefined }>(async (ctx) => {
      const now = Date.now();
      const heartbeatOf = (task: string, takenAt: string | undefined, lane: unknown): TaskLane | undefined => {
        const at = this.#laneMeta(task, takenAt, normalizeLane(lane))?.heartbeatAt;
        return at ? { updatedAt: at } : undefined;
      };
      const record = requestId ? readClaimRequest(this.#side, requestId, now) : undefined;
      let target = args.id;
      if (record) {
        const cur = await ctx.readNode(record.task);
        const meta = cur ? parseNote(cur.raw, { fallbackId: record.task }).meta : null;
        // The record and the index may be newer than this plan's tree, so any
        // answer counts only if the branch is still where the plan began. No
        // await from here to the check: what was read is what is returned.
        const moved = (): boolean => this.#git!.repo.refs.readSync(this.#git!.branch) !== ctx.head;
        let claim: "held" | "unlanded";
        try {
          claim = checkClaimRetry(record, args.id, meta, this.#claimHistory(record));
        } catch (err) {
          if (moved()) return { replan: true };
          throw err;
        }
        if (claim === "held") {
          const fresh = isClaimFresh(meta!.takenAt, heartbeatOf(record.task, meta!.takenAt, cur!.doc.frontmatter.lane), now);
          const task = fresh ? this.#savedConcept(record.task) : null;
          if (moved()) return { replan: true };
          markClaimLanded(this.#side, requestId!);
          if (task) return { result: { task, priorMark: record.prior_mark ?? undefined } };
          record.landed = 1; // gone stale: renewed below
        }
        target = record.task;
      }
      if (!target) {
        const claimable = this.listConcepts({ type: "task" })
          .filter((m) => {
            const status = m.taskStatus ?? "open";
            return status === "open" || (status === "taken" && !isClaimFresh(m.takenAt, m.lane, now));
          })
          .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
        if (claimable.length === 0) throw new Error("no open tasks to take");
        target = claimable[0].id;
      }
      const cur = await ctx.readNode(target);
      if (!cur) throw new Error(`no task with id "${target}"`);
      const note = parseNote(cur.raw, { fallbackId: target });
      if (note.meta.type !== "task") throw new Error(`concept "${target}" is not a task`);
      const status = note.meta.taskStatus ?? "open";
      const stale = status === "taken" && !isClaimFresh(note.meta.takenAt, heartbeatOf(target, note.meta.takenAt, cur.doc.frontmatter.lane), now);
      if (status !== "open" && !stale) {
        throw new Error(`task "${target}" is already ${status}` + (note.meta.takenBy ? ` (by ${note.meta.takenBy})` : ""));
      }
      const priorMark = record
        ? (record.prior_mark ?? undefined)
        : decisionsMark(
            { taskStatus: status, ...(note.meta.takenAt ? { takenAt: note.meta.takenAt } : {}) },
            this.decisionAck(target)?.at,
          );
      const at = nextClaimTime(this.#side, target, now);
      // Through the upsert field rules, so a workflow `state` follows the bucket (SPEC.md "Task workflows").
      const data: Record<string, unknown> = { ...cur.doc.frontmatter };
      this.#applyUpsertFields(data, { title: note.meta.title, body: cur.doc.body, taskStatus: "taken", takenBy, takenAt: at }, target, note.meta.title);
      data.updatedAt = at;
      const id = target;
      return {
        writes: [{ path: cur.path, content: canonicalNote(data, cur.doc.body) }],
        op: "take",
        actor: takenBy,
        summary: `Take ${id}`,
        nodes: [id],
        ...(requestId
          ? {
              // Random, so no other claim is ever the same commit.
              trailers: [["Brainz-Claim", randomUUID()]] as [string, string][],
              reserve: (commit: string) => reserveClaim(this.#side, requestId, record, id, { at, by: takenBy, commit }, priorMark),
            }
          : {}),
        done: (commit) => {
          if (requestId) markClaimLanded(this.#side, requestId);
          const task = this.#savedConcept(id);
          // Released or passed on while this call was finishing: not this caller's any more.
          if (requestId && commit && !this.#claimStands(id, commit)) throw claimGone(id);
          return { task, priorMark };
        },
      };
    });
  }

  /** take_task on a folder vault: check, then write (no cross-process atomicity; see SPEC.md "Known limitations"). */
  async #legacyTake(
    id: string | undefined,
    takenBy: string,
    requestId: string | undefined,
  ): Promise<{ task: Concept; priorMark: string | undefined }> {
    for (;;) {
      const now = Date.now();
      const record = requestId ? readClaimRequest(this.#side, requestId, now) : undefined;
      if (record) {
        const held = this.getConcept(record.task);
        // Folder vaults have no lease: a claim there stands until it is released.
        if (checkClaimRetry(record, id, held, this.#claimHistory(record)) === "held") {
          markClaimLanded(this.#side, requestId!);
          return { task: held!, priorMark: record.prior_mark ?? undefined };
        }
      }
      const wanted = record?.task ?? id;
      let target: ConceptMeta;
      if (wanted) {
        const concept = this.getConcept(wanted);
        if (!concept) throw new Error(`no task with id "${wanted}"`);
        if (concept.type !== "task") throw new Error(`concept "${wanted}" is not a task`);
        const status = concept.taskStatus ?? "open";
        if (status !== "open") {
          throw new Error(`task "${wanted}" is already ${status}` + (concept.takenBy ? ` (by ${concept.takenBy})` : ""));
        }
        target = concept;
      } else {
        const open = this.listConcepts({ type: "task" })
          .filter((m) => (m.taskStatus ?? "open") === "open")
          .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
        if (open.length === 0) throw new Error("no open tasks to take");
        target = open[0];
      }
      const priorMark = record ? (record.prior_mark ?? undefined) : decisionsMark(target, this.decisionAck(target.id)?.at);
      const at = nextClaimTime(this.#side, target.id, now);
      if (requestId && !reserveClaim(this.#side, requestId, record, target.id, { at, by: takenBy }, priorMark)) continue;
      const task = await this.upsertConcept({
        id: target.id,
        title: target.title,
        body: this.getConcept(target.id)?.body ?? "",
        type: "task",
        taskStatus: "taken",
        takenBy,
        takenAt: at,
      }, { lifecycle: true });
      if (requestId) markClaimLanded(this.#side, requestId);
      return { task, priorMark };
    }
  }

  /** complete_task: mark done and append the outcome as an `## Outcome` section. */
  async completeTask(id: string, outcome: string): Promise<Concept> {
    const text = outcome?.trim();
    if (!this.#git) {
      const concept = this.getConcept(id);
      if (!concept) throw new Error(`no task with id "${id}"`);
      if (concept.type !== "task") throw new Error(`concept "${id}" is not a task`);
      if (!text) throw new Error("complete_task requires a non-empty `outcome`");
      return this.upsertConcept({
        id: concept.id,
        title: concept.title,
        body: `${outcomeBase(concept.body)}\n## Outcome\n\n${text}\n`,
        type: "task",
        taskStatus: "done",
        doneAt: new Date().toISOString(),
      }, { lifecycle: true });
    }
    return this.#commit<Concept>(async (ctx) => {
      const cur = await ctx.readNode(id);
      if (!cur) throw new Error(`no task with id "${id}"`);
      const note = parseNote(cur.raw, { fallbackId: id });
      if (note.meta.type !== "task") throw new Error(`concept "${id}" is not a task`);
      if (!text) throw new Error("complete_task requires a non-empty `outcome`");
      const at = new Date().toISOString();
      const data: Record<string, unknown> = { ...cur.doc.frontmatter };
      this.#applyUpsertFields(data, { title: note.meta.title, body: cur.doc.body, taskStatus: "done", doneAt: at }, id, note.meta.title);
      data.updatedAt = at;
      return {
        writes: [{ path: cur.path, content: canonicalNote(data, `${outcomeBase(cur.doc.body)}\n## Outcome\n\n${text}\n`) }],
        op: "complete",
        actor: note.meta.takenBy ?? this.actor,
        summary: `Complete ${id}`,
        nodes: [id],
        done: () => this.#savedConcept(id),
      };
    });
  }

  /**
   * set_lane (SPEC.md "Lane fields"): merge `lane` into the task's lane and
   * with `state` swap its `job-*` tag. The lane's branch, runner, head,
   * review and gate are committed (a `lane` commit, a feed event); machine,
   * worktree, terminal and the heartbeat (`updatedAt`) stay in .brainz/meta.db,
   * so a heartbeat alone never makes a commit. Git vaults only.
   */
  async setLane(args: { id: string; lane?: TaskLanePatch; state?: LaneState | null }): Promise<Concept> {
    const g = this.#requireGit("set_lane");
    const now = new Date().toISOString();
    await this.#commit<void>(async (ctx) => {
      const cur = await ctx.readNode(args.id);
      if (!cur) throw new Error(`unknown task: ${args.id}`);
      const note = parseNote(cur.raw, { fallbackId: args.id });
      if (note.meta.type !== "task") throw new Error(`not a task: ${args.id} (type ${note.meta.type})`);
      const stored = normalizeLane(cur.doc.frontmatter.lane);
      const next = splitLane(applyLanePatch(stored, args.lane ?? {}, now)).committed;
      const tags = args.state !== undefined ? laneStateTags(note.meta.tags, args.state) : note.meta.tags;
      if (sameJson(stored, next) && sameJson(note.meta.tags, tags)) return { result: undefined };
      const data: Record<string, unknown> = { ...cur.doc.frontmatter, tags, updatedAt: now };
      if (next) data.lane = next;
      else delete data.lane;
      return {
        writes: [{ path: cur.path, content: canonicalNote(data, cur.doc.body) }],
        op: "lane",
        actor: next?.runner ?? this.actor,
        summary: `Lane ${args.id}${args.state ? `: ${args.state}` : ""}`,
        nodes: [args.id],
        done: () => undefined,
      };
    });
    // Host-private fields and the heartbeat: merged into the row as stored now.
    g.meta.transaction(() => {
      const cur = readLaneMeta(g.meta, args.id) ?? {};
      const { claim: _old, ...kept } = cur;
      const merged: LaneMeta = { ...kept, heartbeatAt: now, ...this.#claimOf(args.id) };
      for (const k of ["machine", "worktree", "terminal"] as const) {
        const v = args.lane?.[k];
        if (v === null) delete merged[k];
        else if (typeof v === "string" && v.trim()) merged[k] = v.trim().slice(0, 500);
      }
      writeLaneMeta(g.meta, args.id, merged);
    })();
    return this.#savedConcept(args.id);
  }

  /**
   * clear_lane: drop the task's lane (committed and private) and its `job-*`
   * tags. A taken task keeps the heartbeat (engine clearedLane), so its claim
   * stays as fresh as it was. Git vaults only.
   */
  async clearLane(id: string): Promise<Concept> {
    const g = this.#requireGit("clear_lane");
    await this.#commit<void>(async (ctx) => {
      const cur = await ctx.readNode(id);
      if (!cur) throw new Error(`unknown task: ${id}`);
      const note = parseNote(cur.raw, { fallbackId: id });
      if (note.meta.type !== "task") throw new Error(`not a task: ${id} (type ${note.meta.type})`);
      const tags = laneStateTags(note.meta.tags, null);
      if (cur.doc.frontmatter.lane === undefined && sameJson(tags, note.meta.tags)) return { result: undefined };
      const data: Record<string, unknown> = { ...cur.doc.frontmatter, tags, updatedAt: new Date().toISOString() };
      delete data.lane;
      return {
        writes: [{ path: cur.path, content: canonicalNote(data, cur.doc.body) }],
        op: "lane",
        actor: this.actor,
        summary: `Clear lane ${id}`,
        nodes: [id],
        done: () => undefined,
      };
    });
    g.meta.transaction(() => {
      const meta = this.#getMeta(id);
      const beat = clearedLane(meta?.taskStatus, meta?.lane);
      writeLaneMeta(g.meta, id, beat ? { heartbeatAt: beat.updatedAt, ...this.#claimOf(id) } : null);
    })();
    return this.#savedConcept(id);
  }

  /**
   * The task event feed (SPEC.md "Task event feed"), derived from the
   * branch's commits. Cursor `tf2.<commit>[.<n>]`: the commit whose events
   * were read and how many. A cursor this vault doesn't know (another
   * store's, or a commit no longer on the branch) answers `reset` with the
   * head. Git vaults only. An unknown `epic` throws UnknownScopeError.
   */
  async taskFeed(opts: TaskFeedOptions = {}): Promise<TaskFeedResult> {
    this.#requireGit("task_events");
    const head = await this.#syncIndex();
    const headCursor = encodeGitFeedCursor({ sha: head });
    const concepts = (this.#db.prepare("SELECT id, tags FROM concepts").all() as { id: string; tags: string }[]).map(
      (r) => ({ id: r.id, tags: JSON.parse(r.tags) as string[] }),
    );
    const match = taskFeedFilter(opts, concepts, this.edges());
    if (opts.since === "now") return { events: [], cursor: headCursor, hasMore: false };
    let fromPos = 0;
    let fromN = Number.MAX_SAFE_INTEGER;
    if (opts.since !== undefined) {
      const c = decodeGitFeedCursor(opts.since);
      if (!c) return { events: [], cursor: headCursor, hasMore: false, reset: true };
      if (c.sha !== null) {
        const row = this.#db.prepare("SELECT pos FROM git_commit WHERE sha = ?").get(c.sha) as { pos: number } | undefined;
        if (!row) return { events: [], cursor: headCursor, hasMore: false, reset: true };
        fromPos = row.pos;
        fromN = c.consumed === undefined ? Number.MAX_SAFE_INTEGER : c.consumed - 1;
      }
    }
    type Row = {
      pos: number;
      n: number;
      sha: string;
      at: string;
      task: string;
      kind: string;
      by: string | null;
      scope: string | null;
      points: number | null;
      backfilled: number | null;
      hidden: number | null;
      data: string | null;
    };
    const rows = this.#db
      .prepare(
        `SELECT e.pos, e.n, c.sha, e.at, e.task, e.kind, e.by, e.scope, e.points, e.backfilled, e.hidden, e.data
         FROM git_event e JOIN git_commit c ON c.pos = e.pos
         WHERE e.pos > ? OR (e.pos = ? AND e.n > ?) ORDER BY e.pos, e.n LIMIT ?`,
      )
      .all(fromPos, fromPos, fromN, TASK_FEED_MAX_SCAN + 1) as Row[];
    const entries: FeedEntry[] = rows.slice(0, TASK_FEED_MAX_SCAN).map((r, i) => {
      const e: TaskFeedEvent = { at: r.at, task: r.task, kind: r.kind as TaskFeedEvent["kind"] };
      if (r.by !== null) e.by = r.by;
      if (r.scope !== null) e.scope = r.scope;
      if (r.kind === "estimated") e.points = r.points === null ? null : Number(r.points);
      if (r.backfilled) e.backfilled = true;
      if (r.data) {
        try {
          const d = JSON.parse(r.data) as Partial<TaskFeedEvent>;
          if (Array.isArray(d.fields)) e.fields = d.fields.map(String);
          if (typeof d.concept === "string") e.concept = d.concept;
          if (typeof d.change === "string") e.change = d.change;
          if (typeof d.via === "string") e.via = d.via;
          if (typeof d.from === "string") e.from = d.from;
          if (typeof d.to === "string") e.to = d.to;
          if (typeof d.note === "string") e.note = d.note;
          if (r.kind === "lane") e.lane = d.lane ? (normalizeLane(d.lane) ?? null) : null;
        } catch {
          /* a mangled payload: the event keeps its kind */
        }
      } else if (r.kind === "lane") {
        e.lane = null;
      }
      return { pos: i, event: e, ...(r.hidden ? { hidden: true } : {}) };
    });
    const page = selectFeedPage(entries, feedLimit(opts.limit), match);
    const last = page.lastPos === undefined ? undefined : rows[page.lastPos];
    const cursor = last
      ? encodeGitFeedCursor({ sha: last.sha, consumed: last.n + 1 })
      : (opts.since ?? encodeGitFeedCursor({ sha: null }));
    return { events: page.events, cursor, hasMore: page.hasMore || rows.length > TASK_FEED_MAX_SCAN };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
    if (this.#git) {
      this.#git.meta.close();
      this.#git.repo.close();
    }
  }
}

/** The decision fields of a task read (contracts decisionFlowFields; SPEC.md "Decision flow"). */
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

/** A plan whose apply wrote nothing (a file it touches changed since): nothing applied, `rejected.changed`. */
function abortedPlan(plan: DreamPlan, changed: readonly string[]): DreamPlan {
  return {
    ...plan,
    status: "nothing",
    ops: [],
    applied: [],
    rejected: { ...plan.rejected, changed: (plan.rejected.changed ?? 0) + changed.length },
  };
}

/** Why an operation needs a git-backed vault, and how to get one. */
export function gitStoreRequired(what: string): string {
  return `${what} needs a git-backed vault: run \`brainz migrate\` to put this vault on git (see SPEC.md "Git-backed vaults")`;
}

/**
 * An upsert with a stale `baseCommit` whose 3-way merge overlaps (SPEC.md
 * "Vault format"): the node was not written. `conflict` is the
 * `{conflict: "merge", nodes}` shape (engine MergeConflict).
 */
export class MergeConflictError extends Error {
  readonly conflict: MergeConflict;
  constructor(conflict: MergeConflict) {
    super(
      `the note changed since baseCommit and both edits touch the same lines: ${conflict.nodes.map((n) => n.id).join(", ")}; re-read it and retry`,
    );
    this.name = "MergeConflictError";
    this.conflict = conflict;
  }
}

/** A task body ready for an appended section: trailing blank lines collapsed to one newline. */
function outcomeBase(body: string): string {
  return body.endsWith("\n") ? body.replace(/\n+$/, "\n") : `${body}\n`;
}

/** When a file was created on this disk (its mtime where the filesystem doesn't say), ISO. */
export function fileBirth(filePath: string): string | undefined {
  try {
    const st = fs.statSync(filePath);
    return new Date(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs).toISOString();
  } catch {
    return undefined;
  }
}

/**
 * The creation dates `brainz migrate`'s import commit carries for task notes
 * without `createdAt`: one backfilled `created` event per line of its body.
 */
function importedBirths(message: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const { event: e } of historyEvents(message)) {
    if (e.kind === "created" && !Number.isNaN(Date.parse(e.at))) out.set(e.task, e.at);
  }
  return out;
}

/** The legacy task events a replayed history commit carries (one JSON object per line of its body). */
function historyEvents(message: string): DerivedEvent[] {
  const kinds = new Set<string>(TASK_EVENT_KINDS);
  const out: DerivedEvent[] = [];
  for (const line of message.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line) as Partial<TaskEvent>;
      if (typeof e.at === "string" && typeof e.task === "string" && typeof e.kind === "string" && kinds.has(e.kind)) {
        if (e.backfilled !== undefined && e.backfilled !== true) delete e.backfilled;
        out.push({ event: e as TaskFeedEvent, hidden: true });
      }
    } catch {
      /* not an event line */
    }
  }
  return out;
}

/** A create_task plan found the head moved past the one its guard checked: re-run the guard. */
class HeadMoved extends Error {
  constructor() {
    super("head moved");
  }
}

/** A regular file's text, or null when there is none. A symlink is not followed: it may lead out of the vault. */
function readRegularFile(file: string): string | null {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file, "utf8") : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The refusal to touch a note that can't be read. Quotes nothing from it, as the YAML error would. */
const unreadableNote = (id: string, rel: string): string =>
  `can't use "${id}": ${rel} already exists and its frontmatter can't be read (see \`brainz validate\`); fix or move it first`;

/** Whether a note's frontmatter can be read. */
function readable(raw: string): boolean {
  try {
    readFrontmatter(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Throw unless the file at `rel`, where a new note `id` would be written, is
 * that note already. The index leaves out a file it can't read, so "no such
 * concept" does not mean the path is free. The message quotes nothing from
 * the file: the caller may not be allowed to read it.
 */
function assertOwnNote(rel: string, raw: string, id: string): void {
  if (!readable(raw)) throw new Error(unreadableNote(id, rel));
  if (noteIdAt(rel, raw) !== id) throw new Error(`can't write "${id}": ${rel} already holds another concept`);
}

/** The id of the note at `rel`: its own, else its file name's. */
function noteIdAt(rel: string, raw: string | null): string {
  const fallback = path.posix.basename(rel).replace(/\.md$/i, "");
  if (raw === null) return slugify(fallback);
  try {
    return parseNote(raw, { fallbackId: fallback }).meta.id;
  } catch {
    return slugify(fallback);
  }
}

/**
 * 3-way merge of a hand edit (`theirs`) with the branch (`ours`), both based
 * on `base`: a note by the engine's `mergeNode`, the config setting by
 * setting. A side that already holds the result keeps its exact text. On a
 * conflict the caller keeps the hand edit.
 */
function mergeHandEdit(
  rel: string,
  base: string | null,
  ours: string | null,
  theirs: string | null,
): { conflict: false; text: string | null } | { conflict: true } {
  if (ours === theirs || ours === base) return { conflict: false, text: theirs };
  if (theirs === base) return { conflict: false, text: ours };
  if (rel === CONFIG_FILE) {
    const theirsConfig = parseConfigText(theirs);
    if (!theirsConfig) return { conflict: true };
    const oursConfig = parseConfigText(ours);
    const merged = oursConfig ? mergeConfig(parseConfigText(base) ?? {}, oursConfig, theirsConfig) : theirsConfig;
    const text = sameJson(merged, theirsConfig) ? theirs : sameJson(merged, oursConfig) ? ours : `${JSON.stringify(merged, null, 2)}\n`;
    return { conflict: false, text };
  }
  const parse = (raw: string | null): NodeDoc | null => (raw === null ? null : parseNodeDoc(raw));
  const canonical = (doc: NodeDoc | null): string | null => (doc ? canonicalNote(doc.frontmatter, doc.body) : null);
  let docs: (NodeDoc | null)[];
  try {
    docs = [base, ours, theirs].map(parse);
  } catch {
    return { conflict: true }; // a version can't be parsed
  }
  const [b, o, t] = docs as [NodeDoc | null, NodeDoc | null, NodeDoc | null];
  const merged = mergeNode(b, o, t, { id: noteIdAt(rel, theirs ?? ours) });
  if (merged.status === "conflict") return { conflict: true };
  const text = canonical(merged.node);
  return { conflict: false, text: text === canonical(o) ? ours : text === canonical(t) ? theirs : text };
}

/**
 * 3-way merge of two versions of a note or the config that never conflicts:
 * where both changed one setting, field or run of lines, `winner`'s stays
 * (with `wholeLists`, so does a list both changed). A side that already holds
 * the result keeps its exact text. Throws when a version can't be parsed.
 */
function mergePreferring(rel: string, base: string | null, other: string, winner: string, wholeLists = false): string {
  if (other === winner || other === base) return winner;
  if (winner === base) return other;
  if (rel === CONFIG_FILE) {
    const [o, w] = [parseConfigText(other), parseConfigText(winner)];
    if (!o || !w) throw new Error(`${rel} is not a JSON object`);
    const merged = mergeConfig(parseConfigText(base) ?? {}, o, w);
    if (configDistance(merged, w) === 0) return winner;
    return configDistance(merged, o) === 0 ? other : `${JSON.stringify(merged, null, 2)}\n`;
  }
  const parse = (raw: string): NodeDoc => parseNodeDoc(raw);
  const [o, w] = [parse(other), parse(winner)];
  const merged = mergeNode(base === null ? null : parse(base), o, w, { prefer: "theirs", wholeLists });
  if (merged.status === "conflict" || merged.node === null) return winner; // neither happens with `prefer` and both sides present
  const text = canonicalNote(merged.node.frontmatter, merged.node.body);
  if (text === canonicalNote(w.frontmatter, w.body)) return winner;
  return text === canonicalNote(o.frontmatter, o.body) ? other : text;
}

/** Whether two versions of a note or the config say the same, whatever their formatting. */
function sameContent(rel: string, a: string, b: string): boolean {
  if (a === b) return true;
  if (rel === CONFIG_FILE) return configDistance(parseConfigText(a) ?? {}, parseConfigText(b) ?? {}) === 0;
  const [x, y] = [parseNodeDoc(a), parseNodeDoc(b)];
  return canonicalNote(x.frontmatter, x.body) === canonicalNote(y.frontmatter, y.body);
}

/** True when `.brainz/worktree.lock` names a process on this host that no longer runs. */
function worktreeLockHolderGone(lockPath: string): boolean {
  let pid: number;
  let host: string;
  try {
    [pid, host] = ((raw) => [Number(raw[0]), raw[1] ?? ""] as [number, string])(fs.readFileSync(lockPath, "utf8").trim().split(" "));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || host !== os.hostname()) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * The branch a git vault reads and writes: the one `brainz migrate` recorded
 * (config `branch`), else the branch HEAD names, else an existing `main` or
 * `master`. Never a guess that would create a branch.
 */
function vaultBranch(config: VaultConfig, repo: GitRepo): string {
  if (typeof config.branch === "string" && config.branch) return config.branch;
  const head = repo.headBranch();
  if (head) return head;
  for (const b of ["main", "master"]) if (repo.refs.readSync(b) !== null) return b;
  return "main";
}

/**
 * The index of one branch. A process keeps the branch it opened on, so two
 * processes can read different branches of one vault; sharing an index, each
 * would clear the other's. `index.db` belongs to the first branch that opens
 * it (recorded in its `git_state`), and every other branch has its own
 * `index-<slug>-<hash>.db` beside it. The hash tells apart names that slug alike,
 * including on a case-insensitive file system.
 */
function openBranchIndex(brainzDir: string, branch: string): DatabaseType.Database {
  const shared = openDb(path.join(brainzDir, "index.db"));
  const owner = shared
    .transaction(() => {
      const recorded = stateGet(shared, "git_state", "branch");
      if (recorded !== null) return recorded;
      stateSet(shared, "git_state", "branch", branch);
      return branch;
    })
    .immediate();
  if (owner === branch) return shared;
  shared.close();
  const slug = slugify(branch).slice(0, 40);
  return openDb(path.join(brainzDir, `index-${slug}-${sha256(branch).slice(0, 12)}.db`));
}
