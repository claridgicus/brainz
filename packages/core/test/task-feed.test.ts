/**
 * The task event feed over the local store (SPEC.md "Task event feed"):
 * events in append order with a byte-offset cursor, reset on a rewritten or
 * foreign cursor, filters, a torn last line, and set_lane / clear_lane.
 */
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskFeedResultSchema } from "@brainz/contracts";
import { readFrontmatter } from "@brainz/engine";
import { UnknownScopeError, Vault } from "../src/index.js";
import { VaultLockedError } from "../src/writer-lock.js";

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeVault(existingDir?: string): Promise<Vault> {
  let dir = existingDir;
  if (!dir) {
    dir = await mkdtemp(path.join(tmpdir(), "brainz-feed-"));
    const d = dir;
    cleanups.push(() => rm(d, { recursive: true, force: true }));
    await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    await mkdir(path.join(dir, "concepts"), { recursive: true });
  }
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return vault;
}

/** The body bytes after the frontmatter's closing `---` line. */
const bodyBytes = (raw: string): string => raw.slice(raw.indexOf("\n---\n") + 5);

const kinds = (r: { events: { task: string; kind: string; change?: string }[] }) =>
  r.events.map((e) => `${e.task}:${e.kind}${e.change ? `:${e.change}` : ""}`);

describe("Vault.taskFeed", () => {
  it("returns events in append order and resumes from the cursor", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "a", type: "task", taskStatus: "open", tags: ["ready"] });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "taken", takenBy: "w" });

    const first = vault.taskFeed({ limit: 2 });
    expect(taskFeedResultSchema.safeParse(first).success).toBe(true);
    expect(kinds(first)).toEqual(["t1:created", "t1:scope_added"]);
    expect(first.hasMore).toBe(true);
    const rest = vault.taskFeed({ since: first.cursor });
    expect(kinds(rest)).toEqual(["t1:edited", "t1:taken"]);
    expect(rest.events[0]).toMatchObject({ fields: ["body"] });
    expect(rest.hasMore).toBe(false);
    // Nothing new: same cursor, no events.
    const idle = vault.taskFeed({ since: rest.cursor });
    expect(idle).toEqual({ events: [], cursor: rest.cursor, hasMore: false });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "done" });
    expect(kinds(vault.taskFeed({ since: rest.cursor }))).toEqual(["t1:done"]);
    // "now" is the head.
    const now = vault.taskFeed({ since: "now" });
    expect(now.events).toEqual([]);
    expect(vault.taskFeed({ since: now.cursor }).events).toEqual([]);
    // Burndown's view of the same log is lifecycle-only.
    expect(vault.taskEvents().map((e) => e.kind)).toEqual(["created", "scope_added", "taken", "done"]);
  });

  it("answers reset for a foreign, malformed or rewritten cursor", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    for (const since of ["garbage", "tf1.do.1", "tf1.log.zzzz.abc"]) {
      expect(vault.taskFeed({ since })).toEqual({ events: [], cursor: head, hasMore: false, reset: true });
    }
    // Rewrite the log (a checkout of another version): the old cursor no longer lines up.
    const log = vault.taskEventsPath;
    const raw = await readFile(log, "utf8");
    // Change the line right before the cursor (the last one).
    await writeFile(log, raw.replace(/"t1"(?![\s\S]*"t1")/, '"tX"'));
    expect(vault.taskFeed({ since: head }).reset).toBe(true);
  });

  it("leaves a torn last line for the next call and skips malformed lines", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const c = vault.taskFeed().cursor;
    await appendFile(vault.taskEventsPath, "not json\n");
    await appendFile(vault.taskEventsPath, '{"at":"2026-11-20T00:00:00.000Z","task":"t1","kind":"rel');
    const page = vault.taskFeed({ since: c });
    expect(page.events).toEqual([]);
    await appendFile(vault.taskEventsPath, 'eased"}\n');
    expect(kinds(vault.taskFeed({ since: page.cursor }))).toEqual(["t1:released"]);
  });

  it("filters by tags and epic; an unknown epic throws", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { part_of: ["e1"] } });
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", type: "task", tags: ["ready"] });
    expect(new Set(vault.taskFeed({ epic: "e1" }).events.map((e) => e.task))).toEqual(new Set(["t1"]));
    expect(new Set(vault.taskFeed({ tags: ["ready"] }).events.map((e) => e.task))).toEqual(new Set(["t2"]));
    expect(() => vault.taskFeed({ epic: "ghost" })).toThrow(UnknownScopeError);
  });

  it("records decision edits for the tasks they are linked to", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const c = vault.taskFeed({ since: "now" }).cursor;
    await vault.upsertConcept({ id: "d1", title: "D1", body: "Applies to [[t1]].", type: "decision" });
    await vault.upsertConcept({ id: "d1", title: "D1", body: "Applies to [[t1]]. Revised." });
    await vault.link("t1", "d1", "governed_by");
    await vault.deleteConcept("d1");
    expect(kinds(vault.taskFeed({ since: c }))).toEqual([
      "t1:decision:created",
      "t1:decision:edited",
      "t1:edited",
      "t1:decision:deleted",
    ]);
  });
});

describe("Vault.setLane / clearLane", () => {
  it("writes the lane to frontmatter, swaps job-* tags, keeps the body and emits lane events", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Keep me.", type: "task", tags: ["ready"] });
    const c = vault.taskFeed({ since: "now" }).cursor;
    const set = await vault.setLane("t1", { branch: "feat", runner: "herdr" }, "running");
    expect(set.lane).toMatchObject({ branch: "feat", runner: "herdr" });
    expect(set.lane?.updatedAt).toBeTruthy();
    expect(set.tags).toEqual(["ready", "job-running"]);
    expect(set.body.trim()).toBe("Keep me.");
    const md = await readFile(set.filePath, "utf8");
    expect(md).toContain("lane:");
    expect(md).toContain("branch: feat");

    const next = await vault.setLane("t1", { gate: { status: "pass", sha: "abc" } }, "review");
    expect(next.lane).toMatchObject({ branch: "feat", gate: { status: "pass", sha: "abc" } });
    expect(next.tags).toEqual(["ready", "job-review"]);
    // A plain upsert keeps the lane.
    const edited = await vault.upsertConcept({ id: "t1", title: "T1", body: "Edited." });
    expect(edited.lane?.branch).toBe("feat");

    const cleared = await vault.clearLane("t1");
    expect(cleared.lane).toBeUndefined();
    expect(cleared.tags).toEqual(["ready"]);

    const feed = vault.taskFeed({ since: c });
    expect(kinds(feed)).toEqual([
      "t1:scope_added",
      "t1:lane",
      "t1:scope_added",
      "t1:scope_removed",
      "t1:lane",
      "t1:edited",
      "t1:scope_removed",
      "t1:lane",
    ]);
    expect(feed.events.at(-1)).toMatchObject({ kind: "lane", lane: null });
    await expect(vault.setLane("ghost", {})).rejects.toThrow(/unknown task/);
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature" });
    await expect(vault.setLane("f1", {})).rejects.toThrow(/not a task/);
  });
});

describe("lane writes keep the note intact under concurrent writers", () => {
  it("a body that opens with a `---` rule survives set_lane and clear_lane byte for byte", async () => {
    const vault = await makeVault();
    const body = "---\n\nDo work\n\n---\n\nMore.\n";
    const t = await vault.upsertConcept({ id: "t1", title: "T1", body, type: "task" });
    expect(t.body).toBe(body);
    const before = bodyBytes(await readFile(t.filePath, "utf8"));
    const set = await vault.setLane("t1", { branch: "b" }, "running");
    expect(set.body).toBe(body);
    expect(bodyBytes(await readFile(t.filePath, "utf8"))).toBe(before);
    const cleared = await vault.clearLane("t1");
    expect(cleared.body).toBe(body);
    expect(bodyBytes(await readFile(t.filePath, "utf8"))).toBe(before);
  });

  it("overlapping lane patches all land (the vault's write queue)", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    await Promise.all([
      vault.setLane("t1", { head: "h1" }),
      vault.setLane("t1", { gate: { status: "pass" } }),
      vault.setLane("t1", { branch: "b1" }),
      vault.setLane("t1", { review: { verdict: "approve" } }),
    ]);
    expect(vault.getConcept("t1")?.lane).toMatchObject({
      head: "h1",
      branch: "b1",
      review: { verdict: "approve" },
      gate: { status: "pass" },
    });
    expect(vault.taskFeed().events.filter((e) => e.kind === "lane")).toHaveLength(4);
  });

  it("clear_lane racing a body edit keeps both: the new body and no lane", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "old", type: "task", tags: ["ready"] });
    await vault.setLane("t1", { branch: "b" }, "review");
    await Promise.all([
      vault.clearLane("t1"),
      vault.upsertConcept({ id: "t1", title: "T1", body: "new body" }),
    ]);
    const t = vault.getConcept("t1")!;
    expect(t.body.trim()).toBe("new body");
    expect(t.lane).toBeUndefined();
    expect(t.tags).toEqual(["ready"]);
    // And the other order.
    await vault.setLane("t1", { branch: "c" }, "running");
    await Promise.all([
      vault.upsertConcept({ id: "t1", title: "T1", body: "newer body" }),
      vault.clearLane("t1"),
    ]);
    const u = vault.getConcept("t1")!;
    expect(u.body.trim()).toBe("newer body");
    expect(u.lane).toBeUndefined();
    expect(u.tags).toEqual(["ready"]);
  });

  it("a log read error other than a missing file is surfaced, never read as an empty log", async () => {
    const vault = await makeVault();
    await mkdir(vault.taskEventsPath, { recursive: true }); // EISDIR on read
    expect(() => vault.taskFeed({ since: "tf1.log.a.b" })).toThrow();
  });
});

describe("locked task lifecycle and verbatim lane writes", () => {
  it("lane writes keep hand-written body bytes exactly (no newline added, empty stays empty)", async () => {
    const vault = await makeVault();
    const cases: Record<string, string> = {
      "no-newline.md": "---\nid: no-newline\ntitle: A\ntype: task\n---\nlast line",
      "empty.md": "---\nid: empty\ntitle: B\ntype: task\n---\n",
      "rules.md": "---\nid: rules\ntitle: C\ntype: task\n---\n\n---\n\nkeep   spacing  \n\n\n",
    };
    for (const [name, raw] of Object.entries(cases)) await writeFile(path.join(vault.dir, "concepts", name), raw);
    await vault.reindex();
    for (const [name, raw] of Object.entries(cases)) {
      const id = name.replace(/\.md$/, "");
      const body = raw.slice(raw.indexOf("\n---\n") + 5);
      await vault.setLane(id, { branch: "b" }, "running");
      const after = await readFile(path.join(vault.dir, "concepts", name), "utf8");
      expect(readFrontmatter(after).content).toBe(body);
      expect(after.endsWith(body)).toBe(true);
      await vault.clearLane(id);
      expect((await readFile(path.join(vault.dir, "concepts", name), "utf8")).endsWith(body)).toBe(true);
    }
  });

  it("two callers claiming one task: exactly one wins (the status check runs on the write queue)", async () => {
    const vault = await makeVault();
    const other = vault;
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const results = await Promise.allSettled([
      vault.takeTask({ id: "t1", takenBy: "a" }),
      other.takeTask({ id: "t1", takenBy: "b" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: expect.objectContaining({ message: expect.stringMatching(/already taken/) }) });
    expect(vault.taskEvents().filter((e) => e.kind === "taken")).toHaveLength(1);
    // With no id, each caller gets a different open task.
    await vault.upsertConcept({ id: "t2", title: "T2", body: "x", type: "task" });
    await vault.upsertConcept({ id: "t3", title: "T3", body: "x", type: "task" });
    const [x, y] = await Promise.all([vault.takeTask({ takenBy: "a" }), other.takeTask({ takenBy: "b" })]);
    expect(new Set([x.id, y.id])).toEqual(new Set(["t2", "t3"]));
    await expect(vault.takeTask({})).rejects.toThrow(/no open tasks/);
  });

  it("complete_task builds its Outcome from the body as it is when the lock is held", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Original.", type: "task", taskStatus: "taken", takenBy: "w" });
    const [, done] = await Promise.all([
      vault.upsertConcept({ id: "t1", title: "T1", body: "Edited while waiting." }),
      vault.completeTask("t1", "landed abc"),
    ]);
    expect(done.taskStatus).toBe("done");
    expect(done.body).toBe("Edited while waiting.\n\n## Outcome\n\nlanded abc\n");
    await expect(vault.completeTask("t1", "  ")).rejects.toThrow(/non-empty/);
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature" });
    await expect(vault.completeTask("f1", "x")).rejects.toThrow(/not a task/);
  });

  it("a malformed decision line (unknown change) is skipped, and the page still parses", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const c = vault.taskFeed().cursor;
    await appendFile(
      vault.taskEventsPath,
      '{"at":"2026-11-21T00:00:00.000Z","task":"t1","kind":"decision","concept":"d1","change":"typo"}\n' +
        '{"at":"2026-11-21T00:00:00.000Z","task":"t1","kind":"decision","change":"edited"}\n' +
        '{"at":"2026-11-21T00:00:01.000Z","task":"t1","kind":"decision","concept":"d1","change":"linked"}\n',
    );
    const page = vault.taskFeed({ since: c });
    expect(taskFeedResultSchema.safeParse(page).success).toBe(true);
    expect(page.events).toEqual([{ at: "2026-11-21T00:00:01.000Z", task: "t1", kind: "decision", concept: "d1", change: "linked" }]);
  });
});

describe("single-writer local vaults", () => {
  it("a second write-mode open is refused, naming the holder; read-only opens work and refuse writes", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const err = await Vault.open(vault.dir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultLockedError);
    expect((err as Error).message).toContain(`pid ${process.pid} on ${os.hostname()}`);
    const reader = await Vault.open(vault.dir, { readOnly: true });
    cleanups.push(async () => reader.close());
    expect(reader.readOnly).toBe(true);
    expect(reader.getConcept("t1")?.title).toBe("T1");
    expect(reader.taskFeed().events.length).toBeGreaterThan(0);
    await expect(reader.upsertConcept({ id: "t2", title: "T2", body: "" })).rejects.toThrow(/read-only/);
    await expect(reader.setLane("t1", { branch: "b" })).rejects.toThrow(/read-only/);
    await expect(reader.takeTask({ id: "t1" })).rejects.toThrow(/read-only/);
    // Closing the writer frees the vault.
    vault.close();
    const next = await Vault.open(vault.dir);
    cleanups.push(async () => next.close());
    expect(next.readOnly).toBe(false);
  });

  it("another process holding the vault refuses this one", async () => {
    const vault = await makeVault();
    const dir = vault.dir;
    vault.close();
    const tsx = createRequire(import.meta.url).resolve("tsx");
    const src = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--import", tsx, "-e", `const { Vault } = await import(${JSON.stringify(src)}); await Vault.open(${JSON.stringify(dir)}); console.log("open"); setTimeout(() => {}, 30000);`],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(async () => {
      child.kill();
    });
    await new Promise<void>((resolve) => child.stdout!.on("data", () => resolve()));
    await expect(Vault.open(dir)).rejects.toThrow(new RegExp(`pid ${child.pid} on `));
    child.kill();
    await new Promise((r) => child.on("exit", r));
    // The holder was killed without closing: the OS dropped its lock (no stale-lock logic).
    const v = await Vault.open(dir);
    v.close();
  }, 30_000);
});

describe("intent-first history and safe replacement", () => {
  it("an atomic replace keeps the note's mode and its creation date", async () => {
    const vault = await makeVault();
    const raw = "---\nid: legacy\ntitle: Legacy\ntype: task\n---\nOld task.\n";
    const file = path.join(vault.dir, "concepts", "legacy.md");
    await writeFile(file, raw);
    await chmod(file, 0o600);
    const born = await stat(file);
    const bornIso = new Date(born.birthtimeMs > 0 ? born.birthtimeMs : born.mtimeMs).toISOString();
    await vault.reindex();
    await new Promise((r) => setTimeout(r, 20));
    const after = await vault.setLane("legacy", { branch: "b" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(after.createdAt).toBe(bornIso);
  });
});

describe("read-only opens never write", () => {
  it("a reader leaves the writer's index untouched and sees the writer's later writes", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const index = path.join(vault.dir, ".brainz", "index.db");
    const before = (await stat(index)).mtimeMs;
    // A note the writer hasn't indexed yet: a reader must not index (or clean up) anything.
    await writeFile(path.join(vault.dir, "concepts", "hand.md"), "---\nid: hand\ntitle: Hand\n---\nby hand\n");
    const reader = await Vault.open(vault.dir, { readOnly: true });
    cleanups.push(async () => reader.close());
    expect((await stat(index)).mtimeMs).toBe(before);
    expect(reader.getConcept("hand")).toBeNull();
    await vault.upsertConcept({ id: "t2", title: "T2", body: "y", type: "task" });
    expect(reader.getConcept("t2")?.title).toBe("T2");
    await expect(reader.reindex()).rejects.toThrow(/read-only/);
    await expect(reader.setOnboardedAt("2026-01-01T00:00:00.000Z")).rejects.toThrow(/read-only/);
    expect(reader.onboardedAt).toBeNull(); // nothing changed in memory either
  });

  it("with no index yet, a reader builds a private in-memory one and creates no files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "brainz-ro-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "concepts"), { recursive: true });
    await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    await writeFile(path.join(dir, "concepts", "a.md"), "---\nid: a\ntitle: A\n---\nalpha\n");
    const reader = await Vault.open(dir, { readOnly: true });
    cleanups.push(async () => reader.close());
    expect(reader.getConcept("a")?.title).toBe("A");
    await expect(stat(path.join(dir, ".brainz", "index.db"))).rejects.toThrow();
  });
});

describe("history and the commit point", () => {
  it("a torn history line doesn't swallow the next event", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const c = vault.taskFeed().cursor;
    await appendFile(vault.taskEventsPath, '{"at":"2026-11-28T00:00:00.000Z","task":"t1","kind":"rel');
    await vault.setLane("t1", { branch: "b" });
    expect(vault.taskFeed({ since: c }).events.map((e) => e.kind)).toEqual(["lane"]);
  });

  it("a crash between the intent and the publish is settled at the next writer open", async () => {
    const vault = await makeVault();
    const t = await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const c = vault.taskFeed().cursor;
    const raw = await readFile(t.filePath, "utf8");
    const hash = createHash("sha256").update(raw).digest("hex");
    const ev = (txn: string) => ({ at: "2026-11-28T00:00:00.000Z", task: "t1", kind: "edited", fields: ["body"], txn });
    // One intent whose note has the intended content (it landed), one that didn't.
    await appendFile(
      vault.taskEventsPath,
      `${JSON.stringify({ kind: "intent", txn: "landed", at: "x", task: "t1", file: path.relative(vault.dir, t.filePath), hash, events: [ev("landed")] })}\n` +
        `${JSON.stringify({ kind: "intent", txn: "lost", at: "x", task: "t1", file: path.relative(vault.dir, t.filePath), hash: "nope", events: [ev("lost")] })}\n`,
    );
    // Neither is visible before it is settled.
    expect(vault.taskFeed({ since: c }).events).toEqual([]);
    await vault.close();
    const reopened = await Vault.open(vault.dir);
    cleanups.push(async () => reopened.close());
    expect(reopened.taskFeed({ since: c }).events).toEqual([
      { at: "2026-11-28T00:00:00.000Z", task: "t1", kind: "edited", fields: ["body"] },
    ]);
    const log = await readFile(reopened.taskEventsPath, "utf8");
    expect(log).toContain('"kind":"intent-abort","txn":"lost"');
  });

  it("writing in place when the replacement can't match the owner keeps the inode", async () => {
    const vault = await makeVault();
    const t = await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const ino = (await stat(t.filePath)).ino;
    const uid = process.getuid?.();
    if (uid === undefined) return; // no ownership model (Windows)
    const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1); // "someone else's note"
    try {
      await vault.setLane("t1", { branch: "b" });
    } finally {
      spy.mockRestore();
    }
    expect((await stat(t.filePath)).ino).toBe(ino);
    expect(vault.getConcept("t1")?.lane?.branch).toBe("b");
  });
});
