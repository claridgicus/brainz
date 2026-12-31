/**
 * Task claims on the local store: take_task retries, clear_lane's heartbeat,
 * a replaced workflow's transitions, decisions gained by a move and more new
 * decisions than the cap (the cloud's twin is vault-do-claims.test.ts).
 */
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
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
});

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
