/**
 * Task claims on the local store: take_task retries, clear_lane's heartbeat,
 * a replaced workflow's transitions, decisions gained by a move and more new
 * decisions than the cap (the cloud's twin is vault-do-claims.test.ts).
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsObjectStore, migrateVault, Vault } from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeVault(git: boolean): Promise<Vault> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-claims-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  if (git) await migrateVault(dir);
  const vault = await Vault.open(dir);
  cleanups.push(() => vault.close());
  return vault;
}

describe.each([
  ["folder", false],
  ["git", true],
])("take_task retries on a %s vault", (_name, git) => {
  it("a repeated requestId returns the first claim; one without claims the next task", async () => {
    const vault = await makeVault(git);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    await vault.upsertConcept({ id: "t2", title: "T2", body: "b", type: "task", relations: { related_to: ["t1"] } });
    const first = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    const again = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    expect(again.task).toMatchObject({ id: first.task.id, takenBy: "A" });
    expect(vault.listConcepts({ type: "task" }).filter((t) => t.taskStatus === "taken")).toHaveLength(1);
    await vault.completeTask(first.task.id, "shipped");
    await expect(vault.takeTask({ requestId: "r1" })).rejects.toThrow(/no longer held/);
    expect((await vault.takeTask({ takenBy: "A" })).task.id).not.toBe(first.task.id);
  });

  async function pile() {
    const vault = await makeVault(git);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    await vault.upsertConcept({ id: "t2", title: "T2", body: "b", type: "task", relations: { related_to: ["t1"] } });
    return vault;
  }
  const side = (vault: Vault) => new Database(path.join(vault.dir, ".brainz", git ? "meta.db" : "index.db"));
  const taken = (vault: Vault) => vault.listConcepts({ type: "task" }).filter((t) => t.taskStatus === "taken").map((t) => t.id);

  it("overlapping calls with one requestId, from two processes too, claim one task", async () => {
    const vault = await pile();
    const other = await Vault.open(vault.dir);
    cleanups.push(() => other.close());
    const got = await Promise.all([vault, other, vault, other].map((v) => v.takeTask({ takenBy: "A", requestId: "r1" })));
    expect(new Set(got.map((g) => g.task.id)).size).toBe(1);
    await vault.reindex();
    expect(taken(vault)).toEqual([got[0]!.task.id]);
  });

  it("a call that died before or after its claim was stored is repeated on the same task", async () => {
    const vault = await pile();
    const db = side(vault);
    cleanups.push(() => void db.close());
    // Died before: reserved on t2 (not the task a new call would get), never claimed.
    const at = new Date().toISOString();
    db.prepare(
      `INSERT INTO task_claim_request (caller, request_id, task, taken_at, claims, landed) VALUES ('', 'r1', 't2', ?, ?, 0)`,
    ).run(at, JSON.stringify([{ at, by: "A" }]));
    expect((await vault.takeTask({ takenBy: "A", requestId: "r1" })).task.id).toBe("t2");
    // Died after: the claim is stored, the record doesn't know it.
    db.prepare(`UPDATE task_claim_request SET landed = 0`).run();
    expect((await vault.takeTask({ takenBy: "A", requestId: "r1" })).task.id).toBe("t2");
    expect(taken(vault)).toEqual(["t2"]);
  });

  it("retries at once record one take", async () => {
    const vault = await pile();
    await Promise.all([1, 2, 3].map(() => vault.takeTask({ takenBy: "A", requestId: "r1" })));
    expect(vault.taskEvents().filter((e) => e.kind === "taken")).toHaveLength(1);
  });

  it("a claim released before its dead call is retried is not taken again", async () => {
    const vault = await pile();
    const { task } = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    const db = side(vault);
    cleanups.push(() => void db.close());
    db.prepare(`UPDATE task_claim_request SET landed = 0`).run();
    await vault.upsertConcept({ id: task.id, title: task.title, body: "b", taskStatus: "open" });
    await expect(vault.takeTask({ takenBy: "A", requestId: "r1" })).rejects.toThrow(/no longer held/);
    expect(taken(vault)).toEqual([]);
  });

  it.each([
    ["released", { taskStatus: "open" as const }],
    ["passed on", { takenBy: "B" }],
  ])("a claim %s and written back with the same holder and time is not held", async (_how, change) => {
    const vault = await pile();
    const { task } = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    const { id, title, takenAt } = task;
    await vault.upsertConcept({ id, title, body: "b", ...change });
    await vault.upsertConcept({ id, title, body: "b", taskStatus: "taken", takenBy: "A", takenAt });
    expect(vault.getConcept(id)).toMatchObject({ takenBy: "A", takenAt });
    await expect(vault.takeTask({ takenBy: "A", requestId: "r1" })).rejects.toThrow(/no longer held/);
  });

  it("racing requests with different ids get different tasks", async () => {
    const vault = await pile();
    if (!git) return; // a folder vault's claims aren't atomic (SPEC.md "Known limitations")
    const other = await Vault.open(vault.dir);
    cleanups.push(() => other.close());
    const [a, b] = await Promise.all([
      vault.takeTask({ requestId: "r1" }),
      other.takeTask({ requestId: "r2" }),
    ]);
    expect(a.task.id).not.toBe(b.task.id);
    expect((await vault.takeTask({ requestId: "r1" })).task.id).toBe(a.task.id);
    expect((await vault.takeTask({ requestId: "r2" })).task.id).toBe(b.task.id);
  });

  it("refuses once the task names another holder, and forgets the id after a day", async () => {
    const vault = await pile();
    const { task } = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    await vault.upsertConcept({ id: task.id, title: task.title, body: "b", takenBy: "B" });
    await expect(vault.takeTask({ takenBy: "A", requestId: "r1" })).rejects.toThrow(/no longer held/);
    const db = side(vault);
    cleanups.push(() => void db.close());
    db.prepare(`UPDATE task_claim_request SET taken_at = ?`).run(new Date(Date.now() - 25 * 3_600_000).toISOString());
    expect((await vault.takeTask({ takenBy: "A", requestId: "r1" })).task.id).not.toBe(task.id);
  });
});

describe("brainz migrate", () => {
  it("keeps the requestIds a folder vault answered", async () => {
    const folder = await makeVault(false);
    await folder.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    await folder.upsertConcept({ id: "t2", title: "T2", body: "b", type: "task", relations: { related_to: ["t1"] } });
    const first = await folder.takeTask({ takenBy: "A", requestId: "r1" });
    folder.close();
    await migrateVault(folder.dir);
    const vault = await Vault.open(folder.dir);
    cleanups.push(() => vault.close());
    expect((await vault.takeTask({ takenBy: "A", requestId: "r1" })).task.id).toBe(first.task.id);
  });
});

describe("git vault lanes and moves", () => {
  it("a retry plans again when the task changes hands between its check and its answer", async () => {
    const vault = await makeVault(true);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    const other = await Vault.open(vault.dir);
    cleanups.push(() => other.close());
    await vault.takeTask({ takenBy: "A", requestId: "r1" });
    // Once the retry has its head and starts reading it, B gets the task.
    const get = FsObjectStore.prototype.get;
    let fired = false;
    const spy = vi.spyOn(FsObjectStore.prototype, "get").mockImplementation(async function (this: FsObjectStore, sha) {
      if (!fired) {
        fired = true;
        await other.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "open" });
        await other.takeTask({ id: "t1", takenBy: "B" });
      }
      return get.call(this, sha);
    });
    const retry = vault.takeTask({ takenBy: "A", requestId: "r1" });
    await expect(retry).rejects.toThrow(/no longer held/);
    spy.mockRestore();
    expect(fired).toBe(true);
  });

  it("clear_lane on a taken task keeps the heartbeat until the claim ends", async () => {
    const vault = await makeVault(true);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "A" });
    const set = await vault.setLane({ id: "t1", lane: { branch: "feat", machine: "box" } });
    const cleared = await vault.clearLane("t1");
    expect(cleared.lane).toEqual({ updatedAt: set.lane!.updatedAt });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "open" });
    expect(vault.getConcept("t1")!.lane).toBeUndefined();
    // Nor does it come back with a later claim that has no time of its own.
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "taken" });
    expect(vault.getConcept("t1")!.lane).toBeUndefined();
  });

  it("a kept heartbeat survives another branch where the task is open", async () => {
    const vault = await makeVault(true);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: vault.dir, stdio: "pipe" });
    git("branch", "other");
    await vault.takeTask({ id: "t1", takenBy: "A" });
    const set = await vault.setLane({ id: "t1", lane: { branch: "feat" } });
    await vault.clearLane("t1");
    const main = execFileSync("git", ["branch", "--show-current"], { cwd: vault.dir, encoding: "utf8" }).trim();
    vault.close();
    git("switch", "-q", "other");
    const config = path.join(vault.dir, "brainz.config.json");
    const text = await readFile(config, "utf8");
    await writeFile(config, JSON.stringify({ ...JSON.parse(text), branch: "other" }));
    const onOther = await Vault.open(vault.dir);
    expect(onOther.getConcept("t1")!.taskStatus ?? "open").toBe("open");
    await onOther.upsertConcept({ id: "x", title: "X", body: "b", type: "concept", relations: { related_to: ["t1"] } });
    onOther.close();
    git("checkout", "-q", "-f", main);
    await writeFile(config, text);
    const back = await Vault.open(vault.dir);
    cleanups.push(() => back.close());
    expect(back.getConcept("t1")!.lane).toEqual({ updatedAt: set.lane!.updatedAt });
  });

  it("a feature joining an epic feeds the epic's decisions to its live tasks", async () => {
    const vault = await makeVault(true);
    await vault.upsertConcept({ id: "e1", title: "E1", body: "b", type: "epic" });
    await vault.upsertConcept({ id: "d1", title: "D1", body: "b", type: "decision", relations: { governs: ["e1"] } });
    await vault.upsertConcept({ id: "f1", title: "F1", body: "b", type: "feature", relations: { related_to: ["e1"] } });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task", relations: { part_of: ["f1"] } });
    const start = (await vault.taskFeed({ since: "now" })).cursor;
    await vault.upsertConcept({ id: "f1", title: "F1", body: "b", relations: { part_of: ["e1"], related_to: ["e1"] } });
    const events = (await vault.taskFeed({ since: start })).events.filter((e) => e.kind === "decision");
    expect(events).toEqual([expect.objectContaining({ task: "t1", concept: "d1", change: "linked", via: "e1" })]);
    // An index built before moves delivered anything is rebuilt, like a fresh clone's.
    vault.close();
    const db = new Database(path.join(vault.dir, ".brainz", "index.db"));
    db.prepare("DELETE FROM git_event WHERE kind = 'decision'").run();
    db.prepare("UPDATE git_state SET value = '2' WHERE key = 'history_rules'").run();
    db.close();
    const again = await Vault.open(vault.dir);
    cleanups.push(() => again.close());
    expect((await again.taskFeed({ since: start })).events.filter((e) => e.kind === "decision")).toEqual(events);
  });
});

describe("folder vault", () => {
  it("replacing the workflow logs a transition for each task it moves", async () => {
    const vault = await makeVault(false);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    const states = [
      { id: "new", bucket: "open" },
      { id: "doing", bucket: "taken" },
      { id: "done", bucket: "done" },
    ];
    await vault.configureTaskWorkflow({ states });
    await vault.configureTaskWorkflow({ states });
    const lines = (await readFile(vault.taskEventsPath, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.kind === "transition")).toEqual([
      expect.objectContaining({ task: "t1", from: "open", to: "new" }),
    ]);
  });

  it("a workflow change that can't be logged or saved changes nothing, so a retry logs it", async () => {
    const vault = await makeVault(false);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    const states = [
      { id: "new", bucket: "open" },
      { id: "doing", bucket: "taken" },
      { id: "done", bucket: "done" },
    ];
    // The log can't be written: a directory is in its place.
    await rename(vault.taskEventsPath, `${vault.taskEventsPath}.bak`);
    await mkdir(vault.taskEventsPath);
    await expect(vault.configureTaskWorkflow({ states })).rejects.toThrow();
    expect(vault.getConcept("t1")!.state).toBe("open");
    await rm(vault.taskEventsPath, { recursive: true });
    await rename(`${vault.taskEventsPath}.bak`, vault.taskEventsPath);
    // The settings can't be saved: the move is logged back, and nothing already in the log is touched.
    const config = path.join(vault.dir, "brainz.config.json");
    const log = await readFile(vault.taskEventsPath, "utf8");
    await rename(config, `${config}.bak`);
    await mkdir(config);
    await expect(vault.configureTaskWorkflow({ states })).rejects.toThrow();
    expect(vault.getConcept("t1")!.state).toBe("open");
    const after = await readFile(vault.taskEventsPath, "utf8");
    expect(after.startsWith(log)).toBe(true);
    const added = after.slice(log.length).trim().split("\n").map((l) => JSON.parse(l));
    expect(added.map((e) => `${e.from}>${e.to}`)).toEqual(["open>new", "new>open"]);
    await rm(config, { recursive: true });
    await rename(`${config}.bak`, config);
    await vault.configureTaskWorkflow({ states });
    expect(await readFile(vault.taskEventsPath, "utf8")).toContain('"from":"open","to":"new"');
  });

  it("lists every new decision, however many there are", async () => {
    const vault = await makeVault(false);
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    await vault.takeTask({ id: "t1" });
    const later = new Date(Date.now() + 60_000);
    for (let i = 0; i < 35; i++) {
      const d = await vault.upsertConcept({ id: `d${i}`, title: `D${i}`, body: "b", type: "decision", relations: { governs: ["t1"] } });
      await utimes(d.filePath, later, later);
    }
    const read = vault.taskDecisions("t1")!;
    expect(read.decisionsSince).toHaveLength(35);
    expect(read.decisions).toHaveLength(35);
  });
});
