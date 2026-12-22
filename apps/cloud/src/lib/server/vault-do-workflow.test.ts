/**
 * Task workflows through the REAL VaultDO class over better-sqlite3 (same
 * shim as vault-do-task-feed.test.ts): the workflow config, transitionTask
 * and its `transition` feed event, state/refs columns, take/complete/reopen
 * keeping the state in its bucket, list filters and the v15 → v16 migration.
 * Results parse against the contracts.
 */
import {
  listTasksOutputSchema,
  taskFeedResultSchema,
  taskWorkflowResponseSchema,
  transitionTaskOutputSchema,
} from "@brainz/contracts";
import { TaskFieldsError, TransitionError, WorkflowConfigError } from "@brainz/engine";
import { describe, expect, it } from "vitest";
import { VaultDO } from "./vault-do";
import { fakeState, freshVault, TICKETS } from "./vault-do-fixtures.testutil";

const taskOnly = (r: { task: object; from: string; to: string }) => {
  const { body: _b, ...task } = r.task as { body?: string };
  return { ...r, task };
};

describe("VaultDO task workflows", () => {
  it("defaults to open/taken/done; configures, validates and resets the workflow", async () => {
    const { vault } = await freshVault();
    const initial = vault.taskWorkflowResult();
    expect(taskWorkflowResponseSchema.safeParse(initial).success).toBe(true);
    expect(initial.isDefault).toBe(true);
    expect(() => vault.configureTaskWorkflow({ states: [{ id: "a", bucket: "open" }] })).toThrow(WorkflowConfigError);
    const set = vault.configureTaskWorkflow(TICKETS);
    expect(set.isDefault).toBe(false);
    expect(set.workflow.states.map((s) => s.id)).toEqual(TICKETS.states.map((s) => s.id));
    expect(vault.configureTaskWorkflow(null).isDefault).toBe(true);
  });

  it("moves a task with transitionTask and feeds a transition event with actor and note", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({
      id: "t1",
      title: "Theme publish fails",
      body: "b",
      type: "task",
      state: "triaged",
      refs: [{ kind: "workitem", id: "NF-1", url: "https://tickets.test/NF-1" }],
    });
    const head = vault.taskFeed({ since: "now" }).cursor;

    const moved = vault.transitionTask({ id: "t1", to: "in_progress", by: "ops", note: "on it" });
    expect(transitionTaskOutputSchema.safeParse(taskOnly(moved)).success).toBe(true);
    expect(moved.task).toMatchObject({ state: "in_progress", taskStatus: "taken", takenBy: "ops" });
    expect(moved.task.refs).toEqual([{ kind: "workitem", id: "NF-1", url: "https://tickets.test/NF-1" }]);
    vault.transitionTask({ id: "t1", to: "needs_merchant", by: "ops" });

    const feed = vault.taskFeed({ since: head });
    expect(taskFeedResultSchema.safeParse(feed).success).toBe(true);
    const shape = feed.events.map((e) => `${e.kind}${e.kind === "transition" ? `:${e.from}>${e.to}:${e.by}:${e.note ?? ""}` : ""}`);
    expect(shape).toEqual(["taken", "transition:triaged>in_progress:ops:on it", "transition:in_progress>needs_merchant:ops:"]);

    let refused: unknown;
    try {
      vault.transitionTask({ id: "t1", to: "new" });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(TransitionError);
    expect((refused as TransitionError).allowed).toEqual(["in_progress", "done", "rejected"]);
    // nothing written by the refusal
    expect(vault.taskFeed({ since: feed.cursor }).events).toEqual([]);
  });

  it("clears stale claim and done fields on a move back to open or taken, keeping the history", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow({
      ...TICKETS,
      transitions: { ...TICKETS.transitions, rejected: ["triaged", "in_progress"] },
    });
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "triaged" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    vault.transitionTask({ id: "t", to: "in_progress", by: "ops" });
    vault.transitionTask({ id: "t", to: "needs_merchant", by: "ops" });
    const rejected = vault.transitionTask({ id: "t", to: "rejected", by: "ops" });
    expect(rejected.task).toMatchObject({ taskStatus: "done", takenBy: "ops" });
    expect(rejected.task.takenAt).toBeTruthy();
    expect(rejected.task.doneAt).toBeTruthy();

    vault.transitionTask({ id: "t", to: "triaged", by: "ops" });
    const open = vault.listTasks().tasks[0]!;
    expect(open).toMatchObject({ taskStatus: "open", state: "triaged" });
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(open).not.toHaveProperty(key);

    vault.transitionTask({ id: "t", to: "rejected", by: "ops" });
    const taken = vault.transitionTask({ id: "t", to: "in_progress", by: "lane-y" });
    expect(taken.task).toMatchObject({ taskStatus: "taken", takenBy: "lane-y" });
    expect(taken.task.takenAt).toBeTruthy();
    expect(taken.task).not.toHaveProperty("doneAt");

    const moves = vault.taskFeed({ since: head }).events.filter((e) => e.kind === "transition");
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
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    const task = () => vault.listTasks({ includeDone: true }).tasks[0]!;
    const claim = { takenBy: "ops", takenAt: "2026-12-20T00:00:00.000Z" };
    const doneAt = "2026-12-21T00:00:00.000Z";
    const write = (fields: object) => vault.upsertConcept({ id: "t", title: "T", body: "t", ...fields });
    await write({ type: "task", state: "triaged" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    // Released by bucket, by state, and by a caller that sends back the claim it read.
    for (const release of [{ taskStatus: "open" }, { state: "triaged" }, { taskStatus: "open", ...claim, doneAt }]) {
      await write({ taskStatus: "taken", ...claim });
      expect(task()).toMatchObject({ taskStatus: "taken", ...claim });
      await write(release);
      expect(task()!.taskStatus).toBe("open");
      for (const key of ["takenBy", "takenAt", "doneAt"]) expect(task()).not.toHaveProperty(key);
    }

    // Taken → done keeps the claim; done → taken is no longer done, even when the call passes doneAt.
    for (const retake of [{ taskStatus: "taken" }, { state: "in_progress", doneAt }]) {
      await write({ taskStatus: "taken", ...claim });
      await write({ taskStatus: "done", doneAt });
      expect(task()).toMatchObject({ taskStatus: "done", ...claim, doneAt });
      await write(retake);
      expect(task()).toMatchObject({ taskStatus: "taken", ...claim });
      expect(task()).not.toHaveProperty("doneAt");
    }

    // Done → open clears all three; an edit inside one bucket keeps them.
    await write({ taskStatus: "done", doneAt });
    await write({ tags: ["x"] });
    expect(task()).toMatchObject({ taskStatus: "done", ...claim, doneAt });
    await write({ taskStatus: "open" });
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(task()).not.toHaveProperty(key);

    const feed = vault.taskFeed({ since: head }).events.map((e) => e.kind as string);
    expect(feed.filter((k) => ["taken", "released", "done", "reopened"].includes(k))).toEqual(["taken", "released", "taken", "released", "taken", "released", "taken", "done", "reopened", "taken", "done", "reopened", "taken", "done", "reopened"]);
  });

  it("take_task drops a done stamp an open task still carries", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", doneAt: "2026-12-21T00:00:00.000Z" });
    const { task } = await vault.takeTask({ id: "t", takenBy: "ops" });
    expect(task).toMatchObject({ taskStatus: "taken", takenBy: "ops" });
    expect(task).not.toHaveProperty("doneAt");
  });

  it("records the authenticated caller as `actor` next to the advisory `by`", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "triaged" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    vault.transitionTask({ id: "t", to: "in_progress", by: "lane-x", actor: "key:k1" });
    vault.transitionTask({ id: "t", to: "needs_merchant", by: "ops" });
    const feed = vault.taskFeed({ since: head });
    expect(taskFeedResultSchema.safeParse(feed).success).toBe(true);
    const moves = feed.events.filter((e) => e.kind === "transition");
    expect(moves[0]).toMatchObject({ by: "lane-x", actor: "key:k1" });
    expect(moves[1]!.by).toBe("ops");
    expect(moves[1]!.actor).toBeUndefined();
  });

  it("records `actor` on the transitions take, complete, reopen, an upsert and a merged report make", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    await vault.takeTask({ id: "t", takenBy: "lane-x", actor: "key:k1" });
    await vault.completeTask({ id: "t", outcome: "fixed", actor: "key:k2" });
    vault.reopenTask({ id: "t", actor: "user:u1" });
    await vault.upsertConcept({ id: "t", title: "T", body: "b", state: "rejected" }, { actor: "user:u2" });
    const merged = await vault.createTask(
      { title: "T again", body: "still broken", duplicateOf: "t", reopen: true },
      { actor: "key:k3" },
    );
    expect(merged.ok && merged.resolution).toBe("merged");
    // No authenticated caller (a server-side write): no actor.
    await vault.takeTask({ id: "t" });
    const feed = vault.taskFeed({ since: head });
    expect(taskFeedResultSchema.safeParse(feed).success).toBe(true);
    const moves = feed.events.filter((e) => e.kind === "transition").map((e) => [e.from, e.to, e.actor]);
    expect(moves).toEqual([
      ["new", "in_progress", "key:k1"],
      ["in_progress", "done", "key:k2"],
      ["done", "new", "user:u1"],
      ["new", "rejected", "user:u2"],
      ["rejected", "new", "key:k3"],
      ["new", "in_progress", undefined],
    ]);
  });

  it("caches the parsed workflow until the next configure", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    const wf = vault.taskWorkflow();
    expect(vault.taskWorkflow()).toBe(wf);
    vault.configureTaskWorkflow(null);
    expect(vault.taskWorkflowResult().isDefault).toBe(true);
  });

  it("refuses an empty transitions map with fieldErrors", async () => {
    const { vault } = await freshVault();
    let err: unknown;
    try {
      vault.configureTaskWorkflow({ ...TICKETS, transitions: {} });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkflowConfigError);
    expect((err as WorkflowConfigError).fieldErrors[0]).toMatchObject({ path: "transitions", keyword: "minProperties" });
  });

  it("answers a refused move as 409 with the allowed list over fetch", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task" });
    const res = await vault.fetch(
      new Request("https://vault-do/transitionTask", { method: "POST", body: JSON.stringify({ id: "t", to: "done" }) }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ from: "new", to: "done", allowed: ["triaged", "rejected"] });
    const bad = await vault.fetch(
      new Request("https://vault-do/upsertConcept", {
        method: "POST",
        body: JSON.stringify({ id: "t", title: "T", body: "b", state: "ghost" }),
      }),
    );
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { fieldErrors: { path: string }[] }).fieldErrors[0]!.path).toBe("state");
  });

  it("keeps the stored state in step with take, complete and reopen", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "triaged" });
    await vault.takeTask({ id: "t", takenBy: "w" });
    expect(vault.listTasks().tasks[0]!.state).toBe("in_progress");
    vault.transitionTask({ id: "t", to: "needs_merchant" });
    await vault.completeTask({ id: "t", outcome: "fixed" });
    expect(vault.listTasks({ includeDone: true }).tasks[0]).toMatchObject({ taskStatus: "done", state: "done" });
    vault.reopenTask({ id: "t" });
    expect(vault.listTasks().tasks[0]).toMatchObject({ taskStatus: "open", state: "new" });
    const kinds = vault.taskFeed().events.filter((e) => e.kind === "transition").map((e) => `${e.from}>${e.to}`);
    expect(kinds).toEqual(["triaged>in_progress", "in_progress>needs_merchant", "needs_merchant>done", "done>new"]);
  });

  it("filters list_tasks by state and returns the workflow", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "a", title: "A", body: "b", type: "task" });
    await vault.upsertConcept({
      id: "b",
      title: "B",
      body: "b",
      type: "task",
      state: "triaged",
      relations: { related_to: ["a"] },
    });
    const all = vault.listTasks();
    expect(listTasksOutputSchema.safeParse(all).success).toBe(true);
    expect(all.workflow.states).toHaveLength(6);
    expect(vault.listTasks({ state: "triaged" }).tasks.map((t) => t.id)).toEqual(["b"]);
    expect(vault.listTasks({ state: "new" }).tasks.map((t) => t.id)).toEqual(["a"]);
  });

  it("validates create_task's state and refs, and refuses state on a non-task", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    // Tasks must link to the graph (orphan guard): a domain for the tickets.
    await vault.upsertConcept({ id: "merchant-support", title: "Merchant support", body: "Tickets.", type: "domain" });
    const out = await vault.createTask({ title: "Already working", body: "x", state: "in_progress", domain: "merchant-support" });
    expect(out.ok).toBe(false);
    const ok = await vault.createTask({ title: "Fresh ticket", body: "x", state: "triaged", domain: "merchant-support" });
    expect(ok.ok && ok.task.state).toBe("triaged");
    // upsert_concept creating a task: an open state only.
    await expect(
      vault.upsertConcept({
        id: "late",
        title: "Late",
        body: "b",
        type: "task",
        state: "rejected",
        relations: { part_of: ["merchant-support"] },
      }),
    ).rejects.toThrow(/new task starts in an open state/);
    await expect(
      vault.upsertConcept({
        id: "f",
        title: "F",
        body: "b",
        type: "feature",
        state: "new",
        relations: { part_of: ["merchant-support"] },
      }),
    ).rejects.toThrow(TaskFieldsError);
  });

  it("migrates a v15 vault: tasks read their bucket's first state", async () => {
    const fake = fakeState();
    const first = new VaultDO(fake.state as never, {});
    await fake.ready();
    await first.upsertConcept({ id: "t", title: "T", body: "b", type: "task", taskStatus: "taken" });
    // Back to v15: drop the v16 columns and the recorded version.
    fake.db.exec(`ALTER TABLE concept DROP COLUMN workflow_state`);
    fake.db.exec(`ALTER TABLE concept DROP COLUMN refs_json`);
    fake.db.exec(`UPDATE meta SET value = '15' WHERE key = 'schema_version'`);
    const again = new VaultDO(fake.state as never, {});
    await fake.ready();
    const cols = fake.db.prepare(`PRAGMA table_info(concept)`).all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(["workflow_state", "refs_json"]));
    again.configureTaskWorkflow(TICKETS);
    expect(again.listTasks().tasks[0]!.state).toBe("in_progress");
  });
});
