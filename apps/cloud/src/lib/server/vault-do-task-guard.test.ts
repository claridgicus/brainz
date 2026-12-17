/**
 * The create_task guard through the REAL VaultDO class over better-sqlite3
 * (same shim as vault-do-epics.test.ts): exists / similar refusals, the
 * duplicateOf merge (+ reopen), force under a deduped id, and the per-vault
 * settings in meta `task_guard`. No AI binding, so similarity is lexical.
 */
import Database from "better-sqlite3";
import { createTaskConflictSchema } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { VaultDO } from "./vault-do";

function fakeState() {
  const db = new Database(":memory:");
  let ready: Promise<unknown> = Promise.resolve();
  const sql = {
    exec(query: string, ...binds: unknown[]) {
      const stmt = db.prepare(query);
      // Embedding blobs arrive as ArrayBuffers (DO SqlStorage takes them; better-sqlite3 wants a Buffer).
      // Needed now that freshVault seeds a concept, so a vault with AI stores an embedding before its creates.
      const args = binds.map((b) => (b instanceof ArrayBuffer ? Buffer.from(b) : b));
      const rows = stmt.reader ? (stmt.all(...args) as Record<string, unknown>[]) : (stmt.run(...args), []);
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
  return { state, ready: () => ready, db };
}

async function freshVault(env: Record<string, unknown> = {}) {
  const fake = fakeState();
  const vault = new VaultDO(fake.state as never, env as never);
  await fake.ready();
  // Orphan guard: the tasks below file under `domain: "ops"`, which must exist
  // for create_task to link them (SPEC.md "Orphan guard").
  await vault.upsertConcept({ id: "ops", title: "Ops", type: "domain", body: "Operations." });
  return vault;
}

/**
 * Pause the FIRST create_task commit of kind `op` right before its
 * synchronous section (after every await), so a test can run other writes
 * there. Later commits pass straight through.
 */
function pauseFirstCommit(vault: VaultDO, op: "create" | "merge") {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const paused = new Promise<void>((r) => (reached = r));
  let used = false;
  vault.beforeTaskCommit = async (o) => {
    if (o !== op || used) return;
    used = true;
    reached();
    await gate;
  };
  return { paused, release };
}

async function created(vault: VaultDO, req: Parameters<VaultDO["createTask"]>[0]) {
  const out = await vault.createTask(req);
  if (!out.ok) throw new Error(`expected a write, got ${JSON.stringify(out)}`);
  return out;
}

describe("VaultDO.createTask guard", () => {
  it("refuses an existing id and leaves a done task (and its outcome) intact", async () => {
    const vault = await freshVault();
    const first = await created(vault, { domain: "ops", title: "Ship the board", body: "Build it." });
    expect(first.resolution).toBe("created");
    await vault.completeTask({ id: first.task.id, outcome: "Shipped." });

    const again = await vault.createTask({ domain: "ops", title: "Ship the board", body: "Different body." });
    expect(again.ok).toBe(false);
    if (again.ok || !("conflict" in again)) throw new Error("expected a conflict");
    expect(createTaskConflictSchema.parse(again.conflict)).toMatchObject({
      conflict: "exists",
      existing: { id: "ship-the-board", type: "task", taskStatus: "done" },
    });
    expect(again.conflict.error).toContain('duplicateOf: "ship-the-board"');
    const kept = vault.getConcept("ship-the-board").concept!;
    expect(kept.taskStatus).toBe("done");
    expect(kept.body).toContain("## Outcome");
    expect(kept.body).not.toContain("Different body.");
  });

  it("an existing non-task id is refused too (create_task never overwrites any concept)", async () => {
    const vault = await freshVault();
    await vault.upsertConcept({ id: "billing", title: "Billing", type: "domain", body: "The domain.", relations: { related_to: ["ops"] } });
    const out = await vault.createTask({ domain: "ops", title: "Billing", body: "x" });
    if (out.ok || !("conflict" in out)) throw new Error("expected a conflict");
    expect(out.conflict).toMatchObject({ conflict: "exists", existing: { id: "billing", type: "domain" } });
    expect(vault.getConcept("billing").concept!.type).toBe("domain");
  });

  it("refuses a similar task with candidates; features only ride along as context", async () => {
    const vault = await freshVault();
    await vault.upsertConcept({
      id: "invoice-webhooks",
      title: "Stripe invoice webhook retries",
      type: "feature",
      body: "Retries for the Stripe invoice webhook.",
      relations: { part_of: ["ops"] },
    });
    const first = await created(vault, {
      title: "Stripe invoice webhook retries create duplicate invoices",
      body: "Each retry of the Stripe invoice webhook creates a duplicate invoice.",
    });
    const out = await vault.createTask({
      title: "Duplicate invoices from Stripe invoice webhook retries",
      body: "Stripe invoice webhook retries create duplicate invoices.",
    });
    if (out.ok || !("conflict" in out)) throw new Error("expected a conflict");
    const conflict = createTaskConflictSchema.parse(out.conflict);
    if (conflict.conflict !== "similar") throw new Error("expected similar");
    expect(conflict.candidates.map((c) => c.id)).toEqual([first.task.id]);
    expect(conflict.candidates[0]).toMatchObject({ taskStatus: "open", basis: "lexical" });
    expect(conflict.candidates[0].score).toBeGreaterThanOrEqual(0.7);
    expect(conflict.context.map((c) => c.id)).toContain("invoice-webhooks");
  });

  it("a task's own link targets and similar features never cause a refusal", async () => {
    const vault = await freshVault();
    await vault.upsertConcept({ id: "pay-button", title: "Pay button checkout", type: "feature", body: "A pay button.", relations: { part_of: ["ops"] } });
    const out = await created(vault, {
      title: "Build the pay button checkout",
      body: "Build the pay button.",
      realizes: ["pay-button"],
    });
    expect(out.resolution).toBe("created");
  });

  it("force creates under a deduped id, related_to the conflicts", async () => {
    const vault = await freshVault();
    await created(vault, { domain: "ops", title: "Rotate the signing secret", body: "Rotate it." });
    const out = await created(vault, { domain: "ops", title: "Rotate the signing secret", body: "Again.", force: true });
    expect(out).toMatchObject({ resolution: "forced", relatedTo: ["rotate-the-signing-secret"] });
    expect(out.task.id).toBe("rotate-the-signing-secret-2");
    const third = await created(vault, { domain: "ops", title: "Rotate the signing secret", body: "Third.", force: true });
    expect(third.task.id).toBe("rotate-the-signing-secret-3");
    const neighbors = vault.getConcept("rotate-the-signing-secret-2").concept!.neighbors;
    expect(neighbors).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "rotate-the-signing-secret", relation: "related_to" })]),
    );
    expect(vault.getConcept("rotate-the-signing-secret").concept!.body).toBe("Rotate it.\n");
  });

  it("duplicateOf appends an Also reported section, merges tags/codeAreas/relations, reopens only on request", async () => {
    const vault = await freshVault();
    await vault.upsertConcept({ id: "graph", title: "Graph", type: "domain", body: "", relations: { related_to: ["ops"] } });
    await vault.upsertConcept({ id: "graph-polish", title: "Graph polish", type: "epic", body: "", relations: { part_of: ["graph"] } });
    const first = await created(vault, {
      title: "Graph zoom resets",
      body: "Zoom resets on refresh.",
      tags: ["area-ui"],
      codeAreas: ["src/graph.ts"],
      domain: "graph",
    });
    await vault.takeTask({ id: first.task.id, takenBy: "w1" });
    await vault.completeTask({ id: first.task.id, outcome: "Fixed." });
    const merged = await created(vault, {
      title: "Zoom jumps after refresh",
      body: "Seen again on Safari.",
      tags: ["area-ui", "safari"],
      codeAreas: ["src/zoom.ts"],
      epic: "graph-polish",
      duplicateOf: first.task.id,
    });
    expect(merged).toMatchObject({ resolution: "merged", reopened: false });
    expect(merged.task).toMatchObject({ id: "graph-zoom-resets", taskStatus: "done", tags: ["area-ui", "safari"] });
    expect(merged.task.codeAreas).toEqual(["src/graph.ts", "src/zoom.ts"]);
    expect(merged.task.body).toMatch(
      /## Outcome\n\nFixed\.\n\n## Also reported \(\d{4}-\d{2}-\d{2}\)\n\n\*\*Zoom jumps after refresh\*\*\n\nSeen again on Safari\.\n$/,
    );
    const partOf = vault
      .getConcept(first.task.id)
      .concept!.neighbors.filter((n) => n.relation === "part_of" && n.direction === "out")
      .map((n) => n.id);
    expect(partOf.sort()).toEqual(["graph", "graph-polish"]);

    const reopened = await created(vault, {
      title: "Zoom again",
      body: "Third report.",
      duplicateOf: first.task.id,
      reopen: true,
    });
    expect(reopened).toMatchObject({ resolution: "merged", reopened: true });
    expect(reopened.task.taskStatus).toBe("open");
    expect(reopened.task.takenBy).toBeUndefined();
    expect(reopened.task.doneAt).toBeUndefined();

    // reopen on an open task is a no-op.
    const noop = await created(vault, { domain: "ops", title: "Zoom 4", body: "x", duplicateOf: first.task.id, reopen: true });
    expect(noop.reopened).toBe(false);
  });

  it("duplicateOf a missing id or a non-task is invalid", async () => {
    const vault = await freshVault();
    await vault.upsertConcept({ id: "auth", title: "Auth", type: "domain", body: "", relations: { related_to: ["ops"] } });
    expect(await vault.createTask({ domain: "ops", title: "x", body: "", duplicateOf: "nope" })).toMatchObject({
      ok: false,
      status: 404,
      invalid: 'no task with id "nope"',
    });
    expect(await vault.createTask({ domain: "ops", title: "x", body: "", duplicateOf: "auth" })).toMatchObject({ ok: false, status: 400 });
  });

  it("other concepts that share the words can't crowd the duplicate task out of the search window", async () => {
    const vault = await freshVault();
    // 30 short notes rank above the task (its long body lowers its keyword score).
    for (let i = 0; i < 30; i++) {
      await vault.upsertConcept({ id: `note-${i}`, title: "Invoice retry drops events", body: "", type: "concept", relations: { part_of: ["ops"] } });
    }
    await vault.upsertConcept({
      id: "invoice-retry-drops-events",
      title: "Invoice retry drops events",
      body: "lorem ".repeat(300),
      type: "task",
      relations: { part_of: ["ops"] },
    });
    const out = await vault.createTask({ domain: "ops", title: "Invoice retry drops events on replay", body: "lorem" });
    if (out.ok || !("conflict" in out)) throw new Error(`expected similar, got ${JSON.stringify(out)}`);
    expect(createTaskConflictSchema.parse(out.conflict)).toMatchObject({
      conflict: "similar",
      candidates: [{ id: "invoice-retry-drops-events" }],
    });
  });

  it("per-vault settings: similarity can be turned off and thresholds are clamped", async () => {
    const vault = await freshVault();
    expect(vault.taskGuardSettings()).toEqual({
      similarity: true,
      lexicalThreshold: 0.7,
      semanticThreshold: 0.9,
      autoLinkThreshold: 0.75,
      autoLinkMargin: 0.15,
    });
    await created(vault, { domain: "ops", title: "Export contacts to CSV", body: "CSV export." });
    const near = { domain: "ops", title: "Export contacts to CSV files", body: "CSV export of contacts." };
    expect((await vault.createTask(near)).ok).toBe(false);
    expect(vault.configureTaskGuard({ similarity: false })).toMatchObject({ similarity: false });
    expect((await vault.createTask(near)).ok).toBe(true);
    // The exists check stays on.
    expect((await vault.createTask(near)).ok).toBe(false);
    expect(vault.configureTaskGuard({ lexicalThreshold: 0.01, semanticThreshold: 5 })).toEqual({
      similarity: false,
      lexicalThreshold: 0.3,
      semanticThreshold: 1,
      autoLinkThreshold: 0.75,
      autoLinkMargin: 0.15,
    });
  });
});

describe("VaultDO.createTask commits never act on a stale read (paused commits)", () => {
  it("an id claimed while a create is paused at commit gets the structured exists refusal", async () => {
    const vault = await freshVault();
    vault.configureTaskGuard({ similarity: false });
    const p = pauseFirstCommit(vault, "create");
    const first = vault.createTask({ domain: "ops", title: "Rotate keys", body: "first body" });
    await p.paused;
    // Another writer (upsert_concept, not queued behind creates) takes the id.
    await vault.upsertConcept({ id: "rotate-keys", title: "Rotate keys", body: "second body", type: "task", relations: { part_of: ["ops"] } });
    p.release();
    const lost = await first;
    if (lost.ok || !("conflict" in lost)) throw new Error(`expected exists, got ${JSON.stringify(lost)}`);
    expect(createTaskConflictSchema.parse(lost.conflict)).toMatchObject({
      conflict: "exists",
      existing: { id: "rotate-keys", taskStatus: "open" },
    });
    expect(vault.getConcept("rotate-keys").concept!.body).toBe("second body\n");
  });

  it("a forced create picks its suffix at commit: one claimed meanwhile is skipped; both bodies survive", async () => {
    const vault = await freshVault();
    await created(vault, { domain: "ops", title: "Rotate keys", body: "original" });
    const p = pauseFirstCommit(vault, "create");
    const a = vault.createTask({ domain: "ops", title: "Rotate keys", body: "forced A", force: true });
    await p.paused;
    await vault.upsertConcept({ id: "rotate-keys-2", title: "Rotate keys 2", body: "written B", type: "task", relations: { part_of: ["ops"] } });
    p.release();
    const aDone = await a;
    if (!aDone.ok || !("task" in aDone)) throw new Error("expected a write");
    expect(aDone.task.id).toBe("rotate-keys-3");
    expect(vault.getConcept("rotate-keys-3").concept!.body).toBe("forced A\n");
    expect(vault.getConcept("rotate-keys-2").concept!.body).toBe("written B\n");
    expect(vault.getConcept("rotate-keys").concept!.body).toBe("original\n");
  });

  it("near-duplicates with different slugs sent at once: the second is refused similar, like in turn", async () => {
    const vault = await freshVault();
    const p = pauseFirstCommit(vault, "create");
    const a = vault.createTask({ domain: "ops", title: "Invoice retry drops events", body: "" });
    await p.paused;
    // Sent while the first is between its similarity check and its commit.
    const b = vault.createTask({ domain: "ops", title: "Invoice retry drops events on replay", body: "" });
    await new Promise((r) => setTimeout(r, 0));
    p.release();
    expect(await a).toMatchObject({ ok: true, resolution: "created", task: { id: "invoice-retry-drops-events" } });
    const second = await b;
    if (second.ok || !("conflict" in second)) throw new Error(`expected similar, got ${JSON.stringify(second)}`);
    expect(createTaskConflictSchema.parse(second.conflict)).toMatchObject({
      conflict: "similar",
      candidates: [{ id: "invoice-retry-drops-events" }],
    });
    expect(vault.getConcept("invoice-retry-drops-events-on-replay").concept).toBeNull();
  });

  it("two concurrent duplicateOf merges keep both Also reported sections", async () => {
    const vault = await freshVault();
    await created(vault, { domain: "ops", title: "Graph zoom resets", body: "Original.", tags: ["a"] });
    const p = pauseFirstCommit(vault, "merge");
    const a = vault.createTask({ domain: "ops", title: "Report A", body: "From A.", tags: ["b"], duplicateOf: "graph-zoom-resets" });
    await p.paused;
    await created(vault, { domain: "ops", title: "Report B", body: "From B.", tags: ["c"], duplicateOf: "graph-zoom-resets" });
    p.release();
    expect(await a).toMatchObject({ ok: true, resolution: "merged" });
    const kept = vault.getConcept("graph-zoom-resets").concept!;
    expect(kept.body).toContain("**Report A**\n\nFrom A.");
    expect(kept.body).toContain("**Report B**\n\nFrom B.");
    expect(kept.body.indexOf("Original.")).toBe(0);
    expect([...kept.tags].sort()).toEqual(["a", "b", "c"]);
  });

  it("reopen is decided at commit: a task another worker took meanwhile stays taken", async () => {
    const vault = await freshVault();
    const t = await created(vault, { domain: "ops", title: "Flaky deploy", body: "x" });
    await vault.completeTask({ id: t.task.id, outcome: "Fixed." });
    const p = pauseFirstCommit(vault, "merge");
    const merge = vault.createTask({ domain: "ops", title: "Deploy flaked again", body: "y", duplicateOf: t.task.id, reopen: true });
    await p.paused;
    vault.reopenTask({ id: t.task.id });
    await vault.takeTask({ id: t.task.id, takenBy: "alice" });
    p.release();
    expect(await merge).toMatchObject({ ok: true, resolution: "merged", reopened: false });
    const now = vault.getConcept(t.task.id).concept!;
    expect(now).toMatchObject({ taskStatus: "taken", takenBy: "alice" });
    expect(now.body).toContain("**Deploy flaked again**");
  });

  it("creates queue per vault: the second starts its checks only after the first is stored and embedded", async () => {
    const calls: string[] = [];
    let releaseEmbed!: () => void;
    const embedGate = new Promise<void>((r) => (releaseEmbed = r));
    let firstQuery = true;
    const vault = await freshVault({
      AI: {
        run: async (_model: string, opts: { text: string[] }) => {
          calls.push(opts.text[0]);
          // Hold the first create's query embed while a second create is sent.
          if (firstQuery && opts.text[0].startsWith("Invoice retry")) {
            firstQuery = false;
            await embedGate;
          }
          // Distinct directions per subject, so B isn't semantically A.
          const t = opts.text[0];
          return { data: [t.startsWith("Invoice") ? [1, 0, 0] : t.startsWith("Contact") ? [0, 1, 0] : [0, 0, 1]] };
        },
      },
    });
    calls.length = 0; // the fixture's own embeds
    const a = vault.createTask({ domain: "ops", title: "Invoice retry drops events", body: "A" });
    await new Promise((r) => setTimeout(r, 0));
    const b = vault.createTask({ domain: "ops", title: "Contact export misses rows", body: "B" });
    await new Promise((r) => setTimeout(r, 0));
    // B waits in the queue: nothing of it ran while A is held.
    expect(calls).toEqual(["Invoice retry drops events\nA"]);
    releaseEmbed();
    const [outA, outB] = await Promise.all([a, b]);
    expect(outA).toMatchObject({ ok: true, resolution: "created" });
    expect(outB).toMatchObject({ ok: true, resolution: "created" });
    // A embedded its query once (request-local memo across both searches),
    // and stored its vector before B's first call.
    expect(calls.filter((c) => c === "Invoice retry drops events\nA")).toHaveLength(1);
    const stored = calls.indexOf("Invoice retry drops events\n\nA\n");
    expect(stored).toBe(1);
    expect(calls.slice(2).every((c) => c.startsWith("Contact export misses rows"))).toBe(true);
  });
});
