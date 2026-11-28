/**
 * Local vaults are single-writer (decision-local-vaults-single-writer).
 * `Vault.open` in write mode takes ONE vault-wide lock: `<vault>/.brainz/
 * writer.lock`, created with O_EXCL and holding `{pid, host, token, since}`.
 * A second writer (another MCP server, a CLI write, a second write-mode
 * Vault in this process) is refused with an error naming the holder.
 * Read-only opens take no lock.
 *
 * A lock is reclaimed only when it is provably dead: it names THIS host and
 * its pid is no longer running. A lock from another host (a vault on a shared
 * drive) is never reclaimed automatically. The reclaim moves the dead lock
 * aside with an atomic rename and checks that what it moved is the lock it
 * judged dead (else it puts it back), so a live lock is never removed.
 */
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
    const who = holder ? `pid ${holder.pid} on ${holder.host} (since ${holder.since})` : "an unknown process";
    super(
      `vault is already open for writing by ${who}: local vaults have one writer at a time. ` +
        `Stop that process (an MCP server or another brainz command), or open this vault read-only. ` +
        `If that process is gone, delete ${lockPath}.`,
    );
    this.name = "VaultLockedError";
  }
}

export function writerLockPath(vaultDir: string): string {
  return path.join(vaultDir, ".brainz", "writer.lock");
}

function readLock(file: string): WriterLockInfo | null | "missing" {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
  try {
    const v = JSON.parse(raw) as Partial<WriterLockInfo>;
    if (typeof v.pid === "number" && typeof v.host === "string" && typeof v.token === "string") {
      return { pid: v.pid, host: v.host, token: v.token, since: String(v.since ?? "") };
    }
  } catch {
    /* a torn or foreign file: unknown holder */
  }
  return null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

/** A held writer lock; `release()` removes it only while it is still ours. */
export interface WriterLock {
  readonly info: WriterLockInfo;
  release(): void;
}

/** Take the vault's writer lock or throw {@link VaultLockedError}. */
export function acquireWriterLock(vaultDir: string): WriterLock {
  const file = writerLockPath(vaultDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info: WriterLockInfo = {
    pid: process.pid,
    host: os.hostname(),
    token: randomBytes(8).toString("hex"),
    since: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(file, `${JSON.stringify(info)}\n`, { flag: "wx" });
      return lockHandle(file, info);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = readLock(file);
    if (held === "missing") continue; // released meanwhile
    const dead = held !== null && held.host === info.host && held.pid !== process.pid && !pidAlive(held.pid);
    if (!dead) throw new VaultLockedError(file, held);
    // Move the dead lock aside atomically, then make sure it was that one.
    const aside = `${file}.dead-${info.token}`;
    try {
      fs.renameSync(file, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const moved = readLock(aside);
    if (moved !== "missing" && moved !== null && moved.token === held.token) {
      fs.rmSync(aside, { force: true });
      continue; // now try the exclusive create again
    }
    // We moved a lock someone else just took: put it back and give up.
    try {
      fs.linkSync(aside, file);
    } catch {
      /* a third writer got there: theirs stands */
    }
    fs.rmSync(aside, { force: true });
    throw new VaultLockedError(file, moved === "missing" ? null : moved);
  }
  throw new VaultLockedError(file, (() => {
    const h = readLock(file);
    return h === "missing" ? null : h;
  })());
}

function lockHandle(file: string, info: WriterLockInfo): WriterLock {
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.removeListener("exit", release);
    const held = readLock(file);
    if (held !== "missing" && held !== null && held.token === info.token) fs.rmSync(file, { force: true });
  };
  process.once("exit", release);
  return { info, release };
}
