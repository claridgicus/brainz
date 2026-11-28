import type DatabaseType from "better-sqlite3";
import {
  advanceSweep,
  assembleContext,
  computeBurndown,
  diffTaskEvents,
  diffFeedEvents,
  feedSnapshot,
  applyLanePatch,
  decodeFeedCursor,
  encodeFeedCursor,
  feedLimit,
  feedLineCheck,
  isTaskFeedKind,
  laneStateTags,
  normalizeLane,
  selectFeedPage,
  taskFeedFilter,
  DECISION_CHANGES,
  DECISION_TYPES,
  TASK_FEED_MAX_SCAN,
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
  replaceFrontmatter,
  mergeDreamConcept,
  rrfFuse,
  serializeNote,
  slugify,
  unpackVector,
} from "@brainz/engine";
import type {
  BurndownOptions,
  BurndownResult,
  Concept,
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
  FeedEntry,
  FeedSnapshot,
  LaneState,
  TaskEvent,
  TaskFeedEvent,
  TaskFeedOptions,
  TaskFeedResult,
  TaskLane,
  TaskLanePatch,
  TaskSnapshot,
  UpsertInput,
  VaultStats,
} from "@brainz/engine";
import { watch as chokidarWatch } from "chokidar";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { openDb, openReadOnlyDb } from "./db.js";
import { acquireWriterLock, type WriterLock } from "./writer-lock.js";
import { writeNoteFile } from "./atomic-write.js";
import { serializeDreamConcept, type LocalDreamOp, type LocalDreamRecord } from "./dream.js";
import { createEmbedder, type Embedder, type EmbeddingConfig } from "./embeddings.js";

/** A concept's history state: burndown + feed snapshots and what they came from. */
interface TaskState {
  meta: ConceptMeta;
  edges: Edge[];
  snap: TaskSnapshot | null;
  feed: FeedSnapshot | null;
}

/** One task-history jsonl line as a feed event; null when malformed or of an unknown kind. */
function parseFeedLine(line: string): TaskFeedEvent | null {
  if (!line.trim()) return null;
  try {
    const e = JSON.parse(line) as Partial<TaskFeedEvent>;
    if (
      typeof e.at !== "string" ||
      typeof e.task !== "string" ||
      typeof e.kind !== "string" ||
      !isTaskFeedKind(e.kind) ||
      Number.isNaN(Date.parse(e.at))
    ) {
      return null;
    }
    const out: TaskFeedEvent = { at: e.at, task: e.task, kind: e.kind };
    if (typeof e.by === "string") out.by = e.by;
    if (typeof e.scope === "string") out.scope = e.scope;
    if (e.kind === "estimated") out.points = typeof e.points === "number" ? e.points : null;
    if (e.backfilled === true) out.backfilled = true;
    if (Array.isArray(e.fields)) out.fields = e.fields.filter((f): f is string => typeof f === "string");
    if (typeof e.concept === "string") out.concept = e.concept;
    if (e.change !== undefined) {
      // Only the declared kinds reach the wire; a hand-mangled line is skipped
      // (it still advances the cursor), never served as an invalid page.
      if (!(DECISION_CHANGES as readonly string[]).includes(e.change as string)) return null;
      out.change = e.change;
    }
    if (e.kind === "decision" && (out.concept === undefined || out.change === undefined)) return null;
    if (e.kind === "lane") out.lane = e.lane ? (normalizeLane(e.lane) ?? null) : null;
    return out;
  } catch {
    return null;
  }
}

/** Raw note file writes on the write queue: atomic, indexed at once, no history. */
interface NoteFiles {
  write(filePath: string, text: string): Promise<void>;
  remove(filePath: string): Promise<void>;
}

/** NoteFiles plus `commit`: a task/concept write whose history is appended first. */
interface NoteWriter extends NoteFiles {
  commit(id: string, filePath: string, text: string | null): Promise<void>;
}

/** A note's current state as a DreamConcept (the third side of a dream merge). */
function dreamConceptOf(raw: string, fallbackId: string): DreamConcept {
  const { meta, body, relations } = parseNote(raw, { fallbackId });
  const c: DreamConcept = {
    id: meta.id,
    title: meta.title,
    type: meta.type,
    status: meta.status,
    tags: meta.tags,
    codeAreas: meta.codeAreas ?? [],
    relations,
    body,
  };
  if (meta.product !== undefined) c.product = meta.product;
  if (meta.taskStatus !== undefined) c.taskStatus = meta.taskStatus;
  if (meta.takenBy !== undefined) c.takenBy = meta.takenBy;
  if (meta.takenAt !== undefined) c.takenAt = meta.takenAt;
  if (meta.doneAt !== undefined) c.doneAt = meta.doneAt;
  if (meta.createdAt !== undefined) c.createdAt = meta.createdAt;
  if (meta.updatedAt !== undefined) c.updatedAt = meta.updatedAt;
  return c;
}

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
  lane: string | null;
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
  /** The vault-wide writer lock; null for a read-only open. */
  #writer: WriterLock | null = null;
  /** In-process write queue: one note write at a time per vault. */
  #writeQueue: Promise<void> = Promise.resolve();
  /** Writes started (queued or running, embedding included) and not yet finished. */
  #inflight = 0;
  /** Set by close() while writes are in flight: runs once they drain. */
  #onIdle: (() => void) | null = null;
  #closing: Promise<void> | null = null;
  /** The index db is a read-only view of the writer's (never written here). */
  #indexReadOnly = false;
  /** Notes whose file committed but whose indexing failed: reindexed before the next write. */
  #dirty = new Set<string>();
  /** Committed writes whose history lines failed to append: retried before the next write. */
  #unpublished: { txn: string; lines: (TaskEvent | TaskFeedEvent)[] }[] = [];

  /** True when opened with `{readOnly: true}`: every write throws. */
  get readOnly(): boolean {
    return this.#writer === null;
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

  /**
   * Open (creating dirs/config if missing) and reindex a vault directory.
   * Write mode (the default) takes the vault-wide writer lock: local vaults
   * have ONE writer process, and a second one gets {@link VaultLockedError}
   * naming the holder. `{readOnly: true}` takes no lock; its writes throw.
   */
  static async open(dir: string, opts: { readOnly?: boolean } = {}): Promise<Vault> {
    const abs = path.resolve(dir);
    await fsp.mkdir(path.join(abs, "concepts"), { recursive: true });
    await fsp.mkdir(path.join(abs, ".brainz"), { recursive: true });
    const writer = opts.readOnly ? null : acquireWriterLock(abs);
    try {
      return await Vault.#openLocked(abs, writer, opts.readOnly === true);
    } catch (err) {
      writer?.release();
      throw err;
    }
  }

  static async #openLocked(abs: string, writer: WriterLock | null, readOnly: boolean): Promise<Vault> {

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
      if (!readOnly) await fsp.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    }

    const indexPath = path.join(abs, ".brainz", "index.db");
    if (readOnly) {
      // A reader never writes anything: it reads the writer's index as it is
      // (read-only connection: no reindex, no cleanup, no embeddings), or,
      // with no index yet, a private in-memory index built from the markdown.
      const fileIndex = fs.existsSync(indexPath);
      const db = fileIndex ? openReadOnlyDb(indexPath) : openDb(":memory:");
      const vault = new Vault(abs, db, config);
      vault.#indexReadOnly = fileIndex;
      if (!fileIndex) await vault.#reindexInto();
      return vault;
    }
    const db = openDb(indexPath);
    const vault = new Vault(abs, db, config);
    vault.#writer = writer;
    await vault.#reindexInto();
    vault.#recoverIntents();
    return vault;
  }

  /** Throw unless this Vault holds the writer lock. */
  #assertWritable(): void {
    if (this.#closed) throw new Error("vault is closed");
    if (!this.#writer) throw new Error(`vault ${this.dir} is open read-only; open it for writing to change it`);
  }

  // ---------------------------------------------------------------- indexing

  /** Full rebuild from markdown (source of truth). Unchanged files (by content
   * hash) are skipped; embeddings are only recomputed when the hash changed.
   * Writer only: a read-only open never writes the index. */
  async reindex(): Promise<void> {
    this.#assertWritable();
    await this.#reindexInto();
  }

  async #reindexInto(): Promise<void> {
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
    const pending: PendingEmbedding[] = [];
    this.#indexNow(filePath, pending);
    await this.#embedPending(pending);
  }

  /** Index one file synchronously (or drop its rows if it is gone); embeddings are queued in `pending`. */
  #indexNow(filePath: string, pending: PendingEmbedding[]): void {
    if (!fs.existsSync(filePath)) {
      const row = this.#db
        .prepare("SELECT id FROM concepts WHERE file_path = ?")
        .get(filePath) as { id: string } | undefined;
      if (row) this.#removeConcept(row.id);
      return;
    }
    this.#indexFile(filePath, pending);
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
        `INSERT INTO concepts (id, title, type, status, product, tags, code_areas, task_status, taken_by, taken_at, done_at, start_date, end_date, estimate, lane, file_path, created_at, updated_at, body, hash)
         VALUES (@id, @title, @type, @status, @product, @tags, @code_areas, @task_status, @taken_by, @taken_at, @done_at, @start_date, @end_date, @estimate, @lane, @file_path, @created_at, @updated_at, @body, @hash)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, type = excluded.type, status = excluded.status,
           product = excluded.product, tags = excluded.tags, code_areas = excluded.code_areas,
           task_status = excluded.task_status, taken_by = excluded.taken_by,
           taken_at = excluded.taken_at, done_at = excluded.done_at,
           start_date = excluded.start_date, end_date = excluded.end_date,
           estimate = excluded.estimate, lane = excluded.lane,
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
        lane: concept.lane ? JSON.stringify(concept.lane) : null,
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
    // Only the writer stores vectors (a reader's in-memory index stays keyword-only).
    if (pending.length === 0 || !this.#writer) return;
    const embedder = await this.#getEmbedder();
    if (!embedder) return;
    const currentHash = this.#db.prepare("SELECT hash FROM concepts WHERE id = ?");
    const insert = this.#db.prepare(
      `INSERT INTO embeddings (id, vector, hash) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET vector = excluded.vector, hash = excluded.hash`,
    );
    try {
      // Providers batch internally (Cloudflare chunks texts per request).
      const vectors = await embedder.embed(pending.map((p) => p.text));
      pending.forEach((p, j) => {
        // Store a vector only for the content it was computed from: a newer
        // write may have changed the note while this request was in flight.
        const current = currentHash.get(p.id) as { hash: string } | undefined;
        if (current?.hash !== p.hash) return;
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
      hits = this.#keywordSearch(opts.query, fetchN);
    } else {
      const semantic = await this.#semanticSearch(opts.query, fetchN);
      if (semantic === null) {
        // Embeddings unavailable: hybrid/semantic silently fall back to keyword.
        hits = this.#keywordSearch(opts.query, fetchN);
      } else if (mode === "semantic") {
        hits = semantic;
      } else {
        hits = this.#fuse(this.#keywordSearch(opts.query, fetchN), semantic);
      }
    }

    return hits.filter((h) => this.#matchesFilters(h.concept, opts)).slice(0, limit);
  }

  #matchesFilters(meta: ConceptMeta, opts: SearchOptions): boolean {
    if (opts.product && meta.product !== opts.product) return false;
    if (opts.type && meta.type !== opts.type) return false;
    if (opts.tags && opts.tags.length > 0) {
      const have = new Set(meta.tags);
      if (!opts.tags.every((t) => have.has(t))) return false;
    }
    return true;
  }

  #keywordSearch(query: string, limit: number): SearchHit[] {
    // Never pass raw user input to MATCH: build an FTS query from tokenized,
    // quoted terms only.
    const terms = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 32);
    if (terms.length === 0) return [];
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
    const rows = this.#db
      .prepare(
        `SELECT rowid, bm25(concepts_fts) AS rank,
                snippet(concepts_fts, 1, '', '', '…', 16) AS snip
         FROM concepts_fts WHERE concepts_fts MATCH ?
         ORDER BY rank LIMIT ?`,
      )
      .all(ftsQuery, limit) as { rowid: number; rank: number; snip: string | null }[];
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
  async #semanticSearch(query: string, limit: number): Promise<SearchHit[] | null> {
    const embedder = await this.#getEmbedder();
    if (!embedder) return null;
    let queryVec: Float32Array;
    try {
      [queryVec] = await embedder.embed([query]);
    } catch {
      this.#embeddingStatus = "unavailable";
      return null;
    }
    const rows = this.#db
      .prepare("SELECT id, vector FROM embeddings")
      .all() as { id: string; vector: Buffer }[];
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

  #rowToMeta(row: ConceptRow): ConceptMeta {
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
    if (row.lane) {
      try {
        const lane = normalizeLane(JSON.parse(row.lane));
        if (lane) meta.lane = lane;
      } catch {
        /* a mangled row: the next reindex rewrites it */
      }
    }
    if (row.product !== null) meta.product = row.product;
    if (row.created_at !== null) meta.createdAt = row.created_at;
    if (row.updated_at !== null) meta.updatedAt = row.updated_at;
    return meta;
  }

  edges(): Edge[] {
    const rows = this.#db
      .prepare("SELECT from_id, to_id, relation FROM edges ORDER BY from_id, to_id, relation")
      .all() as { from_id: string; to_id: string; relation: string }[];
    return rows.map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
  }

  listConcepts(filter?: { product?: string; type?: ConceptType; tag?: string }): ConceptMeta[] {
    const rows = this.#db
      .prepare("SELECT * FROM concepts ORDER BY id")
      .all() as ConceptRow[];
    return rows
      .map((r) => this.#rowToMeta(r))
      .filter((m) => {
        if (filter?.product && m.product !== filter.product) return false;
        if (filter?.type && m.type !== filter.type) return false;
        if (filter?.tag && !m.tags.includes(filter.tag)) return false;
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
      const hits = await this.search({ query: opts.query, product: opts.product, limit: 10 });
      seedIds.push(...hits.map((hit) => hit.concept.id));
    }

    return assembleContext(
      seedIds,
      {
        edges: this.edges(),
        getMeta: (id) => this.#getMeta(id),
        getConcept: (id) => this.getConcept(id),
      },
      { depth: opts.depth, tokenBudget: opts.tokenBudget, product: opts.product },
    );
  }

  // ----------------------------------------------------------------- writes

  async upsertConcept(input: UpsertInput): Promise<Concept> {
    const title = input.title?.trim();
    if (!title) throw new Error("upsertConcept requires a non-empty title");
    const id = input.id?.trim() || slugify(title);
    if (!id) throw new Error(`could not derive an id from title: ${JSON.stringify(input.title)}`);
    const target = this.getConcept(id)?.filePath ?? path.join(this.dir, "concepts", `${id}.md`);
    return this.#withNoteLock(target, (w) => this.#upsertLocked(w, id, title, input));
  }

  /** upsertConcept's read → merge → write → history, under the note's write lock. */
  async #upsertLocked(w: NoteWriter, id: string, title: string, input: UpsertInput): Promise<Concept> {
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

    data.id = id;
    data.title = title;
    if (input.type !== undefined) data.type = input.type;
    else if (data.type === undefined) data.type = "concept";
    if (input.status !== undefined) data.status = input.status;
    else if (data.status === undefined) data.status = "active";
    if (input.product !== undefined) data.product = input.product;
    if (input.tags !== undefined) data.tags = input.tags;
    if (input.codeAreas !== undefined) data.code_areas = input.codeAreas;
    if (input.taskStatus !== undefined) data.task_status = input.taskStatus;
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
    if (input.lane === null) delete data.lane;
    else if (input.lane !== undefined) {
      const lane = normalizeLane(input.lane);
      if (lane) data.lane = lane;
      else delete data.lane;
    }
    if (input.relations !== undefined) data.relations = input.relations;

    const body = input.body.endsWith("\n") ? input.body : `${input.body}\n`;
    this.#keepCreated(data, filePath);
    await w.commit(id, filePath, serializeNote(data, body));

    const saved = this.getConcept(id);
    if (!saved) throw new Error(`failed to index upserted concept: ${id}`);
    return saved;
  }

  /**
   * Delete a concept: remove its markdown file and its index rows (concept,
   * FTS, edges, embedding). Idempotent — deleting an id that doesn't exist is a
   * no-op that returns `{ deleted: false }`.
   */
  async deleteConcept(id: string): Promise<{ deleted: boolean }> {
    const known = this.getConcept(id);
    if (!known) return { deleted: false };
    return this.#withNoteLock(known.filePath, (w) => this.#deleteLocked(w, id));
  }

  async #deleteLocked(w: NoteWriter, id: string): Promise<{ deleted: boolean }> {
    const existing = this.getConcept(id);
    if (!existing) return { deleted: false };
    // File gone → indexing drops the concept's rows (edges/FTS/embedding).
    await w.commit(id, existing.filePath, null);
    return { deleted: true };
  }

  async link(from: string, to: string, relation = "related_to"): Promise<void> {
    const known = this.getConcept(from);
    if (!known) throw new Error(`unknown concept: ${from}`);
    await this.#withNoteLock(known.filePath, (w) => this.#linkLocked(w, from, to, relation));
  }

  async #linkLocked(w: NoteWriter, from: string, to: string, relation: string): Promise<void> {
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

    this.#keepCreated(data, source.filePath);
    await w.commit(from, source.filePath, replaceFrontmatter(data, parsed.content));
  }

  // ---------------------------------------------------------- task history

  /** Path of the append-only task history log (vault content, not derived). */
  get taskEventsPath(): string {
    return path.join(this.dir, "history", "task-events.jsonl");
  }

  /**
   * A concept's history state: the burndown snapshot (null for non-tasks) with
   * the meta/edges it came from, and the feed snapshot (null unless a task or
   * decision/constraint).
   */
  #taskState(id: string): TaskState | null {
    const meta = this.#getMeta(id);
    if (!meta) return null;
    const edges = (
      this.#db
        .prepare("SELECT from_id, to_id, relation FROM edges WHERE from_id = ?")
        .all(id) as { from_id: string; to_id: string; relation: string }[]
    ).map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    return {
      meta: this.#datedMeta(meta),
      edges,
      snap: taskSnapshot(meta, edges),
      feed: this.#feedSnapshot(meta),
    };
  }

  /** The feed snapshot of a task or decision/constraint (SPEC.md "Task event feed"). */
  #feedSnapshot(meta: ConceptMeta): FeedSnapshot | null {
    if (meta.type !== "task" && !DECISION_TYPES.includes(meta.type)) return null;
    const row = this.#db.prepare("SELECT body FROM concepts WHERE id = ?").get(meta.id) as
      | { body: string }
      | undefined;
    const out = (
      this.#db.prepare("SELECT from_id, to_id, relation FROM edges WHERE from_id = ?").all(meta.id) as {
        from_id: string;
        to_id: string;
        relation: string;
      }[]
    ).map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    return this.#feedSnapshotOf(meta, row?.body ?? "", out);
  }

  /** A feed snapshot from a body and outgoing edges (stored or predicted); incoming edges come from the index. */
  #feedSnapshotOf(meta: ConceptMeta, body: string, outEdges: Edge[]): FeedSnapshot | null {
    if (meta.type !== "task" && !DECISION_TYPES.includes(meta.type)) return null;
    const incoming = (
      this.#db
        .prepare("SELECT from_id, to_id, relation FROM edges WHERE to_id = ? AND from_id != ?")
        .all(meta.id, meta.id) as { from_id: string; to_id: string; relation: string }[]
    ).map((r) => ({ from: r.from_id, to: r.to_id, relation: r.relation }));
    const touching = [...outEdges, ...incoming];
    const typeStmt = this.#db.prepare("SELECT type FROM concepts WHERE id = ?");
    return feedSnapshot(meta, body, touching, (other) => {
      const r = typeStmt.get(other) as { type: string } | undefined;
      return r?.type;
    });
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

  /**
   * The state a note WILL have once `text` is written, predicted with the
   * same parser and edge rules the index uses (#indexFile), so history can be
   * appended before the write (intent first).
   */
  #stateFromText(filePath: string, text: string): TaskState {
    const { meta: m, body, wikiLinks, relations } = parseNote(text, {
      fallbackId: path.basename(filePath).replace(/\.md$/i, ""),
    });
    const meta: ConceptMeta = { ...m, filePath };
    const seen = new Set<string>();
    const edges: Edge[] = [];
    const add = (to: string, relation: string): void => {
      const key = `${relation}\u0000${to}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({ from: meta.id, to, relation });
    };
    for (const [relation, targets] of Object.entries(relations)) for (const to of targets) add(to, relation);
    for (const to of wikiLinks) if (to !== meta.id) add(to, "references");
    return { meta, edges, snap: taskSnapshot(meta, edges), feed: this.#feedSnapshotOf(meta, body, edges) };
  }

  /**
   * The history lines for a write from `before` to `after`: any pre-log
   * history the fields can still rebuild (missingTaskHistory, see SPEC.md
   * "One diff, two stores"), then the lifecycle events, then the feed-only
   * ones. Strictly append-only: synthesized pre-log events carry
   * `backfilled`, which keeps their replay order wherever they land.
   */
  #historyFor(before: TaskState | null, after: TaskState | null, at: string): (TaskEvent | TaskFeedEvent)[] {
    const events = diffTaskEvents(before?.snap ?? null, after?.snap ?? null, at);
    const feed = diffFeedEvents(before?.feed ?? null, after?.feed ?? null, at);
    if (events.length === 0 && feed.length === 0) return [];
    const missing =
      before?.snap && events.length > 0
        ? missingTaskHistory(
            before.meta,
            before.edges,
            this.taskEvents().filter((e) => e.task === before.meta.id),
          )
        : [];
    return [...missing, ...events, ...feed];
  }

  /**
   * Append JSON lines to the history log. A line torn by an earlier failed
   * append is closed first (a newline is added when the file doesn't end in
   * one), so it can't swallow the first line of this append.
   */
  #appendHistory(lines: object[]): void {
    if (lines.length === 0) return;
    const file = this.taskEventsPath;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let lead = "";
    try {
      const fd = fs.openSync(file, "r");
      try {
        const { size } = fs.fstatSync(fd);
        if (size > 0) {
          const last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, size - 1);
          if (last[0] !== 0x0a) lead = "\n";
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    fs.appendFileSync(file, lead + lines.map((e) => `${JSON.stringify(e)}\n`).join(""));
  }

  /**
   * Commit one note write (or removal, `text` null). The commit point is the
   * rename (or unlink) of the note file:
   *
   * 1. an `intent` line (txn id, the note's path, the new content hash, the
   *    events) is appended first. The feed and burndown never read it, so the
   *    feed's head can't move past a change that hasn't landed;
   * 2. the file is written (atomically where safe, see writeNoteFile);
   * 3. the events are appended, each carrying the txn (committed: visible);
   * 4. the note is indexed.
   *
   * A failed write appends nothing but an `intent-abort` (no compensating
   * events, so no claim is renewed). A crash between 1 and 3 is settled at
   * the next writer open (#recoverIntents): the events are published if the
   * note now has the intended content, else the intent is aborted. A failure
   * after the rename never reverses history: unpublished events are retried
   * before the next write, and a note whose indexing failed is marked dirty
   * and reindexed then; the error is still thrown.
   */
  async #commitNote(id: string, filePath: string, text: string | null, pending: PendingEmbedding[]): Promise<void> {
    const before = this.#taskState(id);
    const after = text === null ? null : this.#stateFromText(filePath, text);
    const at = new Date().toISOString();
    const lines = this.#historyFor(before, after, at);
    const txn = lines.length > 0 ? `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}` : null;
    if (txn) {
      this.#appendHistory([
        {
          kind: "intent",
          txn,
          at,
          task: id,
          file: path.relative(this.dir, filePath),
          hash: text === null ? null : sha256(text),
          events: lines,
        },
      ]);
    }
    try {
      if (text === null) await fsp.rm(filePath, { force: true });
      else await writeNoteFile(filePath, text);
    } catch (err) {
      if (txn) {
        try {
          this.#appendHistory([{ kind: "intent-abort", txn, at: new Date().toISOString() }]);
        } catch {
          /* the next writer open aborts it (the note doesn't match the intent) */
        }
      }
      throw err;
    }
    // Committed. From here on nothing is reversed.
    if (txn) this.#publish(txn, lines);
    try {
      this.#indexNow(filePath, pending);
    } catch (err) {
      this.#dirty.add(filePath);
      throw err;
    }
  }

  /** Append a committed write's events (tagged with its txn); on failure keep them for the next write. */
  #publish(txn: string, lines: (TaskEvent | TaskFeedEvent)[]): void {
    try {
      this.#appendHistory(lines.map((e) => ({ ...e, txn })));
    } catch {
      this.#unpublished.push({ txn, lines });
    }
  }

  /** Before a write: retry unpublished events and reindex dirty notes. */
  #settle(pending: PendingEmbedding[]): void {
    for (const u of this.#unpublished.splice(0)) this.#publish(u.txn, u.lines);
    for (const fp of [...this.#dirty]) {
      try {
        this.#indexNow(fp, pending);
        this.#dirty.delete(fp);
      } catch {
        /* still failing: keep it dirty */
      }
    }
  }

  /**
   * Writer open: settle intents a crash left open. An intent whose note now
   * has the intended content (hash), or is gone for a removal, committed:
   * its events are published. Any other is aborted.
   */
  #recoverIntents(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.taskEventsPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    const intents = new Map<string, { file: string; hash: string | null; events: (TaskEvent | TaskFeedEvent)[] }>();
    const settled = new Set<string>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let e: { kind?: unknown; txn?: unknown; file?: unknown; hash?: unknown; events?: unknown };
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof e.txn !== "string") continue;
      if (e.kind === "intent" && typeof e.file === "string" && Array.isArray(e.events)) {
        intents.set(e.txn, {
          file: e.file,
          hash: typeof e.hash === "string" ? e.hash : null,
          events: e.events as (TaskEvent | TaskFeedEvent)[],
        });
      } else {
        settled.add(e.txn); // a published event or an abort
      }
    }
    for (const [txn, intent] of intents) {
      if (settled.has(txn)) continue;
      const abs = path.join(this.dir, intent.file);
      let now: string | null = null;
      try {
        now = sha256(fs.readFileSync(abs, "utf8"));
      } catch {
        now = null;
      }
      if (now === intent.hash) this.#publish(txn, intent.events);
      else this.#appendHistory([{ kind: "intent-abort", txn, at: new Date().toISOString() }]);
    }
  }

  /**
   * Keep a note's creation date across an atomic replace (a new inode): when
   * the frontmatter has no `createdAt`, stamp the file's birth time (its
   * mtime where birth time is unsupported) before rewriting it, so burndown
   * keeps dating the task from when it was really created.
   */
  #keepCreated(data: Record<string, unknown>, filePath: string): void {
    if (data.createdAt !== undefined) return;
    try {
      const st = fs.statSync(filePath);
      data.createdAt = new Date(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs).toISOString();
    } catch {
      /* a new note: nothing to keep */
    }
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
          delete (e as { txn?: unknown }).txn; // commit-protocol tag, not part of the event
          out.push(e as TaskEvent);
        }
      } catch {
        /* skip a torn or hand-mangled line */
      }
    }
    return out;
  }

  /**
   * The task event feed (SPEC.md "Task event feed"): events in append order
   * after the `since` cursor. The cursor is the byte offset after the last
   * line read plus a check of that line, so a log rewritten under it (a
   * checkout, a hand edit) answers `reset` instead of skipping or repeating
   * events. A torn last line (a write in progress) is left for the next call.
   * An unknown `epic` throws UnknownScopeError.
   */
  taskFeed(opts: TaskFeedOptions = {}): TaskFeedResult {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(this.taskEventsPath);
    } catch (err) {
      // Only a missing log is empty. Any other failure (permissions, I/O)
      // must not read as "nothing here": a valid cursor would then answer
      // reset and the runner would replay the whole history later.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      buf = Buffer.alloc(0);
    }
    // Only complete lines count: the head is the end of the last "\n".
    const end = buf.lastIndexOf(0x0a) + 1;
    const lineBefore = (pos: number): string => {
      const start = pos >= 2 ? buf.lastIndexOf(0x0a, pos - 2) + 1 : 0;
      return buf.subarray(start, pos - 1).toString("utf8");
    };
    const cursorAt = (pos: number): string =>
      encodeFeedCursor(pos > 0 ? { store: "log", pos, check: feedLineCheck(lineBefore(pos)) } : { store: "log", pos: 0 });
    const head = cursorAt(end);
    const match = taskFeedFilter(opts, this.listConcepts(), this.edges());
    if (opts.since === "now") return { events: [], cursor: head, hasMore: false };
    let from = 0;
    if (opts.since !== undefined) {
      const c = decodeFeedCursor(opts.since);
      const valid =
        c !== null &&
        c.store === "log" &&
        c.pos <= end &&
        (c.pos === 0 || (buf[c.pos - 1] === 0x0a && c.check === feedLineCheck(lineBefore(c.pos))));
      if (!valid) return { events: [], cursor: head, hasMore: false, reset: true };
      from = c!.pos;
    }
    const entries: FeedEntry[] = [];
    let pos = from;
    while (pos < end && entries.length < TASK_FEED_MAX_SCAN) {
      const nl = buf.indexOf(0x0a, pos);
      const line = buf.subarray(pos, nl).toString("utf8");
      pos = nl + 1;
      const event = parseFeedLine(line);
      // A malformed line still moves the cursor (it is never re-read): a
      // backfilled placeholder, which selectFeedPage skips.
      entries.push({ pos, event: event ?? { at: "", task: "", kind: "created", backfilled: true } });
    }
    const page = selectFeedPage(entries, feedLimit(opts.limit), match);
    const last = page.lastPos ?? from;
    return {
      events: page.events,
      cursor: cursorAt(last),
      hasMore: page.hasMore || (last < end && entries.length >= TASK_FEED_MAX_SCAN),
    };
  }

  /**
   * set_lane (SPEC.md "Orchestration protocol"): merge `patch` into the task's
   * lane, stamp lane.updatedAt, and with `state` swap its job-* tag. Title,
   * body and lifecycle are kept.
   */
  async setLane(id: string, patch: TaskLanePatch = {}, state?: LaneState | null): Promise<Concept> {
    return this.#writeLane(id, (current) => applyLanePatch(current, patch, new Date().toISOString()), state);
  }

  /** clear_lane: drop the task's lane and its job-* tags. */
  async clearLane(id: string): Promise<Concept> {
    return this.#writeLane(id, () => null, null);
  }

  /**
   * A lane write under the note's write lock: the merge reads the lane as it
   * is on disk now (never a value read before the lock), and only the
   * frontmatter is rewritten. The body bytes after the closing `---` are
   * written back exactly as they were.
   */
  async #writeLane(
    id: string,
    next: (current: TaskLane | undefined) => TaskLane | null,
    state: LaneState | null | undefined,
  ): Promise<Concept> {
    const known = this.getConcept(id);
    if (!known) throw new Error(`unknown task: ${id}`);
    return this.#withNoteLock(known.filePath, async (w) => {
      const task = this.getConcept(id);
      if (!task) throw new Error(`unknown task: ${id}`);
      if (task.type !== "task") throw new Error(`not a task: ${id} (type ${task.type})`);
      const raw = await fsp.readFile(task.filePath, "utf8");
      const { frontmatter: data, content } = readFrontmatter(raw);
      const lane = next(normalizeLane(data.lane));
      if (lane) data.lane = lane;
      else delete data.lane;
      if (state !== undefined) data.tags = laneStateTags(task.tags, state);
      this.#keepCreated(data, task.filePath);
      // Frontmatter only: the body bytes after the closing `---` are kept verbatim.
      await w.commit(id, task.filePath, replaceFrontmatter(data, content));
      const saved = this.getConcept(id);
      if (!saved) throw new Error(`failed to index lane write: ${id}`);
      return saved;
    });
  }

  /**
   * Run a note write on this vault's write queue (one at a time in this
   * process; other processes can't write at all: the writer lock), after
   * re-indexing the note from disk to pick up hand edits. Writes go through
   * `w`: atomic, indexed at once, and `commit` records history intent-first.
   * Embeddings (a network call) run after the queue slot is released.
   */
  async #withNoteLock<T>(filePath: string, fn: (w: NoteWriter) => Promise<T>): Promise<T> {
    this.#assertWritable();
    this.#inflight++;
    try {
      const pending: PendingEmbedding[] = [];
      const result = await this.#serial(async () => {
        this.#assertWritable();
        this.#settle(pending);
        this.#indexNow(filePath, pending);
        return fn({
          write: async (target, text) => {
            await writeNoteFile(target, text);
            this.#indexNow(target, pending);
          },
          remove: async (target) => {
            await fsp.rm(target, { force: true });
            this.#indexNow(target, pending);
          },
          commit: (id, target, text) => this.#commitNote(id, target, text, pending),
        });
      });
      await this.#embedPending(pending);
      return result;
    } finally {
      this.#inflight--;
      if (this.#inflight === 0 && this.#onIdle) this.#onIdle();
    }
  }

  /** Run `fn` after every earlier queued write of this vault. */
  async #serial<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.#writeQueue;
    let done!: () => void;
    this.#writeQueue = new Promise<void>((r) => {
      done = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      done();
    }
  }

  /**
   * take_task, locally (SPEC.md "Tasks"): the status check and the claim run
   * inside the note's write lock against the file as it is now, so two
   * processes can't both claim one task. With no id, the oldest open task
   * that is still open when its lock is held. Errors name the reason.
   */
  async takeTask(opts: { id?: string; takenBy?: string } = {}): Promise<Concept> {
    const takenBy = opts.takenBy?.trim() || "an agent";
    if (opts.id) {
      const known = this.getConcept(opts.id);
      if (!known) throw new Error(`no task with id "${opts.id}"`);
      const got = await this.#claim(known.filePath, opts.id, takenBy, true);
      return got as Concept;
    }
    const open = this.listConcepts({ type: "task" })
      .filter((m) => (m.taskStatus ?? "open") === "open")
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
    for (const m of open) {
      const got = await this.#claim(m.filePath, m.id, takenBy, false);
      if (got) return got;
    }
    throw new Error("no open tasks to take");
  }

  async #claim(filePath: string, id: string, takenBy: string, strict: boolean): Promise<Concept | null> {
    return this.#withNoteLock(filePath, async (w) => {
      const task = this.getConcept(id);
      if (!task) {
        if (strict) throw new Error(`no task with id "${id}"`);
        return null;
      }
      if (task.type !== "task") {
        if (strict) throw new Error(`concept "${id}" is not a task`);
        return null;
      }
      const status = task.taskStatus ?? "open";
      if (status !== "open") {
        if (strict) throw new Error(`task "${id}" is already ${status}` + (task.takenBy ? ` (by ${task.takenBy})` : ""));
        return null;
      }
      const raw = await fsp.readFile(task.filePath, "utf8");
      const { frontmatter: data, content } = readFrontmatter(raw);
      data.task_status = "taken";
      data.taken_by = takenBy;
      data.taken_at = new Date().toISOString();
      this.#keepCreated(data, task.filePath);
      await w.commit(id, task.filePath, replaceFrontmatter(data, content));
      return this.getConcept(id);
    });
  }

  /**
   * complete_task, locally: re-reads the task under its write lock and builds
   * the Outcome section from the body as it is now, so an edit that lands
   * while the call waits is kept.
   */
  async completeTask(id: string, outcome: string): Promise<Concept> {
    const known = this.getConcept(id);
    if (!known) throw new Error(`no task with id "${id}"`);
    return this.#withNoteLock(known.filePath, async (w) => {
      const task = this.getConcept(id);
      if (!task) throw new Error(`no task with id "${id}"`);
      if (task.type !== "task") throw new Error(`concept "${id}" is not a task`);
      const text = outcome?.trim();
      if (!text) throw new Error("complete_task requires a non-empty `outcome`");
      const raw = await fsp.readFile(task.filePath, "utf8");
      const { frontmatter: data } = readFrontmatter(raw);
      data.task_status = "done";
      data.done_at = new Date().toISOString();
      const base = task.body.endsWith("\n") ? task.body.replace(/\n+$/, "\n") : `${task.body}\n`;
      this.#keepCreated(data, task.filePath);
      await w.commit(id, task.filePath, serializeNote(data, `${base}\n## Outcome\n\n${text}\n`));
      const saved = this.getConcept(id);
      if (!saved) throw new Error(`failed to index completed task: ${id}`);
      return saved;
    });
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
          // A read-only view of the writer's index never writes it: the
          // writer (if one runs) indexes the change and this reader sees it.
          for (const fp of this.#indexReadOnly ? [] : paths) {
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
    return {
      concepts,
      edges: edgeCount,
      products,
      tags: [...tagSet].sort(),
      byType,
      onboarded: this.onboardedAt !== null,
      openTasks,
    };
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
    this.#assertWritable();
    if (iso === null) delete this.#config.onboardedAt;
    else this.#config.onboardedAt = iso;
    const configPath = path.join(this.dir, "brainz.config.json");
    this.#assertWritable();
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
    this.#assertWritable();
    if (iso === null) delete this.#config.lastSyncedAt;
    else this.#config.lastSyncedAt = iso;
    const configPath = path.join(this.dir, "brainz.config.json");
    this.#assertWritable();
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
    this.#assertWritable();
    const next = patchDreamSettings(this.dreamSettings(), patch);
    this.#config.dreaming = next;
    await this.#writeConfig();
    return next;
  }

  async #writeConfig(): Promise<void> {
    this.#assertWritable();
    const configPath = path.join(this.dir, "brainz.config.json");
    this.#assertWritable();
    await fsp.writeFile(configPath, `${JSON.stringify(this.#config, null, 2)}\n`);
  }

  #dreamsDir(): string {
    return path.join(this.dir, ".dreams");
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
    this.#assertWritable();
    const now = new Date().toISOString();
    const { snapshot, files } = await this.#dreamSnapshot();
    let id = dreamId(now);
    for (let n = 2; fs.existsSync(path.join(this.#dreamsDir(), `${id}.json`)); n++) {
      id = `${dreamId(now)}-${n}`;
    }
    let state = startSweep({ id, trigger: opts.trigger ?? "manual", now, since: this.lastDreamAt, snapshot });
    if (isEmptySweep(state)) {
      this.#config.lastDreamAt = now;
      await this.#writeConfig();
      return { status: "idle", id: null };
    }
    const settings = this.dreamSettings();
    const options = { ...dreamOptionsFromSettings(settings), ...(opts.options ?? {}) };
    const lightOnly = settings.mode === "light-only";
    const llm = lightOnly ? null : (opts.llm ?? null);
    const skipReason = lightOnly ? "light-only mode" : undefined;
    while (state.phase !== "deep") {
      state = await advanceSweep(state, snapshot, { llm, options, skipReason });
    }
    const plan = state.rem.status === "ok" ? planDeep(state, snapshot, { now, options }) : null;
    const proposing = settings.mode === "propose" && plan?.status === "apply";

    const ops = plan?.status === "apply" && !proposing ? await this.#applyDreamPlan(plan, files) : [];
    const entry = diaryEntry(state, plan, new Date().toISOString(), { mode: settings.mode });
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
    this.#config.lastDreamAt = now;
    await this.#writeConfig();
    return { status: "done", id, entry };
  }

  /** Write a plan's ops as markdown and return them with their preimages. */
  async #applyDreamPlan(
    plan: DreamPlan,
    files: Map<string, { filePath: string; raw: string }>,
  ): Promise<LocalDreamOp[]> {
    const ops: LocalDreamOp[] = [];
    for (const op of plan.ops) {
      const filePath =
        this.getConcept(op.id)?.filePath ?? files.get(op.id)?.filePath ?? path.join(this.dir, "concepts", `${op.id}.md`);
      // Under the note's lock, against the file as it is NOW: the dream's
      // changes (before → after) are merged onto the current note, so a lane,
      // claim or edit written since the snapshot is kept. The preimage for
      // revert is the note right before this write.
      ops.push(
        await this.#withNoteLock(filePath, async (w) => {
          let beforeRaw: string | null = null;
          try {
            beforeRaw = await fsp.readFile(filePath, "utf8");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          let afterRaw: string | null = null;
          if (op.after) {
            const current = beforeRaw === null ? null : dreamConceptOf(beforeRaw, op.id);
            // Keep the creation date across the atomic replace (out-of-band notes date from their inode).
            if (current && current.createdAt === undefined) {
              const st = fs.statSync(filePath);
              current.createdAt = new Date(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs).toISOString();
            }
            afterRaw = serializeDreamConcept(mergeDreamConcept(op.before, op.after, current), beforeRaw);
            await w.write(filePath, afterRaw);
          } else {
            await w.remove(filePath);
          }
          return { id: op.id, filePath, beforeRaw, afterRaw };
        }),
      );
    }
    return ops;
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
    this.#assertWritable();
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
      if (plan.status === "apply") ops = await this.#applyDreamPlan(plan, files);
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

  /** Write (or remove) whole notes verbatim, each under its write lock and atomically (dream revert). */
  async #writeDreamFiles(writes: { filePath: string; raw: string | null }[]): Promise<void> {
    for (const { filePath, raw } of writes) {
      await this.#withNoteLock(filePath, async (w) => {
        if (raw === null) await w.remove(filePath);
        else await w.write(filePath, raw);
      });
    }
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
    this.#assertWritable();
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

  /**
   * Close the vault. New writes are refused at once; writes already in flight
   * (a temp file syncing, an embedding) finish first, and only then are the
   * index closed and the writer lock released, so no write of this Vault can
   * land after another writer has taken over. Resolves when that is done.
   */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const finish = (): void => {
      this.#db.close();
      this.#writer?.release();
      this.#writer = null;
    };
    if (this.#inflight === 0) {
      finish();
      this.#closing = Promise.resolve();
    } else {
      this.#closing = new Promise<void>((resolve) => {
        this.#onIdle = () => {
          this.#onIdle = null;
          finish();
          resolve();
        };
      });
    }
    return this.#closing;
  }
}
