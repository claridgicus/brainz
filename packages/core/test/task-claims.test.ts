/**
 * Task claims on the local store: clear_lane's heartbeat, a replaced
 * workflow's transitions, decisions gained by a move and more new decisions
 * than the cap (the cloud's twin is vault-do-claims.test.ts).
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { migrateVault, Vault } from "../src/index.js";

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

describe("git vault lanes and moves", () => {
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
