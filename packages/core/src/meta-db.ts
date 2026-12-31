/**
 * `.brainz/meta.db`: side metadata of a git-backed vault (SPEC.md "Vault
 * format"). Never committed and never derived from commits: last access,
 * decision acknowledgements, a lane's heartbeat and its host-private fields
 * (machine, worktree, terminal), and which commit the working tree was last
 * synced to. Losing it is acceptable: accesses and heartbeats are ephemeral,
 * and the worktree base falls back to the branch head.
 */

import type Database from "better-sqlite3";
import { ACCESS_TABLE_SQL, CLAIM_REQUEST_TABLE_SQL, DECISION_ACK_TABLE_SQL } from "@brainz/engine";
import { openShared } from "./db.js";

export function openMetaDb(file: string): Database.Database {
  const db = openShared(file);
  db.exec(ACCESS_TABLE_SQL);
  db.exec(DECISION_ACK_TABLE_SQL);
  db.exec(CLAIM_REQUEST_TABLE_SQL);
  db.exec(`
    CREATE TABLE IF NOT EXISTS lane_meta (
      id           TEXT PRIMARY KEY,
      machine      TEXT,
      worktree     TEXT,
      terminal     TEXT,
      heartbeat_at TEXT,
      claim        TEXT
    );
    CREATE TABLE IF NOT EXISTS store_state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    -- A working-tree file the sync left alone because it was edited by hand:
    -- the blob it was based on (NULL = it didn't exist), so the hand edit is
    -- later merged against that, not against a newer commit it never saw.
    -- Paths written to the working tree while git held .git/index.lock:
    -- their index entries are updated by the next sync. index_sha is the blob
    -- the entry was left at ('' = no entry, NULL = unknown), so content the
    -- user stages in between is told apart from an entry that merely lags.
    -- file_wins: a hand edit to the file was just committed, so where staged
    -- content overlaps it the file's version goes into the entry.
    CREATE TABLE IF NOT EXISTS worktree_unstaged (
      path      TEXT PRIMARY KEY,
      index_sha TEXT,
      file_wins INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS worktree_pin (
      path     TEXT PRIMARY KEY,
      base_sha TEXT
    );
  `);
  // lane_meta.claim (the claim the heartbeat was made for) came later.
  const hasClaim = () => (db.pragma("table_info(lane_meta)") as { name: string }[]).some((c) => c.name === "claim");
  if (!hasClaim()) {
    try {
      db.exec("ALTER TABLE lane_meta ADD COLUMN claim TEXT");
    } catch (err) {
      if (!hasClaim()) throw err; // else another process added it first
    }
  }
  const has = (column: string) =>
    (db.pragma("table_info(worktree_unstaged)") as { name: string }[]).some((c) => c.name === column);
  for (const [column, type] of [["index_sha", "TEXT"], ["file_wins", "INTEGER NOT NULL DEFAULT 0"]]) {
    if (has(column)) continue;
    try {
      db.exec(`ALTER TABLE worktree_unstaged ADD COLUMN ${column} ${type}`);
    } catch (err) {
      if (!has(column)) throw err; // else another process added it first
    }
  }
  return db;
}

/** The host-private lane fields and the heartbeat of one task. */
export interface LaneMeta {
  machine?: string;
  worktree?: string;
  terminal?: string;
  heartbeatAt?: string;
  /** The `takenAt` of the claim held at that heartbeat ("" = a claim with no time); absent = the task was not taken. */
  claim?: string;
}

export function readLaneMeta(db: Database.Database, id: string): LaneMeta | undefined {
  const row = db
    .prepare("SELECT machine, worktree, terminal, heartbeat_at, claim FROM lane_meta WHERE id = ?")
    .get(id) as { machine: string | null; worktree: string | null; terminal: string | null; heartbeat_at: string | null; claim: string | null } | undefined;
  if (!row) return undefined;
  return {
    ...(row.machine ? { machine: row.machine } : {}),
    ...(row.worktree ? { worktree: row.worktree } : {}),
    ...(row.terminal ? { terminal: row.terminal } : {}),
    ...(row.heartbeat_at ? { heartbeatAt: row.heartbeat_at } : {}),
    ...(row.claim !== null ? { claim: row.claim } : {}),
  };
}

export function writeLaneMeta(db: Database.Database, id: string, meta: LaneMeta | null): void {
  if (meta === null) {
    db.prepare("DELETE FROM lane_meta WHERE id = ?").run(id);
    return;
  }
  db.prepare(
    `INSERT INTO lane_meta (id, machine, worktree, terminal, heartbeat_at, claim) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET machine = excluded.machine, worktree = excluded.worktree,
       terminal = excluded.terminal, heartbeat_at = excluded.heartbeat_at, claim = excluded.claim`,
  ).run(id, meta.machine ?? null, meta.worktree ?? null, meta.terminal ?? null, meta.heartbeatAt ?? null, meta.claim ?? null);
}

export function stateGet(db: Database.Database, table: string, key: string): string | null {
  const row = db.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function stateSet(db: Database.Database, table: string, key: string, value: string | null): void {
  if (value === null) db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(key);
  else
    db.prepare(`INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      key,
      value,
    );
}
