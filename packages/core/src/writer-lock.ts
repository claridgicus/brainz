/**
 * Local vaults are single-writer (decision-local-vaults-single-writer).
 * `Vault.open` in write mode takes ONE vault-wide lock and a second writer
 * (another MCP server, a writing CLI command, a second write-mode Vault in
 * this process) is refused with {@link VaultLockedError} naming the holder.
 * Read-only opens take no lock.
 *
 * The lock is an OS lock that dies with its process: `.brainz/writer.lock` is
 * a SQLite database opened with `locking_mode=EXCLUSIVE` and held inside an
 * exclusive transaction for the writer's lifetime. SQLite's file lock is
 * released by the OS when the process exits or crashes, so there is no stale
 * lock to detect or reclaim. Who holds it is written to a sidecar,
 * `.brainz/writer.json`, read only to word the error message.
 *
 * Never open `writer.lock` with plain fs calls in the writer process: closing
 * any descriptor of a file drops the process's POSIX locks on it.
 */
import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface WriterLockInfo {
  pid: number;
  host: string;
  token: string;
  since: string;
}

/** Thrown when another process (or another Vault here) already writes this vault. */
export class VaultLockedError extends Error {
  constructor(
    readonly lockPath: string,
    readonly holder: WriterLockInfo | null,
  ) {
    const who = holder ? `pid ${holder.pid} on ${holder.host} (since ${holder.since})` : "another process";
    super(
      `vault is already open for writing by ${who}: local vaults have one writer at a time. ` +
        `Stop that process (an MCP server or another brainz command), or open this vault read-only.`,
    );
    this.name = "VaultLockedError";
  }
}

export function writerLockPath(vaultDir: string): string {
  return path.join(vaultDir, ".brainz", "writer.lock");
}

export function writerInfoPath(vaultDir: string): string {
  return path.join(vaultDir, ".brainz", "writer.json");
}

function readHolder(vaultDir: string): WriterLockInfo | null {
  try {
    const v = JSON.parse(fs.readFileSync(writerInfoPath(vaultDir), "utf8")) as Partial<WriterLockInfo>;
    if (typeof v.pid === "number" && typeof v.host === "string") {
      return { pid: v.pid, host: v.host, token: String(v.token ?? ""), since: String(v.since ?? "") };
    }
  } catch {
    /* no sidecar (or a torn one): the message says "another process" */
  }
  return null;
}

/** A held writer lock; `release()` drops it (the OS also drops it at exit). */
export interface WriterLock {
  readonly info: WriterLockInfo;
  release(): void;
}

function isBusy(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? "";
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || /database is locked/i.test(String(err));
}

/** Take the vault's writer lock or throw {@link VaultLockedError}. */
export function acquireWriterLock(vaultDir: string): WriterLock {
  const file = writerLockPath(vaultDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let opened: Database.Database | undefined;
  try {
    opened = new Database(file, { timeout: 0 });
    opened.pragma("locking_mode = EXCLUSIVE");
    opened.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    try {
      opened?.close();
    } catch {
      /* already closed */
    }
    if (isBusy(err)) throw new VaultLockedError(file, readHolder(vaultDir));
    throw err;
  }
  const db = opened;
  const info: WriterLockInfo = {
    pid: process.pid,
    host: os.hostname(),
    token: randomBytes(8).toString("hex"),
    since: new Date().toISOString(),
  };
  // The sidecar only words the error a refused writer sees; the lock is the db.
  fs.writeFileSync(writerInfoPath(vaultDir), `${JSON.stringify(info)}\n`);
  let released = false;
  return {
    info,
    release() {
      if (released) return;
      released = true;
      try {
        if (readHolder(vaultDir)?.token === info.token) fs.rmSync(writerInfoPath(vaultDir), { force: true });
      } catch {
        /* best effort */
      }
      try {
        db.exec("ROLLBACK");
      } catch {
        /* nothing open */
      }
      db.close();
    },
  };
}
