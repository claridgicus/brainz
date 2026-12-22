/**
 * Task workflows on the local store (SPEC.md "Task workflows"): the
 * brainz.config.json `taskWorkflow`, transitionTask with its history line,
 * state/refs in frontmatter, and take/complete/reopen keeping the state in
 * step with the bucket.
 */
import matter from "gray-matter";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskFieldsError, TransitionError, Vault, WorkflowConfigError } from "../src/index.js";

const TICKETS = {
  states: [
    { id: "new", bucket: "open" },
    { id: "triaged", bucket: "open" },
    { id: "in_progress", label: "In progress", bucket: "taken" },
    { id: "needs_merchant", bucket: "taken" },
    { id: "done", bucket: "done" },
    { id: "rejected", bucket: "done" },
  ],
  transitions: {
    new: ["triaged", "rejected"],
    triaged: ["in_progress", "rejected"],
    in_progress: ["needs_merchant", "done"],
    needs_merchant: ["in_progress", "done", "rejected"],
    rejected: ["triaged"],
  },
};

const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeVault(config: Record<string, unknown> = {}): Promise<{ vault: Vault; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-workflow-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, "brainz.config.json"),
    JSON.stringify({ name: "t", embedding: { provider: "none" }, ...config }),
  );
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return { vault, dir };
}

const frontmatter = async (dir: string, id: string) =>
  matter(await readFile(path.join(dir, "concepts", `${id}.md`), "utf8")).data as Record<string, unknown>;

const historyLines = async (vault: Vault) =>
  (await readFile(vault.taskEventsPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("local task workflows", () => {
  it("defaults to open/taken/done and every task reads a state", async () => {
    const { vault } = await makeVault();
    expect(vault.hasDefaultWorkflow).toBe(true);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task" });
    expect(vault.getConcept("t")!.state).toBe("open");
    const moved = await vault.transitionTask({ id: "t", to: "done", by: "me" });
    expect(moved).toMatchObject({ from: "open", to: "done" });
    expect(moved.task.taskStatus).toBe("done");
    expect(moved.task.doneAt).toBeDefined();
  });

  it("configures a workflow in brainz.config.json, validated", async () => {
    const { vault, dir } = await makeVault();
    await expect(vault.configureTaskWorkflow({ states: [{ id: "x", bucket: "open" }] })).rejects.toThrow(
      WorkflowConfigError,
    );
    const wf = await vault.configureTaskWorkflow(TICKETS);
    expect(wf.states.map((s) => s.id)).toEqual(TICKETS.states.map((s) => s.id));
    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(config.taskWorkflow.states).toHaveLength(6);
    expect(vault.hasDefaultWorkflow).toBe(false);
    await vault.configureTaskWorkflow(null);
    expect(vault.hasDefaultWorkflow).toBe(true);
  });

  it("parses the workflow once per config value, not per task row", async () => {
    const { vault } = await makeVault({ taskWorkflow: TICKETS });
    const first = vault.taskWorkflow();
    expect(vault.taskWorkflow()).toBe(first);
    await vault.configureTaskWorkflow({ ...TICKETS, states: TICKETS.states.map((s) => ({ ...s, label: "X" })) });
    const next = vault.taskWorkflow();
    expect(next).not.toBe(first);
    expect(next.states[0]!.label).toBe("X");
    expect(vault.taskWorkflow()).toBe(next);
  });

  it("serializes concurrent moves of one task: only one passes the check", async () => {
    const { vault } = await makeVault({ taskWorkflow: TICKETS });
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task" });
    // Two moves new → triaged at once: the second is checked after the first
    // landed, sees "triaged" and is refused ("already in"), never both written.
    const results = await Promise.allSettled([
      vault.transitionTask({ id: "t", to: "triaged" }),
      vault.transitionTask({ id: "t", to: "triaged" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(vault.getConcept("t")!.state).toBe("triaged");
  });

  it("moves a task through its states, recording who, when and why", async () => {
    const { vault, dir } = await makeVault({ taskWorkflow: TICKETS });
    // Tasks must link to the graph (orphan guard): a domain for the tickets.
    await vault.upsertConcept({ id: "merchant-support", title: "Merchant support", body: "Tickets.", type: "domain" });
    const created = await vault.createTask({
      title: "Merchant cannot publish theme",
      body: "Ticket from the store.",
      domain: "merchant-support",
      state: "triaged",
      refs: [{ kind: "workitem", id: "NF-12", url: "https://tickets.test/NF-12" }],
    });
    if (!created.ok) throw new Error("create refused");
    const id = created.task.id;
    expect(created.task.state).toBe("triaged");
    expect(created.task.refs).toEqual([{ kind: "workitem", id: "NF-12", url: "https://tickets.test/NF-12" }]);
    expect((await frontmatter(dir, id)).state).toBe("triaged");

    const a = await vault.transitionTask({ id, to: "in_progress", by: "ops", note: "on it" });
    expect(a.task).toMatchObject({ state: "in_progress", taskStatus: "taken", takenBy: "ops" });
    const b = await vault.transitionTask({ id, to: "needs_merchant", by: "ops", note: "asked for access" });
    expect(b).toMatchObject({ from: "in_progress", to: "needs_merchant" });
    expect(b.task.takenBy).toBe("ops"); // same bucket: the claim is kept

    const err = await vault.transitionTask({ id, to: "triaged" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransitionError);
    expect((err as TransitionError).allowed).toEqual(["in_progress", "done", "rejected"]);

    const transitions = (await historyLines(vault)).filter((e) => e.kind === "transition");
    expect(transitions.map((e) => [e.from, e.to, e.by, e.note])).toEqual([
      ["triaged", "in_progress", "ops", "on it"],
      ["in_progress", "needs_merchant", "ops", "asked for access"],
    ]);
    // burndown still reads only lifecycle events
    expect(vault.taskEvents().every((e) => e.kind !== ("transition" as string))).toBe(true);
    expect(vault.taskEvents().some((e) => e.kind === "taken")).toBe(true);
  });

  it("clears stale claim and done fields on a move back to open or taken, keeping the history", async () => {
    const { vault, dir } = await makeVault({
      taskWorkflow: { ...TICKETS, transitions: { ...TICKETS.transitions, rejected: ["triaged", "in_progress"] } },
    });
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", state: "triaged", relations: { part_of: ["w"] } });
    await vault.transitionTask({ id: "t", to: "in_progress", by: "ops" });
    await vault.transitionTask({ id: "t", to: "needs_merchant", by: "ops" });
    const rejected = await vault.transitionTask({ id: "t", to: "rejected", by: "ops" });
    expect(rejected.task).toMatchObject({ taskStatus: "done", takenBy: "ops" });
    expect(rejected.task.takenAt).toBeTruthy();
    expect(rejected.task.doneAt).toBeTruthy();

    const triaged = await vault.transitionTask({ id: "t", to: "triaged", by: "ops" });
    expect(triaged.task).toMatchObject({ taskStatus: "open", state: "triaged" });
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(triaged.task).not.toHaveProperty(key);
    // The keys are gone from the note itself, not written as null.
    const reopened = await frontmatter(dir, "t");
    for (const key of ["taken_by", "taken_at", "done_at"]) expect(reopened).not.toHaveProperty(key);

    await vault.transitionTask({ id: "t", to: "rejected", by: "ops" });
    const taken = await vault.transitionTask({ id: "t", to: "in_progress", by: "lane-y" });
    expect(taken.task).toMatchObject({ taskStatus: "taken", takenBy: "lane-y" });
    expect(taken.task.takenAt).toBeTruthy();
    expect(taken.task).not.toHaveProperty("doneAt");
    expect(await frontmatter(dir, "t")).not.toHaveProperty("done_at");

    const moves = (await historyLines(vault)).filter((e) => e.kind === "transition");
    expect(moves.map((e) => `${e.from}>${e.to}:${e.by}`)).toEqual([
      "triaged>in_progress:ops",
      "in_progress>needs_merchant:ops",
      "needs_merchant>rejected:ops",
      "rejected>triaged:ops",
      "triaged>rejected:ops",
      "rejected>in_progress:lane-y",
    ]);
  });

  it("an upsert back to open or taken clears the stale claim fields, keeping the history", async () => {
    const { vault, dir } = await makeVault({ taskWorkflow: TICKETS });
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    const claim = { takenBy: "ops", takenAt: "2026-12-20T00:00:00.000Z" };
    const doneAt = "2026-12-21T00:00:00.000Z";
    const write = (fields: object) => vault.upsertConcept({ id: "t", title: "T", body: "t", ...fields });
    await write({ type: "task", state: "triaged", relations: { part_of: ["w"] } });
    const lifecycle = async () =>
      (await historyLines(vault)).filter((e) => ["taken", "released", "done", "reopened"].includes(String(e.kind))).map((e) => e.kind);
    // Released by bucket, by state, and by a caller that sends back the claim it read.
    for (const release of [{ taskStatus: "open" }, { state: "triaged" }, { taskStatus: "open", ...claim, doneAt }]) {
      await write({ taskStatus: "taken", ...claim });
      expect(vault.getConcept("t")).toMatchObject({ taskStatus: "taken", ...claim });
      await write(release);
      expect(vault.getConcept("t")!.taskStatus).toBe("open");
      for (const key of ["takenBy", "takenAt", "doneAt"]) expect(vault.getConcept("t")).not.toHaveProperty(key);
      // The keys are gone from the note itself, not written as null.
      for (const key of ["taken_by", "taken_at", "done_at"]) expect(await frontmatter(dir, "t")).not.toHaveProperty(key);
    }

    // Taken → done keeps the claim; done → taken is no longer done, even when the call passes doneAt.
    for (const retake of [{ taskStatus: "taken" }, { state: "in_progress", doneAt }]) {
      await write({ taskStatus: "taken", ...claim });
      await write({ taskStatus: "done", doneAt });
      expect(vault.getConcept("t")).toMatchObject({ taskStatus: "done", ...claim, doneAt });
      await write(retake);
      expect(vault.getConcept("t")).toMatchObject({ taskStatus: "taken", ...claim });
      expect(vault.getConcept("t")).not.toHaveProperty("doneAt");
      expect(await frontmatter(dir, "t")).not.toHaveProperty("done_at");
    }

    // Done → open clears all three; an edit inside one bucket keeps them.
    await write({ taskStatus: "done", doneAt });
    await write({ tags: ["x"] });
    expect(vault.getConcept("t")).toMatchObject({ taskStatus: "done", ...claim, doneAt });
    await write({ taskStatus: "open" });
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(vault.getConcept("t")).not.toHaveProperty(key);

    expect(await lifecycle()).toEqual(["taken", "released", "taken", "released", "taken", "released", "taken", "done", "reopened", "taken", "done", "reopened", "taken", "done", "reopened"]);
  });

  it("take_task drops a done stamp an open task still carries", async () => {
    const { vault } = await makeVault();
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", doneAt: "2026-12-21T00:00:00.000Z", relations: { part_of: ["w"] } });
    const { task } = await vault.takeTask({ id: "t", takenBy: "ops" });
    expect(task).toMatchObject({ taskStatus: "taken", takenBy: "ops" });
    expect(task).not.toHaveProperty("doneAt");
  });

  it("refuses an unknown state or bad refs on upsert, and a non-open initial state on create", async () => {
    const { vault } = await makeVault({ taskWorkflow: TICKETS });
    await expect(vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "ghost" })).rejects.toThrow(
      TaskFieldsError,
    );
    await expect(
      vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", refs: [{ kind: "pr", url: "nope" }] }),
    ).rejects.toThrow(/refs\/0\/url/);
    const out = await vault.createTask({ title: "Started already", body: "x", state: "in_progress" });
    expect(out.ok).toBe(false);
    expect(!out.ok && "invalid" in out ? out.invalid : "").toMatch(/open state/);
  });

  it("clears a stale state when take/complete/reopen move the bucket", async () => {
    const { vault, dir } = await makeVault({ taskWorkflow: TICKETS });
    // A new task starts in an open state; an existing one may be set to any state.
    await expect(
      vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "needs_merchant" }),
    ).rejects.toThrow(/new task starts in an open state/);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "triaged" });
    await vault.upsertConcept({ id: "t", title: "T", body: "b", state: "needs_merchant" });
    expect(vault.getConcept("t")).toMatchObject({ taskStatus: "taken", state: "needs_merchant" });
    // complete_task's write: taskStatus done, no state ⇒ the first done state
    await vault.upsertConcept({ id: "t", title: "T", body: "b", taskStatus: "done" });
    expect(vault.getConcept("t")!.state).toBe("done");
    expect((await frontmatter(dir, "t")).state).toBeUndefined();
    // reopen ⇒ first open state, not the old one
    await vault.upsertConcept({ id: "t", title: "T", body: "b", taskStatus: "open" });
    expect(vault.getConcept("t")!.state).toBe("new");
    const lines = (await historyLines(vault)).filter((e) => e.kind === "transition");
    expect(lines.map((e) => `${e.from}>${e.to}`)).toEqual(["triaged>needs_merchant", "needs_merchant>done", "done>new"]);
  });

  it("drops refs with null and never stores them on a non-task", async () => {
    const { vault, dir } = await makeVault();
    await vault.upsertConcept({
      id: "t",
      title: "T",
      body: "b",
      type: "task",
      refs: [{ kind: "preview", url: "https://preview.test" }],
    });
    expect((await frontmatter(dir, "t")).refs).toEqual([{ kind: "preview", url: "https://preview.test" }]);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", refs: null });
    expect((await frontmatter(dir, "t")).refs).toBeUndefined();
    expect(vault.getConcept("t")!.refs).toBeUndefined();
  });
});
