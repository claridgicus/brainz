/**
 * The cross-process note lock (src/note-lock.ts) with REAL separate
 * processes: several waiters racing to take over one stale lock must still
 * hold it one at a time, a live holder that heartbeats is never taken over,
 * and nobody removes a lock that isn't theirs.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { acquireLockFile } from "../src/note-lock.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const holder = path.join(here, "fixtures", "lock-holder.ts");
const tsx = createRequire(import.meta.url).resolve("tsx");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-lock-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", tsx, holder, ...args], { stdio: ["ignore", "ignore", "inherit"] });
    p.on("error", reject);
    p.on("exit", (code) => resolve(code ?? 1));
  });
}

/** The log's start/end lines must pair up without overlap: a, a, b, b, … */
function assertExclusive(lines: string[], n: number): void {
  expect(lines).toHaveLength(2 * n);
  for (let i = 0; i < lines.length; i += 2) {
    const [s, e] = [lines[i]!.split(" "), lines[i + 1]!.split(" ")];
    expect(s[0]).toBe("start");
    expect(e).toEqual(["end", s[1]]);
  }
}

describe("note lock across processes", () => {
  it("waiters racing to take over a stale lock hold it one at a time", async () => {
    const dir = await scratch();
    const lock = path.join(dir, "n.lock");
    const log = path.join(dir, "log");
    await writeFile(log, "");
    await writeFile(lock, "dead-writer\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const codes = await Promise.all(["a", "b", "c", "d"].map((l) => run([lock, log, "150", l, "1000"])));
    expect(codes).toEqual([0, 0, 0, 0]);
    assertExclusive((await readFile(log, "utf8")).trim().split("\n"), 4);
  }, 30_000);

  it("a live holder that heartbeats is never taken over, even past the stale age", async () => {
    const dir = await scratch();
    const lock = path.join(dir, "n.lock");
    const log = path.join(dir, "log");
    await writeFile(log, "");
    // The holder keeps it 4x longer than the stale age; its heartbeat keeps it fresh.
    const holding = run([lock, log, "1200", "holder", "300"]);
    await new Promise((r) => setTimeout(r, 300));
    const waiter = run([lock, log, "50", "waiter", "300"]);
    expect(await Promise.all([holding, waiter])).toEqual([0, 0]);
    expect((await readFile(log, "utf8")).trim().split("\n")).toEqual([
      "start holder",
      "end holder",
      "start waiter",
      "end waiter",
    ]);
  }, 30_000);

  it("release never removes a lock that was taken over; assertOwned reports the loss", async () => {
    const dir = await scratch();
    const lock = path.join(dir, "n.lock");
    const mine = await acquireLockFile(lock, { heartbeatMs: 60_000 });
    await writeFile(lock, "someone-else\n"); // as if taken over
    await expect(mine.assertOwned()).rejects.toThrow(/lost the write lock/);
    await mine.release();
    expect((await readFile(lock, "utf8")).trim()).toBe("someone-else");
  });
});
