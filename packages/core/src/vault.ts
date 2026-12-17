import type DatabaseType from "better-sqlite3";
import {
  DECISION_OUTCOME_RE,
  DecisionGraph,
  SCOPE_SUGGESTION_TYPES,
  capDecisions,
  decisionsMark,
  isDecisionType,
  markNewDecisions,
  outcomeDecisionWarning,
  taskScopeSuggestions,
  unlinkedDecisionWarning,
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
  parseNote,
  readFrontmatter,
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
} from "@brainz/engine";
import type {
  BurndownOptions,
  BurndownResult,
  Concept,
  CreateTaskOutcome,
  LinkSuggestion,
  OrphanAttachReport,
  OrphanGuardView,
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
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { openDb } from "./db.js";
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
  [key: string]: unknown;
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
  file_path: string;
  created_at: string | null;
  updated_at: string | null;
  body: string;
  hash: string;
}

interface PendingEmbedding {
  id: string;
  text: string;
  hash: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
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
  #closed = false;
  /** In-memory half of the last-accessed throttle (engine AccessThrottle). */
  #accessThrottle = new AccessThrottle();

  /** "ready" while embeddings are (believed) usable; "unavailable" once the
   * provider is "none", missing, or has failed. Extra field beyond SPEC.md. */
  get embeddingStatus(): "ready" | "unavailable" {
    return this.#embeddingStatus;
  }

  private constructor(dir: string, db: DatabaseType.Database, config: VaultConfig) {
    this.dir = dir;
    this.#db = db;
    this.#config = config;
    const provider: string = config.embedding?.provider ?? "none";
    if (provider === "openai") {
      // Removed in favor of "cloudflare" (Workers AI). Legacy configs degrade
      // to keyword-only with a hint — never a crash.
      process.stderr.write(
        'brainz: embedding provider "openai" was removed — set "cloudflare" in brainz.config.json (falling back to keyword-only search)\n',
      );
      this.#embeddingStatus = "unavailable";
    } else if (
      provider === "none" ||
      (provider === "cloudflare" &&
        !(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN))
    ) {
      this.#embeddingStatus = "unavailable";
    } else {
      this.#embeddingStatus = "ready";
    }
  }

  /** Open (creating dirs/config if missing) and reindex a vault directory. */
  static async open(dir: string): Promise<Vault> {
    const abs = path.resolve(dir);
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

    const db = openDb(path.join(abs, ".brainz", "index.db"));
    const vault = new Vault(abs, db, config);
    await vault.reindex();
    return vault;
  }

  // ---------------------------------------------------------------- indexing

  /** Full rebuild from markdown (source of truth). Unchanged files (by content
   * hash) are skipped; embeddings are only recomputed when the hash changed. */
  async reindex(): Promise<void> {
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
    const hash = sha256(raw);
    const existing = this.#db
      .prepare("SELECT id, hash FROM concepts WHERE file_path = ?")
      .get(filePath) as { id: string; hash: string } | undefined;
    if (existing && existing.hash === hash) return; // unchanged: skip

    const fallbackId = path.basename(filePath).replace(/\.md$/i, "");
    const { meta, body, wikiLinks, relations } = parseNote(raw, { fallbackId });
    const concept: Concept = { ...meta, filePath, body };
    if (existing && existing.id !== concept.id) this.#removeConcept(existing.id);

    this.#db
      .prepare(
        `INSERT INTO concepts (id, title, type, status, product, tags, code_areas, task_status, taken_by, taken_at, done_at, start_date, end_date, estimate, state, refs, file_path, created_at, updated_at, body, hash)
         VALUES (@id, @title, @type, @status, @product, @tags, @code_areas, @task_status, @taken_by, @taken_at, @done_at, @start_date, @end_date, @estimate, @state, @refs, @file_path, @created_at, @updated_at, @body, @hash)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, type = excluded.type, status = excluded.status,
           product = excluded.product, tags = excluded.tags, code_areas = excluded.code_areas,
           task_status = excluded.task_status, taken_by = excluded.taken_by,
           taken_at = excluded.taken_at, done_at = excluded.done_at,
           start_date = excluded.start_date, end_date = excluded.end_date,
           estimate = excluded.estimate,
           state = excluded.state, refs = excluded.refs,
           file_path = excluded.file_path,
           created_at = excluded.created_at, updated_at = excluded.updated_at,
           body = excluded.body, hash = excluded.hash`,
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
        file_path: filePath,
        created_at: concept.createdAt ?? null,
        updated_at: concept.updatedAt ?? null,
        body: concept.body,
        hash,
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
    this.#db.prepare("DELETE FROM concept_access WHERE id = ?").run(id);
    this.#db.prepare("DELETE FROM decision_ack WHERE task = ?").run(id);
    this.#accessThrottle.forget(id);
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
    const embedder = await this.#embedderPromise;
    if (!embedder) this.#embeddingStatus = "unavailable";
    return embedder;
  }

  async #embedPending(pending: PendingEmbedding[]): Promise<void> {
    if (pending.length === 0) return;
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
      this.#embeddingStatus = "unavailable"; // degrade gracefully; keyword search still works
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
    const embedder = await this.#getEmbedder();
    if (!embedder) return null;
    let queryVec: Float32Array;
    try {
      [queryVec] = await embedder.embed([query]);
    } catch {
      this.#embeddingStatus = "unavailable";
      return null;
    }
    const rows = (
      type
        ? this.#db
            .prepare(
              "SELECT embeddings.id AS id, embeddings.vector AS vector FROM embeddings JOIN concepts ON concepts.id = embeddings.id WHERE concepts.type = ?",
            )
            .all(type)
        : this.#db.prepare("SELECT id, vector FROM embeddings").all()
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
    return { ...this.#rowToMeta(row), body: row.body };
  }

  #getMeta(id: string): ConceptMeta | null {
    const row = this.#db
      .prepare("SELECT * FROM concepts WHERE id = ?")
      .get(id) as ConceptRow | undefined;
    return row ? this.#rowToMeta(row) : null;
  }

  /** Every concept's last access, for bulk reads (one query instead of one per row). */
  #accessMap(): Map<string, { at: string; by: string }> {
    const rows = this.#db.prepare("SELECT id, at, by FROM concept_access").all() as {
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
    const last = access
      ? access.get(row.id)
      : (this.#db.prepare("SELECT at, by FROM concept_access WHERE id = ?").get(row.id) as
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
    const upsert = this.#db.prepare(ACCESS_UPSERT_SQL);
    this.#db.transaction(() => {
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
    return this.#db.prepare("SELECT at, by FROM decision_ack WHERE task = ?").get(taskId) as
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
    this.#db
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
   * migration only, logged) skips the check.
   */
  async upsertConcept(
    input: UpsertInput,
    opts: { allowOrphan?: boolean } & TransitionContext = {},
  ): Promise<Concept & { autoLinked?: { id: string; relation: string } }> {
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
    input: UpsertInput,
    opts: { allowOrphan?: boolean } & TransitionContext,
  ): Promise<Concept & { autoLinked?: { id: string; relation: string } }> {
    const title = input.title?.trim();
    if (!title) throw new Error("upsertConcept requires a non-empty title");
    const id = input.id?.trim() || slugify(title);
    if (!id) throw new Error(`could not derive an id from title: ${JSON.stringify(input.title)}`);

    const existing = this.getConcept(id);
    let filePath: string;
    let data: Record<string, unknown>;
    if (existing) {
      filePath = existing.filePath;
      const raw = await fsp.readFile(filePath, "utf8");
      data = readFrontmatter(raw).frontmatter; // preserve unknown keys
    } else {
      filePath = path.join(this.dir, "concepts", `${id}.md`);
      data = {};
    }

    this.#applyUpsertFields(data, input, id, title);

    const body = input.body.endsWith("\n") ? input.body : `${input.body}\n`;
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
    await fsp.writeFile(filePath, serializeNote(data, body));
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
   * records takenBy/takenAt, entering done doneAt) and records a `transition`
   * line in the task history with `by`, the time and `note`.
   */
  async transitionTask(args: { id: string; to: string; note?: string; by?: string }): Promise<{
    task: Concept;
    from: string;
    to: string;
  }> {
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
        { by, ...(note ? { note } : {}) },
      );
      return { task: saved, from, to: target.id };
    });
  }

  /** Write an upsert's fields into frontmatter `data` (undefined keeps, null clears dates/estimate). */
  #applyUpsertFields(data: Record<string, unknown>, input: UpsertInput, id: string, title: string): void {
    // Read before the type is overwritten: a new note, or one retyped to task, creates the task.
    const wasTask = data.type === "task";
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
    else if (input.refs !== undefined) data.refs = input.refs.length > 0 ? input.refs : undefined;
    if (data.refs === undefined) delete data.refs;
    if (input.takenBy !== undefined) data.taken_by = input.takenBy;
    if (input.takenAt !== undefined) data.taken_at = input.takenAt;
    if (input.doneAt !== undefined) data.done_at = input.doneAt;
    for (const [key, value] of [
      ["start_date", input.startDate],
      ["end_date", input.endDate],
      ["estimate", input.estimate],
    ] as const) {
      if (value === null) delete data[key];
      else if (value !== undefined) data[key] = value;
    }
    if (input.relations !== undefined) data.relations = input.relations;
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

  /** Task meta with `createdAt` filled from the note's file birth time when the frontmatter lacks it. */
  #datedMeta(m: ConceptMeta): ConceptMeta {
    if (m.type !== "task" || m.createdAt) return m;
    try {
      const st = fs.statSync(m.filePath);
      const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      return { ...m, createdAt: new Date(born).toISOString() };
    } catch {
      return m;
    }
  }

  #recordTaskDiff(
    before: { meta: ConceptMeta; edges: Edge[]; snap: TaskSnapshot | null } | null,
    after: { meta: ConceptMeta; snap: TaskSnapshot | null } | null,
    ctx: TransitionContext = {},
  ): void {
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
   * `createdAt` frontmatter is dated by its file's birth time for backfill.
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
        p.split(path.sep).some((seg) => seg === ".brainz" || seg === "node_modules"),
      ignoreInitial: true,
    });
    const pendingPaths = new Set<string>();
    let timer: NodeJS.Timeout | null = null;
    const schedule = (p: string): void => {
      if (!p.toLowerCase().endsWith(".md")) return;
      pendingPaths.add(path.resolve(p));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const paths = [...pendingPaths];
        pendingPaths.clear();
        void (async () => {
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
    return () => {
      if (timer) clearTimeout(timer);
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
    if (iso === null) delete this.#config.onboardedAt;
    else this.#config.onboardedAt = iso;
    const configPath = path.join(this.dir, "brainz.config.json");
    await fsp.writeFile(configPath, `${JSON.stringify(this.#config, null, 2)}\n`);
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
    });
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
    if (iso === null) delete this.#config.lastSyncedAt;
    else this.#config.lastSyncedAt = iso;
    const configPath = path.join(this.dir, "brainz.config.json");
    await fsp.writeFile(configPath, `${JSON.stringify(this.#config, null, 2)}\n`);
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
    });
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
    const next = patchDreamSettings(this.dreamSettings(), patch);
    this.#config.dreaming = next;
    await this.#writeConfig();
    return next;
  }

  // ---------------------------------------------------------- task workflow

  /** The vault's task workflow (brainz.config.json `taskWorkflow`; an absent or invalid one is the default). */
  taskWorkflow(): TaskWorkflow {
    return workflowOrDefault(this.#config.taskWorkflow);
  }

  /** Whether the vault uses the built-in open/taken/done workflow. */
  get hasDefaultWorkflow(): boolean {
    return isDefaultWorkflow(this.taskWorkflow());
  }

  /**
   * Replace the task workflow in brainz.config.json (validated; throws
   * WorkflowConfigError), or with null go back to the default. Tasks keep
   * their stored state; one the new workflow lacks reads as its bucket's
   * first state.
   */
  async configureTaskWorkflow(raw: unknown): Promise<TaskWorkflow> {
    if (raw === null) {
      delete this.#config.taskWorkflow;
    } else {
      this.#config.taskWorkflow = parseWorkflow(raw);
    }
    await this.#writeConfig();
    return this.taskWorkflow();
  }

  // -------------------------------------------------------------- task guard

  /** The create_task guard settings (brainz.config.json `taskGuard`), defaults filled in. */
  taskGuardSettings(): TaskGuardSettings {
    return normalizeTaskGuardSettings(this.#config.taskGuard);
  }

  /** Merge a change into brainz.config.json `taskGuard`. */
  async configureTaskGuard(patch: Partial<TaskGuardSettings>): Promise<TaskGuardSettings> {
    const next = patchTaskGuardSettings(this.taskGuardSettings(), patch);
    this.#config.taskGuard = next;
    await this.#writeConfig();
    return next;
  }

  /**
   * `create_task` through the engine guard (SPEC.md "create_task guard"):
   * never overwrites, refuses similar tasks with candidates, and resolves
   * with `duplicateOf` / `force`. Used by the stdio MCP server and the CLI.
   */
  async createTask(req: CreateTaskRequest, opts: { allowOrphan?: boolean } = {}): Promise<CreateTaskOutcome<Concept>> {
    const outcome = await runCreateTask<Concept>(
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
   * can still interleave (dreaming's merge pass catches those).
   */
  #createQueue = createSerialQueue();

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
      return this.#recordFromRaw(await fsp.readFile(filePath, "utf8"), id);
    } catch {
      return { id, title: id, type: "concept", body: "", tags: [], codeAreas: [], relations: {} };
    }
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
    for (const meta of this.listConcepts()) {
      let raw: string;
      let mtime: string;
      try {
        raw = await fsp.readFile(meta.filePath, "utf8");
        mtime = (await fsp.stat(meta.filePath)).mtime.toISOString();
      } catch {
        continue;
      }
      const parsed = parseNote(raw, { fallbackId: path.basename(meta.filePath, ".md") });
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
      this.#config.lastDreamAt = now;
      await this.#writeConfig();
      return { status: "idle", id: null };
    }
    const lightOnly = settings.mode === "light-only";
    const llm = lightOnly ? null : (opts.llm ?? null);
    const skipReason = lightOnly ? "light-only mode" : undefined;
    while (state.phase !== "deep") {
      state = await advanceSweep(state, snapshot, { llm, options, skipReason });
    }
    // Deep runs after REM, or on light's staged orphan links alone (no LLM
    // needed); light-only mode only reports them. Planned on the vault as it
    // is NOW (REM awaited a model, another writer may have written since), so
    // the orphan check in planDeep sees every concept the plan could orphan.
    const live = await this.#dreamSnapshot();
    const plan =
      state.rem.status === "ok" || (!lightOnly && hasAttachProposals(state))
        ? planDeep(state, live.snapshot, { now, options })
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
      ...(proposing ? { pending: { ...state, rem: { ...state.rem, proposals: plan.accepted } } } : {}),
    };
    await fsp.mkdir(this.#dreamsDir(), { recursive: true });
    await fsp.writeFile(
      path.join(this.#dreamsDir(), `${id}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
    );
    // The sweep's START is the next baseline, so edits made during it are seen next time.
    if (!result?.aborted) {
      this.#config.lastDreamAt = now;
      await this.#writeConfig();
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

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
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
