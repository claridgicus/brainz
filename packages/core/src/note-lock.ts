/**
 * Per-note write lock. A note's read → merge → write → reindex → history
 * append must not interleave with another writer of the same note, or one of
 * them silently loses the other's change (a lane heartbeat dropping a body
 * edit, two lane patches keeping only one). Writers are this process's Vault
 * instances AND other processes on the same vault (the MCP server, the CLI,
 * the web server), so the lock has two layers:
 *
 * - in-process: a promise chain per note path, shared by every Vault here;
 * - cross-process: a lockfile under `<vault>/.brainz/locks/` (derived state,
 *   gitignored) holding the owner's random **token**.
 *
 * Ownership is the token, never the file's existence:
 * - acquire: the token is written to a private temp file, which is then
 *   hard-linked into place (`link` fails if the lock exists, so the lock
 *   appears atomically with its content);
 * - a held lock is heartbeated (its mtime touched every {@link HEARTBEAT_MS})
 *   so a live writer never looks stale;
 * - takeover of a stale lock (mtime older than {@link STALE_LOCK_MS}): re-read
 *   the lock and continue only if it still holds the stale token we judged,
 *   rename our own takeover file over it (atomic replace), wait
 *   {@link SETTLE_MS}, and re-read: we own it only if our token is still
 *   there. A waiter that lost the race just waits again;
 * - nobody ever unlinks a lock whose token isn't theirs (release re-reads),
 *   and the write itself calls `assertOwned()` at its commit point, so a
 *   writer that lost its lock aborts instead of writing.
 *
 * Long awaits (embedding, hashing) stay outside the locked section. The task
 * history log stays append-only (SPEC.md "Ordering"); this only orders whole
 * note writes.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

/** A lockfile not touched for this long is a crashed writer's and may be taken over. */
export const STALE_LOCK_MS = 30_000;
/** A held lock's mtime is refreshed this often. */
export const HEARTBEAT_MS = 5_000;
/** After a takeover rename, wait this long and re-check that the token survived. */
export const SETTLE_MS = 40;
/** Give up waiting for another writer after this long. */
export const LOCK_TIMEOUT_MS = 20_000;

const queues = new Map<string, Promise<void>>();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The lockfile of a note. Exported for tests. */
export function noteLockPath(lockDir: string, notePath: string): string {
  const key = createHash("sha1").update(path.resolve(notePath)).digest("hex").slice(0, 20);
  return path.join(lockDir, `${key}.lock`);
}

async function readToken(file: string): Promise<{ token: string; mtimeMs: number } | null> {
  try {
    const [token, st] = await Promise.all([fsp.readFile(file, "utf8"), fsp.stat(file)]);
    return { token: token.trim(), mtimeMs: st.mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** A held cross-process lock. */
export interface NoteLease {
  readonly token: string;
  /** Throws when the lock no longer holds our token (taken over): do not write. */
  assertOwned(): Promise<void>;
  /** Stop heartbeating and remove the lock, only if it is still ours. */
  release(): Promise<void>;
}

async function writePrivate(file: string, token: string, suffix: string): Promise<string> {
  const tmp = `${file}.${token}.${suffix}`;
  await fsp.writeFile(tmp, `${token}\n`);
  return tmp;
}

/** Lock timings; the defaults are the exported constants (tests shorten them). */
export interface LockTimings {
  staleMs?: number;
  heartbeatMs?: number;
  settleMs?: number;
  timeoutMs?: number;
}

/** Acquire the lockfile `file` (cross-process only). Exported for tests. */
export async function acquireLockFile(file: string, timings: LockTimings = {}): Promise<NoteLease> {
  const staleMs = timings.staleMs ?? STALE_LOCK_MS;
  const settleMs = timings.settleMs ?? SETTLE_MS;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + (timings.timeoutMs ?? LOCK_TIMEOUT_MS);
  for (;;) {
    const tmp = await writePrivate(file, token, "tmp");
    let got = false;
    try {
      await fsp.link(tmp, file);
      got = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        await fsp.rm(tmp, { force: true });
        throw err;
      }
    }
    await fsp.rm(tmp, { force: true });
    if (got) return lease(file, token, timings.heartbeatMs ?? HEARTBEAT_MS);

    const seen = await readToken(file);
    if (seen && Date.now() - seen.mtimeMs > staleMs) {
      // Take over only the lock we judged stale: re-read right before the
      // atomic replace, then verify our token survived any rival takeover.
      const take = await writePrivate(file, token, "take");
      const again = await readToken(file);
      if (again && again.token === seen.token && Date.now() - again.mtimeMs > staleMs) {
        await fsp.rename(take, file);
        await sleep(settleMs);
        if ((await readToken(file))?.token === token) return lease(file, token, timings.heartbeatMs ?? HEARTBEAT_MS);
      } else {
        await fsp.rm(take, { force: true });
      }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`note is locked by another writer (${file}); try again`);
    await sleep(10 + Math.floor(Math.random() * 30));
  }
}

function lease(file: string, token: string, heartbeatMs: number): NoteLease {
  const owned = async (): Promise<boolean> => (await readToken(file))?.token === token;
  const beat = setInterval(() => {
    void owned()
      .then((mine) => {
        if (!mine) return;
        const now = new Date();
        return fsp.utimes(file, now, now);
      })
      .catch(() => {});
  }, heartbeatMs);
  beat.unref?.();
  return {
    token,
    async assertOwned() {
      if (!(await owned())) throw new Error(`lost the write lock on ${file} to another writer; try again`);
    },
    async release() {
      clearInterval(beat);
      if (await owned()) await fsp.rm(file, { force: true });
    },
  };
}

/**
 * Run `fn` holding the write lock of `notePath` (absolute path of the note
 * file, which need not exist yet). Calls for the same note run one at a time
 * in arrival order, across Vault instances and processes. `fn` gets
 * `assertOwned` to call right before it commits a write.
 */
export async function withNoteLock<T>(
  lockDir: string,
  notePath: string,
  fn: (assertOwned: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const key = path.resolve(notePath);
  const prev = queues.get(key) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => {
    done = r;
  });
  const tail = prev.then(() => mine);
  queues.set(key, tail);
  await prev;
  try {
    const held = await acquireLockFile(noteLockPath(lockDir, key));
    try {
      return await fn(() => held.assertOwned());
    } finally {
      await held.release();
    }
  } finally {
    done();
    if (queues.get(key) === tail) queues.delete(key);
  }
}
