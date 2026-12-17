/**
 * The create_task guard on the local store (core Vault.createTask): creates
 * are exclusive file writes, merges apply to the CURRENT file revision, and
 * reopen is decided at commit time. Concurrency is exercised with real
 * overlapping calls on one Vault.
 */
import matter from "gray-matter";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function makeVault(files: Record<string, string> = {}): Promise<{ vault: Vault; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-guard-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, "concepts", name), content);
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return { vault, dir };
}

const note = (fm: Record<string, unknown>, body: string) => matter.stringify(body, fm);

async function createdId(vault: Vault, req: Parameters<Vault["createTask"]>[0]): Promise<string> {
  const out = await vault.createTask(req);
  if (!out.ok) throw new Error(`expected a write, got ${JSON.stringify(out)}`);
  return out.task.id;
}

describe("local create_task: exclusive creates", () => {
  it("never truncates a file whose name matches but whose frontmatter id differs", async () => {
    const original = note({ id: "payments", title: "Payments", type: "domain" }, "The payments domain.\n");
    const { vault, dir } = await makeVault({ "billing.md": original });
    const out = await vault.createTask({ domain: "payments", title: "Billing", body: "x" });
    if (out.ok || !("conflict" in out)) throw new Error(`expected exists, got ${JSON.stringify(out)}`);
    expect(out.conflict).toMatchObject({ conflict: "exists", existing: { id: "payments", type: "domain" } });
    expect(await readFile(path.join(dir, "concepts", "billing.md"), "utf8")).toBe(original);
    expect(vault.getConcept("payments")).not.toBeNull();

    // force moves on to a free filename instead.
    expect(await createdId(vault, { domain: "payments", title: "Billing", body: "x", force: true })).toBe("billing-2");
    expect(await readFile(path.join(dir, "concepts", "billing.md"), "utf8")).toBe(original);
  });

  it("two overlapping creates of one title: one is created, the other gets the exists refusal", async () => {
    const { vault, dir } = await makeVault();
    await vault.configureTaskGuard({ similarity: false });
    const [a, b] = await Promise.all([
      vault.createTask({ domain: "ops", title: "Rotate keys", body: "body A" }),
      vault.createTask({ domain: "ops", title: "Rotate keys", body: "body B" }),
    ]);
    const outcomes = [a, b];
    const won = outcomes.filter((o) => o.ok);
    const lost = outcomes.filter((o) => !o.ok);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ ok: false, conflict: { conflict: "exists", existing: { id: "rotate-keys" } } });
    const winnerBody = won[0] === a ? "body A" : "body B";
    expect(await readFile(path.join(dir, "concepts", "rotate-keys.md"), "utf8")).toContain(winnerBody);
  });

  it("overlapping forced creates land under distinct ids", async () => {
    const { vault } = await makeVault();
    await createdId(vault, { domain: "ops", title: "Rotate keys", body: "original" });
    const ids = await Promise.all(
      ["one", "two", "three"].map((b) => createdId(vault, { domain: "ops", title: "Rotate keys", body: b, force: true })),
    );
    expect(new Set(ids)).toEqual(new Set(["rotate-keys-2", "rotate-keys-3", "rotate-keys-4"]));
    expect(vault.getConcept("rotate-keys")!.body).toBe("original\n");
  });
});

describe("local create_task: near-duplicates and the search window", () => {
  it("near-duplicates with different slugs sent at once: one is created, the other refused similar", async () => {
    const { vault } = await makeVault();
    const [a, b] = await Promise.all([
      vault.createTask({ domain: "ops", title: "Invoice retry drops events", body: "" }),
      vault.createTask({ domain: "ops", title: "Invoice retry drops events on replay", body: "" }),
    ]);
    expect(a).toMatchObject({ ok: true, resolution: "created" });
    expect(b).toMatchObject({
      ok: false,
      conflict: { conflict: "similar", candidates: [{ id: "invoice-retry-drops-events" }] },
    });
  });

  it("other concepts that share the words can't crowd the duplicate task out of the window", async () => {
    const files: Record<string, string> = {};
    // 30 short notes rank above the task (its long body lowers its keyword score).
    for (let i = 0; i < 30; i++) {
      files[`note-${i}.md`] = note({ id: `note-${i}`, title: "Invoice retry drops events", type: "concept" }, "");
    }
    files["invoice-retry-drops-events.md"] = note(
      { id: "invoice-retry-drops-events", title: "Invoice retry drops events", type: "task", task_status: "open" },
      `${"lorem ".repeat(300)}\n`,
    );
    const { vault } = await makeVault(files);
    const out = await vault.createTask({ domain: "ops", title: "Invoice retry drops events on replay", body: "lorem" });
    expect(out).toMatchObject({
      ok: false,
      conflict: { conflict: "similar", candidates: [{ id: "invoice-retry-drops-events" }] },
    });
  });
});

describe("local create_task: merges apply to the current file", () => {
  it("overlapping duplicateOf merges keep every Also reported section", async () => {
    const { vault } = await makeVault();
    const id = await createdId(vault, { domain: "ops", title: "Graph zoom resets", body: "Original." });
    await Promise.all(
      ["A", "B", "C"].map((r) => vault.createTask({ domain: "ops", title: `Report ${r}`, body: `From ${r}.`, duplicateOf: id })),
    );
    const body = vault.getConcept(id)!.body;
    for (const r of ["A", "B", "C"]) expect(body).toContain(`**Report ${r}**\n\nFrom ${r}.`);
    expect(body.indexOf("Original.")).toBe(0);
  });

  it("a merge reads title, body and tags from the file, not the index (a manual edit survives)", async () => {
    const { vault, dir } = await makeVault();
    const id = await createdId(vault, { domain: "ops", title: "Flaky deploy", body: "First.", tags: ["ops"] });
    const file = path.join(dir, "concepts", `${id}.md`);
    // Edited outside the vault (no reindex): an outcome and a tag.
    const parsed = matter(await readFile(file, "utf8"));
    await writeFile(file, matter.stringify(`${parsed.content.trimEnd()}\n\n## Outcome\n\nFixed by hand.\n`, { ...parsed.data, tags: ["ops", "manual"] }));
    const out = await vault.createTask({ domain: "ops", title: "Deploy flaked again", body: "Again.", tags: ["ci"], duplicateOf: id });
    expect(out).toMatchObject({ ok: true, resolution: "merged" });
    const saved = vault.getConcept(id)!;
    expect(saved.body).toContain("## Outcome\n\nFixed by hand.");
    expect(saved.body).toContain("**Deploy flaked again**");
    expect(saved.tags).toEqual(["ops", "manual", "ci"]);
  });

  it("reopen is decided from the current file: a task taken since the index was built stays taken", async () => {
    const { vault, dir } = await makeVault();
    const id = await createdId(vault, { domain: "ops", title: "Flaky deploy", body: "x" });
    const file = path.join(dir, "concepts", `${id}.md`);
    const parsed = matter(await readFile(file, "utf8"));
    // The index still says open/done-agnostic; the file now says taken by alice.
    await writeFile(file, matter.stringify(parsed.content, { ...parsed.data, task_status: "taken", taken_by: "alice" }));
    const out = await vault.createTask({ domain: "ops", title: "Again", body: "y", duplicateOf: id, reopen: true });
    expect(out).toMatchObject({ ok: true, resolution: "merged", reopened: false });
    expect(vault.getConcept(id)).toMatchObject({ taskStatus: "taken", takenBy: "alice" });

    // From done, reopen clears the claim fields in the same write.
    await vault.upsertConcept({ id, title: "Flaky deploy", body: vault.getConcept(id)!.body, taskStatus: "done", doneAt: "2026-11-20T00:00:00.000Z" });
    const again = await vault.createTask({ domain: "ops", title: "Again", body: "z", duplicateOf: id, reopen: true });
    expect(again).toMatchObject({ ok: true, reopened: true, task: { taskStatus: "open" } });
    const fm = matter(await readFile(file, "utf8")).data;
    expect(fm.task_status).toBe("open");
    expect(fm.done_at).toBeUndefined();
    expect(fm.taken_by).toBeUndefined();
  });
});
