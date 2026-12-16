/**
 * The orphan guard and "done tasks are hidden" on the local store (core
 * Vault): the create_task link requirement, the upsert nudge, orphan counts,
 * the backfill (attachOrphans), the attach-orphans dream phase without an
 * LLM, and list/search/context hiding done tasks.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vault } from "../src/index.js";

const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function seeded(): Promise<Vault> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-orphans-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  await vault.upsertConcept({ id: "billing", title: "Billing", type: "domain", body: "Invoices and payments." });
  await vault.upsertConcept({
    id: "invoice-pdf",
    title: "Invoice PDF export",
    type: "feature",
    body: "PDF invoices.",
    relations: { part_of: ["billing"] },
  });
  const done = await vault.createTask({ title: "Ship invoice PDFs", body: "x", realizes: ["invoice-pdf"] });
  if (!done.ok || !("task" in done)) throw new Error("seed task");
  await vault.upsertConcept({
    id: done.task.id,
    title: done.task.title,
    body: "x\n\n## Outcome\n\nShipped.\n",
    type: "task",
    taskStatus: "done",
    doneAt: "2026-12-01T00:00:00.000Z",
    relations: { realizes: ["invoice-pdf"] },
  });
  return vault;
}

describe("local orphan guard", () => {
  it("create_task: refuses an unlinked task (even with force), auto-links a clear match, allowOrphan creates it unlinked", async () => {
    const vault = await seeded();
    const refused = await vault.createTask({ title: "Zebra stripes", body: "" });
    expect(refused).toMatchObject({ ok: false, conflict: { conflict: "unlinked", suggestions: [] } });
    expect(await vault.createTask({ title: "Invoice PDF export misses the logo", body: "" })).toMatchObject({
      ok: true,
      autoLinked: { id: "invoice-pdf", relation: "realizes" },
    });
    expect(await vault.createTask({ title: "Zebra stripes", body: "", force: true })).toMatchObject({
      ok: false,
      conflict: { conflict: "unlinked" },
    });
    expect(await vault.createTask({ title: "Zebra stripes", body: "" }, { allowOrphan: true })).toMatchObject({
      ok: true,
      resolution: "created",
      unlinked: true,
    });
  });

  it("upsert nudge, stats and the backfill", async () => {
    const vault = await seeded();
    // Legacy orphans (written before the guard): allowOrphan is the admin escape.
    const saved = await vault.upsertConcept(
      { id: "billing-retries", title: "Billing retries", type: "feature", body: "Retry failed charges." },
      { allowOrphan: true },
    );
    const nudge = await vault.unlinkedDecisionNudge(saved);
    expect(nudge.warning).toContain("linked to nothing");
    expect(nudge.suggestedLinks?.[0]).toMatchObject({ id: "billing", relation: "part_of" });
    await vault.upsertConcept({ id: "zebra", title: "Zebra", type: "glossary", body: "Stripes." }, { allowOrphan: true });
    expect(vault.stats()).toMatchObject({ orphans: 2, orphanIds: ["billing-retries", "zebra"] });

    const preview = await vault.attachOrphans({ dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, orphans: 2, linked: [{ from: "billing-retries", to: "billing" }] });
    expect(vault.stats().orphans).toBe(2);
    const run = await vault.attachOrphans();
    expect(run.unmatched.map((u) => u.id)).toEqual(["zebra"]);
    expect(vault.edges()).toContainEqual({ from: "billing-retries", to: "billing", relation: "part_of" });
    expect(vault.stats().orphanIds).toEqual(["zebra"]);
  });

  it("dreaming attaches a clear orphan without an LLM", async () => {
    const vault = await seeded();
    // A legacy orphan (written before the guard).
    await vault.upsertConcept(
      { id: "billing-retries", title: "Billing retries", type: "feature", body: "Retry failed charges." },
      { allowOrphan: true },
    );
    const out = await vault.dream({ llm: null });
    expect(out.status).toBe("done");
    expect(out.entry?.deep.attached).toBe(1);
    expect(vault.edges()).toContainEqual({ from: "billing-retries", to: "billing", relation: "part_of" });
  });
});

describe("local done tasks are hidden on request", () => {
  it("listConcepts / search / assembleContext honour hideDone; explicit ids are kept", async () => {
    const vault = await seeded();
    expect(vault.listConcepts({ hideDone: true }).map((c) => c.id)).not.toContain("ship-invoice-pdfs");
    expect(vault.listConcepts({ taskStatus: "done" }).map((c) => c.id)).toEqual(["ship-invoice-pdfs"]);
    expect(vault.listConcepts().map((c) => c.id)).toContain("ship-invoice-pdfs");
    const hits = await vault.search({ query: "invoice", mode: "keyword", hideDone: true });
    expect(hits.map((h) => h.concept.id)).not.toContain("ship-invoice-pdfs");
    const ctx = await vault.assembleContext({ ids: ["invoice-pdf"], hideDone: true });
    expect(ctx.included.map((c) => c.id)).not.toContain("ship-invoice-pdfs");
    const named = await vault.assembleContext({ ids: ["ship-invoice-pdfs"], hideDone: true });
    expect(named.included.map((c) => c.id)).toContain("ship-invoice-pdfs");
  });
});

describe("local relations written as a single string", () => {
  it("a body-only edit of a note whose frontmatter says `part_of: auth` is not refused", async () => {
    const vault = await seeded();
    const file = path.join(vault.dir, "concepts", "legacy-note.md");
    await writeFile(file, "---\nid: legacy-note\ntitle: Legacy note\ntype: feature\nrelations:\n  part_of: billing\n---\nOld body.\n");
    await vault.reindex();
    expect(vault.edges()).toContainEqual({ from: "legacy-note", to: "billing", relation: "part_of" });
    const saved = await vault.upsertConcept({ id: "legacy-note", title: "Legacy note", body: "New body." });
    expect(saved.body).toContain("New body.");
    expect(vault.edges()).toContainEqual({ from: "legacy-note", to: "billing", relation: "part_of" });
  });
});

describe("local writes are serialised behind the orphan check", () => {
  it("an upsert linking x → t and a concurrent delete of t never leave x an orphan", async () => {
    const vault = await seeded();
    // t can be deleted on its own: billing keeps its link from invoice-pdf.
    await vault.upsertConcept({ id: "temp-note", title: "Temp note", type: "concept", body: "x", relations: { related_to: ["billing"] } });
    const before = vault.stats().orphans;
    const results = await Promise.allSettled([
      vault.upsertConcept({ id: "quokka-xyz", title: "Quokka xyz", type: "glossary", body: "y", relations: { related_to: ["temp-note"] } }),
      vault.deleteConcept("temp-note"),
    ]);
    // In call order: the upsert lands, then the delete is refused (it would orphan the new note).
    expect(results[0].status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/quokka-xyz/) }) });
    expect(vault.stats().orphans).toBe(before);
    expect(vault.getConcept("temp-note")).not.toBeNull();
  });
});

describe("link and task merges are on the write chain too", () => {
  it("a task merge racing a delete's re-parent never overwrites the re-parent link", async () => {
    const vault = await seeded();
    // n's only link is to x; deleting x re-parents n onto billing.
    await vault.upsertConcept({ id: "x-feature", title: "X feature", type: "feature", body: "x", relations: { part_of: ["billing"] } });
    const n = await vault.createTask({ title: "Polish the X feature", body: "n", realizes: ["x-feature"] });
    if (!n.ok || !("task" in n)) throw new Error("seed task");
    const before = vault.stats().orphans;
    const [del, merged] = await Promise.all([
      vault.deleteConcept("x-feature", { reparentTo: "billing" }),
      vault.createTask({ title: "X feature polish again", body: "seen again", duplicateOf: n.task.id }),
    ]);
    expect(del).toMatchObject({ deleted: true, reparented: [n.task.id] });
    expect(merged).toMatchObject({ ok: true, resolution: "merged" });
    expect(vault.edges()).toContainEqual({ from: n.task.id, to: "billing", relation: "related_to" });
    expect(vault.stats().orphans).toBeLessThanOrEqual(before);
  });
});
