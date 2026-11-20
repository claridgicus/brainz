/**
 * Per-note write lock. A note's read → merge → write → reindex → history
 * append must not interleave with another writer of the same note, or one of
 * them silently loses the other's change (a lane heartbeat dropping a body
 * edit, two lane patches keeping only one). Writers are this process's Vault
 * instances AND other processes on the same vault (the MCP server, the CLI,
 * the web server), so the lock has two layers:
 *
 * - in-process: a promise chain per note path, shared by every Vault here;
 * - cross-process: an exclusive lockfile under `<vault>/.brainz/locks/`
 *   (derived state, gitignored), created with `wx`. A lockfile older than
 *   {@link STALE_LOCK_MS} belongs to a writer that died and is taken over.
 *
 * The task history log itself stays append-only (SPEC.md "Ordering"); this
 * only orders whole note writes.
 */
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

/** A lockfile this old is a crashed writer's; it is removed and retaken. */
export const STALE_LOCK_MS = 30_000;
/** Give up waiting for another process after this long. */
export const LOCK_TIMEOUT_MS = 15_000;

const queues = new Map<string, Promise<void>>();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function lockPath(lockDir: string, notePath: string): string {
  const key = createHash("sha1").update(path.resolve(notePath)).digest("hex").slice(0, 20);
  return path.join(lockDir, `${key}.lock`);
}

async function acquireFile(file: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fh = await fsp.open(file, "wx");
      await fh.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
      await fh.close();
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    try {
      const st = await fsp.stat(file);
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        await fsp.rm(file, { force: true });
        continue;
      }
    } catch {
      continue; // released between our open and stat: try again at once
    }
    if (Date.now() > deadline) {
      throw new Error(`note is locked by another writer (${file}); try again`);
    }
    await sleep(10 + Math.floor(Math.random() * 30));
  }
}

/**
 * Run `fn` holding the write lock of `notePath` (absolute path of the note
 * file, which need not exist yet). Calls for the same note run one at a time
 * in arrival order, across Vault instances and processes.
 */
export async function withNoteLock<T>(lockDir: string, notePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(notePath);
  const prev = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => mine);
  queues.set(key, tail);
  await prev;
  const file = lockPath(lockDir, key);
  try {
    await acquireFile(file);
    try {
      return await fn();
    } finally {
      await fsp.rm(file, { force: true });
    }
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}
