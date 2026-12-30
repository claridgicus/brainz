import Database from "better-sqlite3";
import { ACCESS_TABLE_SQL, DECISION_ACK_TABLE_SQL, DecisionRequestError } from "@brainz/engine";

const BUSY_TIMEOUT_MS = 5000;

/**
 * Open a SQLite file several processes (MCP stdio, CLI, web) share: WAL, and
 * a busy timeout that waits out a writer. Switching a new file to WAL can
 * fail with SQLITE_BUSY at once, without the busy timeout applying, when
 * another process is switching it too, so that step is retried here.
 */
export function openShared(path: string): Database.Database {
  const db = new Database(path);
  try {
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        db.pragma("journal_mode = WAL");
        return db;
      } catch (err) {
        const code = String((err as { code?: unknown }).code);
        if (!code.startsWith("SQLITE_BUSY") || Date.now() >= deadline) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1 + Math.random() * 10);
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Run `fn` while holding the lock file at `path`, one holder at a time across
 * processes and across vaults opened in this one. The lock is SQLite's own on
 * an otherwise empty database, so the system releases it when its holder dies
 * and no lock ever has to be judged stale. Waits without blocking the event
 * loop: the holder may be in this process.
 */
export async function withFileLock<R>(path: string, fn: () => Promise<R>, waitMs = 10_000): Promise<R> {
  const db = new Database(path, { timeout: 0 });
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        break;
      } catch (err) {
        if (!String((err as { code?: unknown }).code).startsWith("SQLITE_BUSY")) throw err;
        if (Date.now() >= deadline) throw new DecisionRequestError("conflict", "the vault is busy with another decision request; try again");
        await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
      }
    }
    return await fn();
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

export function openDb(path: string): Database.Database {
  const db = openShared(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS concepts (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL,
      type       TEXT NOT NULL,
      status     TEXT NOT NULL,
      product    TEXT,
      tags       TEXT NOT NULL DEFAULT '[]',
      code_areas TEXT NOT NULL DEFAULT '[]',
      task_status TEXT,
      taken_by   TEXT,
      taken_at   TEXT,
      done_at    TEXT,
      start_date TEXT,
      end_date   TEXT,
      estimate   REAL,
      state      TEXT,
      refs       TEXT,
      fields     TEXT,
      file_path  TEXT NOT NULL,
      created_at TEXT,
      updated_at TEXT,
      body       TEXT NOT NULL,
      hash       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_concepts_file_path ON concepts(file_path);

    CREATE TABLE IF NOT EXISTS edges (
      from_id  TEXT NOT NULL,
      to_id    TEXT NOT NULL,
      relation TEXT NOT NULL,
      PRIMARY KEY (from_id, to_id, relation)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS concepts_fts USING fts5(title, body, tags);

    CREATE TABLE IF NOT EXISTS embeddings (
      id     TEXT PRIMARY KEY,
      vector BLOB NOT NULL,
      hash   TEXT NOT NULL
    );
  `);
  // Additive migrations for .brainz dbs created before a column existed.
  // (.brainz is derived state — worst case it can be deleted and rebuilt.)
  for (const stmt of [
    `ALTER TABLE concepts ADD COLUMN code_areas TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE concepts ADD COLUMN task_status TEXT`,
    `ALTER TABLE concepts ADD COLUMN taken_by TEXT`,
    `ALTER TABLE concepts ADD COLUMN taken_at TEXT`,
    `ALTER TABLE concepts ADD COLUMN done_at TEXT`,
  ]) {
    try {
      db.exec(stmt);
    } catch {
      /* column already exists */
    }
  }
  // Burndown fields. When a column is newly added, clear the content hashes so
  // the next reindex re-parses every note and fills it in.
  let added = false;
  for (const stmt of [
    `ALTER TABLE concepts ADD COLUMN start_date TEXT`,
    `ALTER TABLE concepts ADD COLUMN end_date TEXT`,
    `ALTER TABLE concepts ADD COLUMN estimate REAL`,
    // Task workflows (SPEC.md "Task workflows"): stored state + refs JSON.
    `ALTER TABLE concepts ADD COLUMN state TEXT`,
    `ALTER TABLE concepts ADD COLUMN refs TEXT`,
    // Typed concept values (frontmatter `fields:`) as JSON; NULL when none.
    `ALTER TABLE concepts ADD COLUMN fields TEXT`,
  ]) {
    try {
      db.exec(stmt);
      added = true;
    } catch {
      /* column already exists */
    }
  }
  if (added) db.exec(`UPDATE concepts SET hash = ''`);
  // Git-backed vaults (SPEC.md "Vault format"): the committed part of a
  // task's lane, and the index's position in history. `git_commit` lists the
  // first-parent commits the index has applied, oldest first; `git_event`
  // holds the task history and feed events derived from each (cursor
  // `tf2.<sha>`). All of it is a cache of the commits: deleting .brainz/
  // rebuilds it by replaying history.
  try {
    db.exec(`ALTER TABLE concepts ADD COLUMN lane_json TEXT`);
    db.exec(`UPDATE concepts SET hash = ''`);
  } catch {
    /* column already exists */
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS git_commit (
      pos INTEGER PRIMARY KEY,
      sha TEXT NOT NULL UNIQUE,
      at  TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS git_event (
      pos        INTEGER NOT NULL,
      n          INTEGER NOT NULL,
      at         TEXT NOT NULL,
      task       TEXT NOT NULL,
      kind       TEXT NOT NULL,
      by         TEXT,
      scope      TEXT,
      points     REAL,
      backfilled INTEGER,
      hidden     INTEGER,
      data       TEXT,
      PRIMARY KEY (pos, n)
    );
    CREATE INDEX IF NOT EXISTS idx_git_event_task ON git_event(task);
  `);
  // Last accessed (SPEC.md "Last accessed"): side metadata, never in the notes.
  // Lives in the derived index, so deleting .brainz/ forgets it.
  db.exec(ACCESS_TABLE_SQL);
  // Decision acknowledgements (SPEC.md "Decision flow"): read receipts, side
  // metadata like access. Forgotten with .brainz/, which only re-flags decisions new.
  db.exec(DECISION_ACK_TABLE_SQL);
  return db;
}
