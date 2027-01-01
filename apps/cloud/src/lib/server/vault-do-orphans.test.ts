/**
 * The orphan guard and "done tasks are hidden" through the REAL VaultDO class
 * over better-sqlite3 (same shim as vault-do-task-guard.test.ts): the
 * create_task link requirement (refusal, auto-link, force), the upsert nudge,
 * orphan counts in stats, the graph payload (orphan flags, done hidden), list
 * reads hiding done tasks, the attach-orphans dream phase and the backfill.
 */
import Database from "better-sqlite3";
import { createTaskConflictSchema, graphResponseSchema, orphanAttachReportSchema, orphanConflictSchema } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { VAULT_ID_HEADER } from "./do-helpers";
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

  it("force does not lift it, nor a link to a pending id; a wiki-link to an existing concept counts", async () => {
    const vault = await seeded();
    expect(await vault.createTask({ title: "Zebra stripes", body: "", force: true })).toMatchObject({
      ok: false,
      conflict: { conflict: "unlinked" },
    });
    expect(await vault.createTask({ title: "Zebra stripes", body: "", domain: "nowhere" })).toMatchObject({
      ok: false,
      conflict: { conflict: "unlinked" },
    });
    expect(await vault.createTask({ title: "Quokka", body: "See [[auth]]." })).toMatchObject({ ok: true, resolution: "created" });
  });
});

describe("orphans: nudge, stats, graph, backfill (VaultDO)", () => {
  it("a new unlinked concept is refused with suggestions, or auto-linked to one clear match", async () => {
    const vault = await seeded();
    const auto = await vault.upsertConcept({ id: "billing-retries", title: "Billing retries", type: "feature", body: "Retry failed charges." });
    expect(auto.autoLinked).toEqual({ id: "billing", relation: "part_of" });
    expect(vault.graph().edges).toContainEqual({ from: "billing-retries", to: "billing", relation: "part_of" });
    const refused = vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." });
    await expect(refused).rejects.toThrow(/"zebra" would be linked to nothing/);
    const err = await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." }).catch((e: Error) => e.message);
    expect(orphanConflictSchema.parse(JSON.parse(String(err).slice(String(err).indexOf("\n") + 1)))).toMatchObject({ conflict: "unlinked" });
    expect(vault.getConcept("zebra").concept).toBeNull();
  });

  it("an edit or delete may not leave a concept linked to nothing; reparentTo re-links the neighbours", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "dunning", title: "Dunning", type: "feature", body: "x", relations: { part_of: ["invoice-pdf"] } });
    // Dropping dunning's only link would orphan it.
    await expect(vault.upsertConcept({ id: "dunning", title: "Dunning", type: "feature", body: "x", relations: {} })).rejects.toThrow(
      /"dunning" linked to nothing/,
    );
    // Deleting invoice-pdf would orphan dunning and the done task that realizes it (done tasks count)…
    expect(() => vault.deleteConcept("invoice-pdf")).toThrow(/would leave "dunning", "ship-invoice-pdfs" linked to nothing/);
    // …unless they are re-parented in the same write.
    expect(vault.deleteConcept("invoice-pdf", { reparentTo: "billing" })).toMatchObject({
      deleted: true,
      reparented: ["dunning", "ship-invoice-pdfs"],
    });
    expect(vault.graph().edges).toContainEqual({ from: "dunning", to: "billing", relation: "related_to" });
    expect(vault.stats().orphans).toBe(0);
  });

  it("a bad reparentTo is the caller's mistake: 400 over the RPC, not a 409", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "dunning", title: "Dunning", type: "feature", body: "x", relations: { part_of: ["invoice-pdf"] } });
    const res = await vault.fetch(
      new Request("https://vault-do/deleteConcept", {
        method: "POST",
        headers: { [VAULT_ID_HEADER]: "v1" },
        body: JSON.stringify({ id: "invoice-pdf", reparentTo: "nope" }),
      }),
    );
    expect(res.status).toBe(400);
    const refused = await vault.fetch(
      new Request("https://vault-do/deleteConcept", {
        method: "POST",
        headers: { [VAULT_ID_HEADER]: "v1" },
        body: JSON.stringify({ id: "invoice-pdf" }),
      }),
    );
    expect(refused.status).toBe(409);
  });

  it("an existing (legacy) orphan can be edited, and warns while it stays unlinked", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." }, { allowOrphan: true });
    const edited = await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Black and white stripes." });
    expect(edited.warning).toContain("linked to nothing");
    const fixed = await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "x", relations: { related_to: ["auth"] } });
    expect(fixed.warning).toBeUndefined();
  });

  it("stats count orphans (a done task linked to the graph is not one)", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." }, { allowOrphan: true });
    const stats = vault.stats();
    expect(stats.orphans).toBe(1);
    expect(stats.orphanIds).toEqual(["zebra"]);
  });

  it("the graph hides done tasks and their edges unless includeDone, and flags orphans", async () => {
    const vault = await seeded();
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." }, { allowOrphan: true });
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
    // Legacy orphans from before the guard.
    await vault.upsertConcept({ id: "billing-retries", title: "Billing retries", type: "feature", body: "Retry failed charges." }, { allowOrphan: true });
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." }, { allowOrphan: true });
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

describe("server-side writers (VaultDO)", () => {
  it("the support inbox: its domain is bootstrapped once past the guard, and every thread's task links to it", async () => {
    const vault = await seeded(); // a non-empty vault with no support domain yet
    expect(await vault.ensureSystemConcept({ id: "support-inbox", title: "Support inbox", type: "domain", body: "x" })).toEqual({
      created: true,
    });
    expect(await vault.ensureSystemConcept({ id: "support-inbox", title: "Support inbox", type: "domain", body: "x" })).toEqual({
      created: false,
    });
    for (const id of ["thread-one", "thread-two", "thread-three"]) {
      await vault.upsertConcept({ id, title: id, type: "task", taskStatus: "open", body: "mail", relations: { part_of: ["support-inbox"] } });
    }
    expect(vault.stats().orphans).toBe(0);
  });
});

describe("create_task re-checks the invariant at commit (VaultDO)", () => {
  it("a link target deleted between the guard's check and the insert refuses the create, writing nothing", async () => {
    const vault = await freshVault();
    await vault.upsertConcept({ id: "auth", title: "Auth", type: "domain", body: "Sign-in." });
    await vault.upsertConcept({ id: "billing", title: "Billing", type: "domain", body: "Money.", relations: { related_to: ["auth"] } });
    // auth keeps a link once billing is gone, so the delete itself is allowed.
    await vault.upsertConcept({ id: "login", title: "Login", type: "feature", body: "x", relations: { part_of: ["auth"] } });
    vault.beforeTaskCommit = async (op) => {
      if (op === "create") vault.deleteConcept("billing");
    };
    const out = await vault.createTask({ title: "Invoice totals wrong", body: "x", domain: "billing" });
    // The usual refusal shape (as at step 4), with fresh suggestions.
    expect(out).toMatchObject({ ok: false, conflict: { conflict: "unlinked", suggestions: expect.any(Array) } });
    expect(vault.getConcept("invoice-totals-wrong").concept).toBeNull();
    expect(vault.stats().orphans).toBe(0);
  });
});

describe("writes are stored the way a note's frontmatter is read (VaultDO)", () => {
  it("trims tags, code areas, product and relation targets, and drops blanks", async () => {
    const vault = await seeded();
    await vault.upsertConcept({
      id: "refunds",
      title: "Refunds",
      type: "feature",
      body: "Money back.",
      product: "  crm ",
      tags: [" money ", "", "  "],
      codeAreas: [" apps/crm/** ", ""],
      relations: { part_of: [" billing ", " "], governs: [] },
    });
    const { concept } = vault.getConcept("refunds");
    expect(concept).toMatchObject({ product: "crm", tags: ["money"], codeAreas: ["apps/crm/**"] });
    expect(concept!.neighbors.map((n) => [n.id, n.relation])).toEqual([["billing", "part_of"]]);
    expect(vault.graph().nodes.filter((n) => n.pending)).toEqual([]);

    await vault.upsertConcept({ id: "refunds", title: "Refunds", body: "Money back.", product: "  " });
    expect(vault.getConcept("refunds").concept!.product).toBeUndefined();
  });

  it("link trims its target and relation, and refuses a blank target", async () => {
    const vault = await seeded();
    expect(await vault.link({ from: "invoice-pdf", to: " auth ", relation: " depends_on " })).toMatchObject({ to: "auth", relation: "depends_on" });
    expect(vault.graph().edges).toContainEqual({ from: "invoice-pdf", to: "auth", relation: "depends_on" });
    await expect(vault.link({ from: "invoice-pdf", to: "  " })).rejects.toThrow(/non-empty/);
  });
});

describe("createType (VaultDO)", () => {
  it("slugifies an accented key like every other id", async () => {
    const vault = await seeded();
    expect(vault.createType({ key: "Café Décision", label: "Café", color: "#123456" }).type.key).toBe("cafe-decision");
  });
});
