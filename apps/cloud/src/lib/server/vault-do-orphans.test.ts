/**
 * The orphan guard and "done tasks are hidden" through the REAL VaultDO class
 * over better-sqlite3 (same shim as vault-do-task-guard.test.ts): the
 * create_task link requirement (refusal, auto-link, force), the upsert nudge,
 * orphan counts in stats, the graph payload (orphan flags, done hidden), list
 * reads hiding done tasks, the attach-orphans dream phase and the backfill.
 */
import Database from "better-sqlite3";
import { createTaskConflictSchema, graphResponseSchema, orphanAttachReportSchema } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { VaultDO } from "./vault-do";

function fakeState() {
  const db = new Database(":memory:");
  let ready: Promise<unknown> = Promise.resolve();
  const sql = {
    exec(query: string, ...binds: unknown[]) {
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
  return { state, ready: () => ready };
}

async function freshVault() {
  const fake = fakeState();
  const vault = new VaultDO(fake.state as never, {} as never);
  await fake.ready();
  return vault;
}

/** A small vault: a billing domain with a feature, an auth domain, and a done task. */
async function seeded() {
  const vault = await freshVault();
  await vault.upsertConcept({ id: "billing", title: "Billing", type: "domain", body: "Invoices and payments." });
  await vault.upsertConcept({ id: "auth", title: "Authentication", type: "domain", body: "Sign-in.", relations: { related_to: ["billing"] } });
  await vault.upsertConcept({
    id: "invoice-pdf",
    title: "Invoice PDF export",
    type: "feature",
    body: "PDF invoices.",
    relations: { part_of: ["billing"] },
  });
  const done = await vault.createTask({ title: "Ship invoice PDFs", body: "x", realizes: ["invoice-pdf"] });
  if (!done.ok || !("task" in done)) throw new Error("seed task");
  await vault.completeTask({ id: done.task.id, outcome: "Shipped." });
  return vault;
}

describe("create_task requires a link (VaultDO)", () => {
  it("refuses an unlinked task with suggestions, writing nothing", async () => {
    const vault = await seeded();
    const out = await vault.createTask({ title: "Billing and authentication audit", body: "Check the sign-in for invoices." });
    if (out.ok || !("conflict" in out)) throw new Error(`expected a refusal, got ${JSON.stringify(out)}`);
    const conflict = createTaskConflictSchema.parse(out.conflict);
    if (conflict.conflict !== "unlinked") throw new Error("expected unlinked");
    expect(conflict.suggestions.map((s) => s.id)).toEqual(expect.arrayContaining(["billing", "auth"]));
    expect(conflict.suggestions.every((s) => s.relation === "part_of" || s.relation === "realizes")).toBe(true);
    expect(vault.getConcept("billing-and-authentication-audit").concept).toBeNull();
  });

  it("auto-links one clear match and reports it", async () => {
    const vault = await seeded();
    const out = await vault.createTask({ title: "Invoice PDF export misses the logo", body: "" });
    expect(out).toMatchObject({ ok: true, resolution: "created", autoLinked: { id: "invoice-pdf", relation: "realizes" } });
    expect(vault.graph().edges).toContainEqual({ from: "invoice-pdf-export-misses-the-logo", to: "invoice-pdf", relation: "realizes" });
  });

  it("force creates it unlinked; a wiki-link to an existing concept counts as a link", async () => {
    const vault = await seeded();
    expect(await vault.createTask({ title: "Zebra stripes", body: "", force: true })).toMatchObject({
      ok: true,
      resolution: "forced",
      unlinked: true,
    });
    expect(await vault.createTask({ title: "Quokka", body: "See [[auth]]." })).toMatchObject({ ok: true, resolution: "created" });
  });
});

describe("orphans: nudge, stats, graph, backfill (VaultDO)", () => {
  it("upsert of an unlinked concept warns with suggestedLinks; a linked one doesn't", async () => {
    const vault = await seeded();
    const lone = await vault.upsertConcept({ id: "billing-retries", title: "Billing retries", type: "feature", body: "Retry failed charges." });
    expect(lone.warning).toContain("linked to nothing");
    expect(lone.suggestedLinks?.[0]).toMatchObject({ id: "billing", relation: "part_of" });
    const linked = await vault.upsertConcept({
      id: "billing-dunning",
      title: "Billing dunning",
      type: "feature",
      body: "x",
      relations: { part_of: ["billing"] },
    });
    expect(linked.warning).toBeUndefined();
  });

  it("stats count orphans (done tasks exempt)", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." });
    const stats = vault.stats();
    expect(stats.orphans).toBe(1);
    expect(stats.orphanIds).toEqual(["zebra"]);
  });

  it("the graph hides done tasks and their edges unless includeDone, and flags orphans", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." });
    const hidden = vault.graph();
    expect(graphResponseSchema.safeParse(hidden).success).toBe(true);
    expect(hidden.nodes.some((n) => n.taskStatus === "done")).toBe(false);
    expect(hidden.edges.some((e) => e.from === "ship-invoice-pdfs" || e.to === "ship-invoice-pdfs")).toBe(false);
    expect(hidden.nodes.some((n) => n.pending)).toBe(false);
    expect(hidden.nodes.filter((n) => n.orphan).map((n) => n.id)).toEqual(["zebra"]);
    const all = vault.graph({ includeDone: true });
    expect(all.nodes.map((n) => n.id)).toContain("ship-invoice-pdfs");
  });

  it("list reads hide done tasks unless asked", async () => {
    const vault = await seeded();
    expect(vault.listTasks().tasks.map((t) => t.id)).toEqual([]);
    expect(vault.listTasks({ includeDone: true }).tasks.map((t) => t.id)).toEqual(["ship-invoice-pdfs"]);
    expect(vault.listTasks({ taskStatus: "done" }).tasks.map((t) => t.id)).toEqual(["ship-invoice-pdfs"]);
    expect(vault.list({ hideDone: true }).concepts.map((c) => c.id)).not.toContain("ship-invoice-pdfs");
    expect(vault.list({ taskStatus: "done" }).concepts.map((c) => c.id)).toEqual(["ship-invoice-pdfs"]);
    const hits = (await vault.search({ query: "invoice", mode: "keyword", hideDone: true })).hits.map((h) => h.id);
    expect(hits).not.toContain("ship-invoice-pdfs");
    expect((await vault.search({ query: "invoice", mode: "keyword" })).hits.map((h) => h.id)).toContain("ship-invoice-pdfs");
  });

  it("context hides done tasks from the expansion but keeps one named in ids", async () => {
    const vault = await seeded();
    const hidden = await vault.context({ ids: ["invoice-pdf"], hideDone: true });
    expect(hidden.included.map((c) => c.id)).not.toContain("ship-invoice-pdfs");
    const named = await vault.context({ ids: ["ship-invoice-pdfs"], hideDone: true });
    expect(named.included.map((c) => c.id)).toContain("ship-invoice-pdfs");
  });

  it("the backfill previews with dryRun, then links clear matches and lists the rest", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "billing-retries", title: "Billing retries", type: "feature", body: "Retry failed charges." });
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." });
    const preview = await vault.attachOrphans({ dryRun: true });
    expect(orphanAttachReportSchema.safeParse(preview).success).toBe(true);
    expect(preview).toMatchObject({ dryRun: true, orphans: 2, linked: [{ from: "billing-retries", to: "billing", relation: "part_of" }] });
    expect(preview.unmatched.map((u) => u.id)).toEqual(["zebra"]);
    expect(vault.stats().orphans).toBe(2);

    const run = await vault.attachOrphans({});
    expect(run.dryRun).toBe(false);
    expect(vault.graph().edges).toContainEqual({ from: "billing-retries", to: "billing", relation: "part_of" });
    expect(vault.stats().orphanIds).toEqual(["zebra"]);
  });
});
