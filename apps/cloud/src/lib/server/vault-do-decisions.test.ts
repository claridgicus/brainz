/**
 * Decision flow (SPEC.md "Decision flow") through the REAL VaultDO class over
 * better-sqlite3 (the shim of vault-do-task-feed.test.ts): inherited
 * decisions on take_task / get_concept / get_context / list_tasks, the
 * "new since" mark and ack_decisions, fan-out feed events with `via`, the
 * write-path nudges, and the v13 → v14 migration. Results parse against the
 * contracts.
 */
import Database from "better-sqlite3";
import {
  ackDecisionsOutputSchema,
  getMcpTool,
  listTasksOutputSchema,
  taskDecisionsResponseSchema,
  taskFeedResultSchema,
} from "@brainz/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultDO } from "./vault-do";

function fakeState(db = new Database(":memory:")) {
  let ready: Promise<unknown> = Promise.resolve();
  const sql = {
    exec(query: string, ...raw: unknown[]) {
      const binds = raw.map((b) => (b instanceof ArrayBuffer ? Buffer.from(b) : b));
      const stmt = db.prepare(query);
      const rows = stmt.reader ? (stmt.all(...binds) as Record<string, unknown>[]) : (stmt.run(...binds), []);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0];
        },
      };
    },
  };
  const state = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        return db.transaction(fn)();
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      deleteAll: async () => {},
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  return { state, ready: () => ready, db };
}

async function freshVault(db?: Database.Database) {
  const fake = fakeState(db);
  const vault = new VaultDO(fake.state as never, {});
  await fake.ready();
  return { vault, db: fake.db };
}

/** Wall clock under test control (Date only; promises and crypto run as usual). */
let clock = Date.parse("2026-12-01T00:00:00.000Z");
const tick = (ms = 60_000) => {
  clock += ms;
  vi.setSystemTime(clock);
};
beforeEach(() => {
  clock = Date.parse("2026-12-01T00:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
});
afterEach(() => {
  vi.useRealTimers();
});

/** domain ← epic ← feature ← task, with one decision on each level. */
async function seeded() {
  const v = await freshVault();
  const { vault } = v;
  await vault.upsertConcept({ id: "dom", title: "Billing", body: "Money.", type: "domain" });
  await vault.upsertConcept({ id: "ep", title: "Invoices epic", body: "x", type: "epic", relations: { part_of: ["dom"] } });
  await vault.upsertConcept({ id: "feat", title: "Retry", body: "x", type: "feature", relations: { part_of: ["ep"] } });
  await vault.upsertConcept({ id: "t1", title: "Fix retry", body: "x", type: "task", relations: { part_of: ["feat"] } });
  await vault.upsertConcept({ id: "t2", title: "Other in epic", body: "x", type: "task", relations: { part_of: ["ep"] } });
  await vault.upsertConcept({ id: "t3", title: "Done in epic", body: "x", type: "task", taskStatus: "done", relations: { part_of: ["ep"] } });
  tick();
  await vault.upsertConcept({ id: "d-dom", title: "Cents only", body: "x", type: "constraint", relations: { governs: ["dom"] } });
  tick();
  await vault.upsertConcept({ id: "d-ep", title: "Use queue", body: "Decided in [[ep]].", type: "decision" });
  tick();
  return v;
}

describe("VaultDO decision flow: inherited decisions", () => {
  it("take_task lists decisions from the task and its ancestors, newest first, and briefs them", async () => {
    const { vault } = await seeded();
    const taken = await vault.takeTask({ id: "t1", takenBy: "w" });
    expect(getMcpTool("take_task").outputSchema.safeParse(taken).success).toBe(true);
    expect(taken.decisions.map((d) => [d.id, d.from, d.depth])).toEqual([
      ["d-ep", "ep", 2],
      ["d-dom", "dom", 3],
    ]);
    expect(taken.decisionsTotal).toBe(2);
    // A first take has no previous mark: nothing is "new since".
    expect(taken.decisionsSince).toEqual([]);
    expect(taken.context.markdown.startsWith("## Decisions (inherited)")).toBe(true);
    expect(taken.context.markdown).toContain("Use queue (`d-ep`, decision");
    expect(taken.context.markdown).toContain("via Invoices epic (`ep`, references)");
  });

  it("get_concept on a task carries decisions only when asked; other concepts never", async () => {
    const { vault } = await seeded();
    const plain = vault.getConcept("t1").concept!;
    expect(plain.decisions).toBeUndefined();
    const withDecisions = vault.getConcept("t1", { decisions: true }).concept!;
    expect(withDecisions.decisions?.map((d) => d.id)).toEqual(["d-ep", "d-dom"]);
    expect(vault.getConcept("feat", { decisions: true }).concept!.decisions).toBeUndefined();
  });

  it("folds a superseded decision under its successor", async () => {
    const { vault } = await seeded();
    await vault.upsertConcept({ id: "d-ep2", title: "Use queue v2", body: "x", type: "decision", relations: { supersedes: ["d-ep"] } });
    const d = vault.taskDecisions({ id: "t1" });
    expect(taskDecisionsResponseSchema.safeParse(d).success).toBe(true);
    expect(d.decisions.map((x) => x.id)).toEqual(["d-ep2", "d-dom"]);
    expect(d.decisions[0]).toMatchObject({ from: "ep", supersedes: ["d-ep"] });
  });

  it("get_context adds a Decisions section for a task passed by id", async () => {
    const { vault } = await seeded();
    const bundle = await vault.context({ ids: ["t1"], depth: 0 });
    expect(bundle.markdown.startsWith("## Decisions (inherited)")).toBe(true);
    const two = await vault.context({ ids: ["t1", "t2"], depth: 0 });
    expect(two.markdown).toContain("## Decisions for Fix retry (t1)");
    expect(two.markdown).toContain("## Decisions for Other in epic (t2)");
    const none = await vault.context({ ids: ["feat"], depth: 0 });
    expect(none.markdown).not.toContain("Decisions");
  });

  it("taskDecisions refuses unknown ids and non-tasks", async () => {
    const { vault } = await seeded();
    expect(() => vault.taskDecisions({ id: "ghost" })).toThrow(/no task/);
    expect(() => vault.taskDecisions({ id: "feat" })).toThrow(/not a task/);
    expect(() => vault.ackDecisions({ id: "feat" })).toThrow(/not a task/);
  });
});

describe("VaultDO decision flow: new since, ack, fan-out", () => {
  it("a decision written into the scope after the take is new, reaches every live task with `via`, and ack clears it", async () => {
    const { vault } = await seeded();
    await vault.takeTask({ id: "t1", takenBy: "w" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    tick();
    await vault.upsertConcept({ id: "d-feat", title: "Cap retries at 3", body: "x", type: "decision", relations: { governs: ["ep"] } });

    const feed = vault.taskFeed({ since: head });
    expect(taskFeedResultSchema.safeParse(feed).success).toBe(true);
    // Open and taken tasks in the epic's closure; never the done one.
    expect(feed.events.map((e) => [e.task, e.kind, e.change, e.via])).toEqual([
      ["t1", "decision", "created", "ep"],
      ["t2", "decision", "created", "ep"],
    ]);

    const read = vault.getConcept("t1", { decisions: true }).concept!;
    expect(read.decisionsSince).toEqual(["d-feat"]);
    expect(read.decisions?.find((d) => d.id === "d-feat")?.new).toBe(true);

    const listed = vault.listTasks();
    expect(listTasksOutputSchema.safeParse(listed).success).toBe(true);
    const t1 = listed.tasks.find((t) => t.id === "t1")!;
    expect(t1).toMatchObject({ decisionCount: 3, newDecisionCount: 1 });
    // t2 is open and never acked: no mark, so nothing counts as new.
    expect(listed.tasks.find((t) => t.id === "t2")).toMatchObject({ decisionCount: 3 });
    expect(listed.tasks.find((t) => t.id === "t2")!.newDecisionCount).toBeUndefined();

    tick();
    const ack = vault.ackDecisions({ id: "t1", by: "w" });
    expect(ackDecisionsOutputSchema.safeParse(ack).success).toBe(true);
    expect(ack.acked).toEqual(["d-feat"]);
    const after = vault.getConcept("t1", { decisions: true }).concept!;
    expect(after.decisionsSince).toEqual([]);
    expect(after.decisionsAckedAt).toBe(ack.ackedAt);
    expect(vault.listTasks().tasks.find((t) => t.id === "t1")!.newDecisionCount).toBeUndefined();
  });

  it("an old decision linked from the scope's side after the take is new through its delivery", async () => {
    const { vault } = await seeded();
    // Orphan guard: d-old needs an edge, but none into t1's scope (t3 is a done sibling, not an ancestor).
    await vault.upsertConcept({ id: "d-old", title: "Old rule", body: "x", type: "decision", relations: { related_to: ["t3"] } });
    tick();
    await vault.takeTask({ id: "t1", takenBy: "w" });
    tick();
    const head = vault.taskFeed({ since: "now" }).cursor;
    await vault.link({ from: "feat", to: "d-old", relation: "governed_by" });
    expect(vault.taskFeed({ since: head }).events.map((e) => [e.task, e.change, e.via])).toEqual([["t1", "linked", "feat"]]);
    expect(vault.getConcept("t1", { decisions: true }).concept!.decisionsSince).toEqual(["d-old"]);
  });

  it("editing a decision reaches tasks in scope as `edited`; a directly linked task is not told twice", async () => {
    const { vault } = await seeded();
    await vault.upsertConcept({ id: "t2", title: "Other in epic", body: "x", type: "task", relations: { part_of: ["ep"], governed_by: ["d-ep"] } });
    const head = vault.taskFeed({ since: "now" }).cursor;
    tick();
    await vault.upsertConcept({ id: "d-ep", title: "Use queue", body: "Decided in [[ep]]. Now with DLQ.", type: "decision" });
    const events = vault.taskFeed({ since: head }).events.filter((e) => e.kind === "decision");
    expect(events.map((e) => [e.task, e.change, e.via ?? null])).toEqual([
      ["t2", "edited", null],
      ["t1", "edited", "ep"],
    ]);
  });

  it("re-taking after a release measures new decisions from the previous ack", async () => {
    const { vault } = await seeded();
    await vault.takeTask({ id: "t2", takenBy: "a" });
    tick();
    vault.ackDecisions({ id: "t2", by: "a" });
    await vault.upsertConcept({ id: "t2", title: "Other in epic", body: "x", type: "task", taskStatus: "open", relations: { part_of: ["ep"] } });
    tick();
    await vault.upsertConcept({ id: "d-new", title: "New rule", body: "x", type: "decision", relations: { governs: ["dom"] } });
    tick();
    const retaken = await vault.takeTask({ id: "t2", takenBy: "b" });
    expect(retaken.decisionsSince).toEqual(["d-new"]);
    expect(retaken.context.markdown).toContain("**NEW**");
  });

  it("an old decision linked late is new even when the task inherits more than the cap", async () => {
    const { vault } = await seeded();
    // Orphan guard: d-old needs an edge, but none into t1's scope (t3 is a done sibling, not an ancestor).
    await vault.upsertConcept({ id: "d-old", title: "Old rule", body: "x", type: "decision", relations: { related_to: ["t3"] } });
    for (let i = 0; i < 35; i++) {
      tick();
      await vault.upsertConcept({ id: `d${i}`, title: `Rule ${i}`, body: "x", type: "decision", relations: { governs: ["feat"] } });
    }
    tick();
    await vault.takeTask({ id: "t1", takenBy: "w" });
    tick();
    await vault.link({ from: "ep", to: "d-old", relation: "governed_by" });
    const read = vault.getConcept("t1", { decisions: true }).concept!;
    expect(read.decisionsTotal).toBe(38);
    expect(read.decisions).toHaveLength(30);
    expect(read.decisionsSince).toEqual(["d-old"]);
    expect(read.decisions!.find((d) => d.id === "d-old")?.new).toBe(true);
    expect(vault.listTasks().tasks.find((t) => t.id === "t1")).toMatchObject({ newDecisionCount: 1 });
    expect(vault.ackDecisions({ id: "t1" }).acked).toEqual(["d-old"]);
  });

  it("get_context counts the Decisions section against the token budget", async () => {
    const { vault } = await seeded();
    for (let i = 0; i < 30; i++) {
      await vault.upsertConcept({ id: `d${i}`, title: `A long decision title number ${i}`, body: "x", type: "decision", relations: { governs: ["feat"] } });
    }
    const bundle = await vault.context({ ids: ["t1", "feat", "ep", "dom"], depth: 1, tokenBudget: 300 });
    expect(bundle.approxTokens).toBeLessThanOrEqual(300);
    expect(bundle.truncated).toBe(true);
    expect(bundle.markdown.startsWith("## Decisions (inherited)")).toBe(true);
    const taken = await vault.takeTask({ id: "t1", takenBy: "w" });
    expect(taken.context.approxTokens).toBeLessThanOrEqual(4000);
  });

  it("deleting a task drops its ack", async () => {
    const { vault, db } = await seeded();
    await vault.takeTask({ id: "t1", takenBy: "w" });
    vault.ackDecisions({ id: "t1" });
    vault.deleteConcept("t1");
    expect(db.prepare("SELECT COUNT(*) AS n FROM decision_ack").get()).toEqual({ n: 0 });
  });
});

describe("VaultDO decision flow: write-path nudges", () => {
  it("upsert of a decision linked to nothing warns with likely scopes; a linked one does not", async () => {
    const { vault } = await seeded();
    // A NEW unlinked decision is refused by the orphan guard, so the nudge is for a
    // pre-existing (legacy) orphan being edited: seed it with allowOrphan, then edit it.
    await vault.upsertConcept(
      { id: "d-lone", title: "Retry invoices nightly", body: "Retry invoices.", type: "decision" },
      { allowOrphan: true },
    );
    const lone = await vault.upsertConcept({ id: "d-lone", title: "Retry invoices nightly", body: "Retry invoices.", type: "decision" });
    expect(lone.warning).toMatch(/d-lone is a decision linked to nothing/);
    expect(Array.isArray(lone.suggestedScopes)).toBe(true);
    const linked = await vault.upsertConcept({ id: "d-lone", title: "Retry invoices nightly", body: "See [[feat]].", type: "decision" });
    expect(linked.warning).toBeUndefined();
    // A plain concept linked to nothing gets the orphan nudge instead (SPEC.md "Orphan guard").
    await vault.upsertConcept({ id: "n", title: "Note", body: "x" }, { allowOrphan: true }); // legacy orphan
    const note = await vault.upsertConcept({ id: "n", title: "Note", body: "x" });
    expect(note.warning).toMatch(/n is a concept linked to nothing in the graph/);
    expect(note.suggestedScopes).toBeUndefined();
    expect(Array.isArray(note.suggestedLinks)).toBe(true);
  });

  it("complete_task with a decision-like outcome suggests the task's ancestors", async () => {
    const { vault } = await seeded();
    await vault.takeTask({ id: "t1", takenBy: "w" });
    const done = await vault.completeTask({ id: "t1", outcome: "James chose the queue approach." });
    expect(getMcpTool("complete_task").outputSchema.safeParse(done).success).toBe(true);
    expect(done.warning).toMatch(/reads like a decision/);
    expect(done.suggestedScopes?.map((s) => s.id)).toEqual(["feat", "ep", "dom"]);
    await vault.takeTask({ id: "t2", takenBy: "w" });
    const plain = await vault.completeTask({ id: "t2", outcome: "Landed as abc123." });
    expect(plain.warning).toBeUndefined();
  });
});

describe("VaultDO decision flow: migration", () => {
  it("migrates a v13 vault by adding the ack table", async () => {
    const { db } = await seeded();
    db.exec("DROP TABLE decision_ack");
    db.prepare("UPDATE meta SET value = '13' WHERE key = 'schema_version'").run();
    const { vault } = await freshVault(db);
    await vault.takeTask({ id: "t1", takenBy: "w" });
    expect(vault.ackDecisions({ id: "t1" }).task).toBe("t1");
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({ value: "16" });
  });
});
