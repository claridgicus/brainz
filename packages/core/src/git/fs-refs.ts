/**
 * The local `RefStore`: branches under `.git/refs/heads` (and `packed-refs`),
 * moved with git's own lockfile protocol, the same as
 * `git update-ref refs/heads/<b> <new> <old>`:
 *
 *   1. create `refs/heads/<b>.lock` exclusively (O_EXCL), which only one
 *      process can do;
 *   2. read the ref's current value and refuse unless it is `<old>`;
 *   3. write `<new>` into the lock file, fsync it and rename it over the ref.
 *
 * The rename is the atomic step every writer (MCP stdio, CLI, web, a human's
 * `git commit`) serializes on, so no daemon is needed.
 */

import { isSha, isValidRefName, type CasResult, type RefStore } from "@brainz/engine";
import * as fs from "node:fs";
import * as path from "node:path";

/** How long a writer waits for a held ref lock before giving up. */
const LOCK_WAIT_MS = 10_000;

const ZERO_SHA = "0".repeat(40);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Take an exclusive lock file (O_EXCL create), waiting with backoff while
 * another process holds it. Returns the open fd, or null on timeout.
 *
 * A held lock is never broken, however old: like git itself, which can hold
 * `index.lock` for as long as a commit's editor is open, a lock's age says
 * nothing about whether its holder is alive, and removing a live lock lets
 * two writers both believe they hold it. A lock left by a crash is removed
 * by hand ({@link lockTimeoutMessage} says which file).
 */
export function acquireLock(lockPath: string, waitMs = LOCK_WAIT_MS): number | null {
  const deadline = Date.now() + waitMs;
  let delay = 2;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      return fs.openSync(lockPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (Date.now() >= deadline) return null;
    sleepSync(delay + Math.floor(Math.random() * delay));
    delay = Math.min(delay * 2, 50);
  }
}

/** Why a write gave up on a held lock, and what to do if its holder is gone. */
export function lockTimeoutMessage(what: string, lockPath: string): string {
  let age = "";
  try {
    age = ` (held for ${Math.round((Date.now() - fs.statSync(lockPath).mtimeMs) / 1000)}s)`;
  } catch {
    /* released meanwhile */
  }
  return `git: ${what} is locked by another writer${age}: ${lockPath}. Retry; if no git or brainz process is running on this vault, a crash left it behind: delete that file.`;
}

/** Who moved a ref, for the reflog. */
export interface RefLogInfo {
  name: string;
  email: string;
  message: string;
}

export class FsRefStore implements RefStore {
  /** The git dir holding refs (the common dir for a linked worktree). */
  readonly gitDir: string;
  /** How long a CAS waits for a held ref lock. */
  readonly lockWaitMs: number;

  constructor(gitDir: string, lockWaitMs = LOCK_WAIT_MS) {
    this.gitDir = gitDir;
    this.lockWaitMs = lockWaitMs;
  }

  #refPath(name: string): string {
    return path.join(this.gitDir, "refs", "heads", ...name.split("/"));
  }

  #packed(): Map<string, string> {
    const out = new Map<string, string>();
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(this.gitDir, "packed-refs"), "utf8");
    } catch {
      return out;
    }
    for (const line of raw.split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const sp = line.indexOf(" ");
      if (sp === 40) out.set(line.slice(41), line.slice(0, 40));
    }
    return out;
  }

  /** The value of a full ref name (`refs/heads/main`), following one symref level. */
  readFull(full: string, depth = 0): string | null {
    let raw: string | undefined;
    try {
      raw = fs.readFileSync(path.join(this.gitDir, ...full.split("/")), "utf8").trim();
    } catch {
      raw = undefined;
    }
    if (raw !== undefined) {
      if (raw.startsWith("ref: ")) return depth < 5 ? this.readFull(raw.slice(5).trim(), depth + 1) : null;
      return isSha(raw) ? raw : null;
    }
    return this.#packed().get(full) ?? null;
  }

  readSync(name: string): string | null {
    return this.readFull(`refs/heads/${name}`);
  }

  async read(name: string): Promise<string | null> {
    return this.readSync(name);
  }

  casSync(name: string, expectedOld: string | null, next: string | null, log?: RefLogInfo): CasResult {
    if (!isValidRefName(name)) throw new Error(`git: invalid ref name ${JSON.stringify(name)}`);
    if (next !== null && !isSha(next)) throw new Error(`git: invalid ref target ${JSON.stringify(next)}`);
    const refPath = this.#refPath(name);
    const lockPath = `${refPath}.lock`;
    const fd = acquireLock(lockPath, this.lockWaitMs);
    if (fd === null) throw new Error(lockTimeoutMessage(name, lockPath));
    let renamed = false;
    try {
      const current = this.readSync(name);
      if (current !== expectedOld) return { ok: false, current };
      if (next === null) {
        fs.closeSync(fd);
        fs.rmSync(refPath, { force: true });
        this.#dropPacked(`refs/heads/${name}`);
        return { ok: true };
      }
      fs.writeSync(fd, `${next}\n`);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(lockPath, refPath);
      renamed = true;
      if (log) this.#appendLog(name, expectedOld, next, log);
      return { ok: true };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      if (!renamed) fs.rmSync(lockPath, { force: true });
    }
  }

  async cas(name: string, expectedOld: string | null, next: string | null): Promise<CasResult> {
    return this.casSync(name, expectedOld, next);
  }

  #dropPacked(full: string): void {
    const packedPath = path.join(this.gitDir, "packed-refs");
    if (!this.#packed().has(full)) return;
    const fd = acquireLock(`${packedPath}.lock`);
    if (fd === null) throw new Error(lockTimeoutMessage("packed-refs", `${packedPath}.lock`));
    try {
      const lines = fs.readFileSync(packedPath, "utf8").split("\n");
      const kept: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].slice(41) === full) {
          if (lines[i + 1]?.startsWith("^")) i++;
          continue;
        }
        kept.push(lines[i]);
      }
      fs.writeSync(fd, kept.join("\n"));
      fs.closeSync(fd);
      fs.renameSync(`${packedPath}.lock`, packedPath);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
      fs.rmSync(`${packedPath}.lock`, { force: true });
      throw err;
    }
  }

  #appendLog(name: string, old: string | null, next: string, log: RefLogInfo): void {
    try {
      const file = path.join(this.gitDir, "logs", "refs", "heads", ...name.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const msg = log.message.replace(/\s+/g, " ").trim();
      const secs = Math.floor(Date.now() / 1000);
      const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW = 0 } = fs.constants;
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return;
      fs.appendFileSync(file, `${old ?? ZERO_SHA} ${next} ${log.name} <${log.email}> ${secs} +0000\t${msg}\n`, {
        flag: (O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW) as unknown as string, // a number, as fs.open takes
      });
    } catch {
      /* the reflog is a convenience: a failed append never fails the write */
    }
  }

  async list(): Promise<string[]> {
    const names = new Set<string>();
    const root = path.join(this.gitDir, "refs", "heads");
    const walk = (dir: string, prefix: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const name = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), name);
        else if (!e.name.endsWith(".lock")) names.add(name);
      }
    };
    walk(root, "");
    for (const full of this.#packed().keys()) {
      if (full.startsWith("refs/heads/")) names.add(full.slice("refs/heads/".length));
    }
    return [...names].sort();
  }
}
