/**
 * The commit point of a local note write is the rename (SPEC.md "Intent-first
 * history"), with the note write gated by a mock so a test can act while it
 * is in flight: an in-flight intent is invisible to the feed's head; a failed
 * write records only an abort (no compensating events, no claim renewed);
 * close() waits for an in-flight write before it releases the writer lock.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ hold: null as null | Promise<void>, fail: false }));

vi.mock("../src/atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/atomic-write.js")>();
  return {
    ...actual,
    writeNoteFile: async (file: string, text: string) => {
      if (gate.hold) await gate.hold;
      if (gate.fail) throw new Error("disk full");
      return actual.writeNoteFile(file, text);
    },
  };
});

const { Vault, VaultLockedError } = await import("../src/index.js");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  gate.hold = null;
  gate.fail = false;
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeVault() {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-commit-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return vault;
}

function held(): () => void {
  let release!: () => void;
  gate.hold = new Promise<void>((r) => (release = r));
  return () => {
    gate.hold = null;
    release();
  };
}

async function until(cond: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("the commit point is the rename", () => {
  it("a head taken while a write is in flight still delivers that write once it lands", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    const release = held();
    const writing = vault.setLane("t1", { branch: "b" }, "running");
    await until(async () => (await readFile(vault.taskEventsPath, "utf8")).includes('"kind":"intent"'));
    const head = vault.taskFeed({ since: "now" }).cursor; // the runner's startup head, mid-write
    expect(vault.taskFeed({ since: head }).events).toEqual([]);
    release();
    await writing;
    expect(vault.taskFeed({ since: head }).events.map((e) => e.kind)).toEqual(["scope_added", "lane"]);
  });

  it("a failed note write records an abort only: no events, no claim renewed", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "w" });
    const takenAt = vault.getConcept("t1")?.takenAt;
    const c = vault.taskFeed().cursor;
    gate.fail = true;
    await expect(vault.completeTask("t1", "landed")).rejects.toThrow(/disk full/);
    gate.fail = false;
    expect(vault.taskFeed({ since: c }).events).toEqual([]);
    expect(vault.getConcept("t1")).toMatchObject({ taskStatus: "taken", takenAt });
    expect(vault.taskEvents().filter((e) => e.kind === "taken")).toHaveLength(1);
    expect(await readFile(vault.taskEventsPath, "utf8")).toContain('"kind":"intent-abort"');
  });

  it("close() waits for an in-flight write before releasing the writer lock", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "old", type: "task" });
    const release = held();
    const writing = vault.upsertConcept({ id: "t1", title: "T1", body: "in flight" });
    await until(async () => (await readFile(vault.taskEventsPath, "utf8").catch(() => "")).length >= 0);
    await new Promise((r) => setTimeout(r, 20));
    const closing = vault.close();
    // Still held: the in-flight write hasn't landed.
    const refused = await Vault.open(vault.dir).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(VaultLockedError);
    // New writes are refused at once.
    await expect(vault.upsertConcept({ id: "t2", title: "T2", body: "" })).rejects.toThrow(/closed/);
    release();
    await writing;
    await closing;
    const next = await Vault.open(vault.dir);
    cleanups.push(async () => next.close());
    expect(next.getConcept("t1")?.body.trim()).toBe("in flight");
  });
});
