/**
 * Typed concept schemas on the local store (SPEC.md "Typed concept
 * schemas"): schemas live in brainz.config.json `typeSchemas`, typed values
 * in the note's frontmatter `fields:` map; upsert and create_task validate
 * against the type's schema; existing violators are reported, not changed.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { TypeSchemaError, Vault, migrateVault } from "../src/index.js";

// The git-vault test below migrates a vault under the temp dir. A repository
// (or a stray .git) above TMPDIR must not count as its enclosing repository:
// brainz and git both honour the ceiling.
process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeVault(): Promise<{ vault: Vault; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-schema-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return { vault, dir };
}

const decisionSchema = {
  fields: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["accepted", "rejected"] },
      decidedOn: { type: "string", format: "date" },
    },
    required: ["outcome"],
    additionalProperties: false,
  },
  body: { policy: "capped", maxLength: 30 },
};

describe("typed concept schemas (local)", () => {
  it("writes typed values to frontmatter `fields:` and reads them back apart from the body", async () => {
    const { vault } = await makeVault();
    const saved = await vault.upsertConcept({ title: "Note", body: "text", fields: { due: "2026-01-02", n: 1 } });
    expect(saved.fields).toEqual({ due: "2026-01-02", n: 1 });
    expect(saved.body).toBe("text\n");
    const raw = await readFile(saved.filePath, "utf8");
    // The date-like string stays quoted, so it reads back as a string.
    expect(raw).toContain("fields:");
    expect(raw).toMatch(/due: ['"]2026-01-02['"]/);
    // Absent keeps, null clears (and drops the key from the note).
    expect((await vault.upsertConcept({ id: "note", title: "Note", body: "t" })).fields).toEqual({
      due: "2026-01-02",
      n: 1,
    });
    const cleared = await vault.upsertConcept({ id: "note", title: "Note", body: "t", fields: null });
    expect(cleared.fields).toBeUndefined();
    expect(await readFile(cleared.filePath, "utf8")).not.toContain("fields:");
  });

  it("stores the schema in brainz.config.json with a version, and validates writes", async () => {
    const { vault, dir } = await makeVault();
    const set = await vault.setTypeSchema("decision", decisionSchema);
    expect(set.schema?.version).toBe(1);
    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(config.typeSchemas.decision).toMatchObject({ version: 1, body: { policy: "capped", maxLength: 30 } });

    let err: unknown;
    try {
      await vault.upsertConcept({
        title: "Use SQLite",
        type: "decision",
        body: "a body that is far longer than thirty characters",
        fields: { outcome: "maybe", decidedOn: "2026-13-01" },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeSchemaError);
    const refusal = (err as TypeSchemaError).refusal;
    expect(refusal).toMatchObject({ type: "decision", schemaVersion: 1 });
    expect(refusal.fieldErrors.map((e) => e.path).sort()).toEqual(["body", "fields.decidedOn", "fields.outcome"]);
    expect(vault.getConcept("use-sqlite")).toBeNull();

    const ok = await vault.upsertConcept({
      title: "Use SQLite",
      type: "decision",
      body: "Simple.",
      fields: { outcome: "accepted", decidedOn: "2026-12-17" },
    });
    expect(ok.fields).toEqual({ outcome: "accepted", decidedOn: "2026-12-17" });
  });

  it("refuses unknown local types and invalid schemas", async () => {
    const { vault } = await makeVault();
    await expect(vault.setTypeSchema("risk", decisionSchema)).rejects.toThrow(/built-in types only/);
    await expect(
      vault.setTypeSchema("decision", { fields: { type: "object", properties: { a: { allOf: [] } } } }),
    ).rejects.toBeInstanceOf(TypeSchemaError);
    expect(vault.typeSchema("decision")).toBeNull();
  });

  it("reports concepts that violate a new schema without changing them, and bumps versions", async () => {
    const { vault } = await makeVault();
    const old = await vault.upsertConcept({ title: "Old call", type: "decision", body: "x" });
    const before = await readFile(old.filePath, "utf8");
    const set = await vault.setTypeSchema("decision", decisionSchema);
    expect(set.count).toBe(1);
    expect(set.violations[0]).toMatchObject({ id: "old-call", errors: [{ path: "fields.outcome", keyword: "required" }] });
    expect(await readFile(old.filePath, "utf8")).toBe(before);
    expect(vault.getConcept("old-call")?.type).toBe("decision");

    // Its next write must satisfy the schema.
    await expect(vault.upsertConcept({ id: "old-call", title: "Old call", body: "y" })).rejects.toBeInstanceOf(
      TypeSchemaError,
    );
    await vault.upsertConcept({ id: "old-call", title: "Old call", body: "y", fields: { outcome: "rejected" } });
    expect(vault.schemaViolations("decision").count).toBe(0);

    expect((await vault.setTypeSchema("decision", { fields: {} })).schema?.version).toBe(2);
    expect((await vault.setTypeSchema("decision", null)).schema).toBeNull();
    expect(vault.typeSchemas()).toEqual({});
    // Removal counts as a change (v3); the next schema is v4, never v1 again.
    expect((await vault.setTypeSchema("decision", { fields: {} })).schema?.version).toBe(4);
  });

  it("create_task validates against the task schema before the guard", async () => {
    const { vault } = await makeVault();
    await vault.setTypeSchema("task", {
      fields: { type: "object", properties: { priority: { type: "integer" } }, required: ["priority"] },
    });
    const refused = await vault.createTask({ title: "Ship it", body: "b" });
    expect(refused).toMatchObject({ ok: false, fields: { type: "task", fieldErrors: [{ path: "fields.priority" }] } });
    expect(vault.getConcept("ship-it")).toBeNull();
    const created = await vault.createTask({ title: "Ship it", body: "b", fields: { priority: 1 } });
    expect(created.ok && created.task.fields).toEqual({ priority: 1 });
  });

  it("x-enumFrom taskStates checks against the vault's task workflow states", async () => {
    const { vault } = await makeVault();
    await vault.setTypeSchema("decision", {
      fields: { type: "object", properties: { appliesIn: { type: "string", "x-enumFrom": "taskStates" } } },
    });
    // The default workflow: open / taken / done.
    await expect(
      vault.upsertConcept({ title: "Gate", type: "decision", body: "x", fields: { appliesIn: "triaged" } }),
    ).rejects.toBeInstanceOf(TypeSchemaError);
    await vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "triaged", bucket: "open" },
        { id: "in_progress", bucket: "taken" },
        { id: "done", bucket: "done" },
      ],
    });
    const ok = await vault.upsertConcept({ title: "Gate", type: "decision", body: "x", fields: { appliesIn: "triaged" } });
    expect(ok.fields).toEqual({ appliesIn: "triaged" });
  });

  it("lifecycle writes (transition, lifecycle upserts) keep a violating task moving and keep its fields", async () => {
    const { vault } = await makeVault();
    const created = await vault.createTask({ title: "Ship it", body: "b", fields: { note: "kept" } });
    expect(created.ok).toBe(true);
    await vault.setTypeSchema("task", {
      fields: { type: "object", properties: { priority: { type: "integer" } }, required: ["priority"] },
    });
    expect(vault.schemaViolations("task").count).toBe(1);
    const moved = await vault.transitionTask({ id: "ship-it", to: "taken", by: "a" });
    expect(moved.task.taskStatus).toBe("taken");
    expect(moved.task.fields).toEqual({ note: "kept" });
    const done = await vault.upsertConcept(
      { id: "ship-it", title: "Ship it", body: "b\n\n## Outcome\n\nDone.", type: "task", taskStatus: "done" },
      { lifecycle: true },
    );
    expect(done.taskStatus).toBe("done");
    expect(done.fields).toEqual({ note: "kept" });
    // An ordinary upsert is still checked.
    await expect(vault.upsertConcept({ id: "ship-it", title: "Ship it", body: "c" })).rejects.toBeInstanceOf(
      TypeSchemaError,
    );
  });

  it("an upsert without fields keeps a hand-written non-map fields: value", async () => {
    const { vault, dir } = await makeVault();
    const file = path.join(dir, "concepts", "form.md");
    await writeFile(file, "---\nid: form\ntitle: Form\ntype: spec\nfields: [name, email]\n---\nBody.\n");
    await vault.reindex();
    await vault.upsertConcept({ id: "form", title: "Form", body: "New body." }, { allowOrphan: true });
    expect(await readFile(file, "utf8")).toMatch(/fields:\n\s+- name\n\s+- email|fields: \[name, email\]/);
  });

  const hasGit = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasGit)("git-backed vault: typed writes are commits, refusals commit nothing, lifecycle writes skip the check", async () => {
    const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "brainz-schema-git-")));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    await mkdir(path.join(dir, "concepts"), { recursive: true });
    await migrateVault(dir);
    const vault = await Vault.open(dir);
    cleanups.push(async () => vault.close());
    const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

    await vault.upsertConcept({ title: "Billing", type: "domain", body: "d" });
    const created = await vault.createTask({ title: "Ship it", body: "b", domain: "billing", fields: { note: "kept" } });
    expect(created.ok).toBe(true);
    await vault.setTypeSchema("task", {
      fields: { type: "object", properties: { priority: { type: "integer" } }, required: ["priority"] },
    });

    // The schema change is a commit ("Update vault settings"), not a dirty config file.
    expect(execFileSync("git", ["status", "--porcelain", "brainz.config.json"], { cwd: dir, encoding: "utf8" })).toBe("");
    expect(execFileSync("git", ["show", "HEAD:brainz.config.json"], { cwd: dir, encoding: "utf8" })).toContain("typeSchemas");

    const before = head();
    await expect(vault.upsertConcept({ id: "ship-it", title: "Ship it", body: "c", type: "task" })).rejects.toBeInstanceOf(
      TypeSchemaError,
    );
    expect(head()).toBe(before);
    // create_task in a git vault is checked too, before any commit.
    const refusedCreate = await vault.createTask({ title: "Bad one", body: "b", domain: "billing", fields: { priority: "p9" } });
    expect(refusedCreate).toMatchObject({ ok: false, fields: { type: "task" } });
    expect(head()).toBe(before);
    expect(vault.getConcept("bad-one")).toBeNull();

    const ok = await vault.upsertConcept({ id: "ship-it", title: "Ship it", body: "c", type: "task", fields: { priority: 1 } });
    expect(ok.fields).toEqual({ priority: 1 });
    expect(head()).not.toBe(before);
    expect(execFileSync("git", ["show", "HEAD:" + path.relative(dir, ok.filePath)], { cwd: dir, encoding: "utf8" })).toContain("priority: 1");

    // A task that fails the schema can still be taken and completed (commits, no re-validation).
    const other = await vault.createTask({ title: "Old one", body: "b", domain: "billing", fields: { priority: 2 } });
    expect(other.ok).toBe(true);
    await vault.setTypeSchema("task", {
      fields: { type: "object", properties: { owner: { type: "string" } }, required: ["owner"] },
    });
    const taken = await vault.takeTask({ id: "old-one", takenBy: "a" });
    expect(taken.task.taskStatus).toBe("taken");
    const done = await vault.completeTask("old-one", "Done.");
    expect(done.taskStatus).toBe("done");
    expect(done.fields).toEqual({ priority: 2 });

    // A later settings change (the task workflow) keeps the committed schema.
    await vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "doing", bucket: "taken" },
        { id: "done", bucket: "done" },
      ],
    });
    const config = JSON.parse(execFileSync("git", ["show", "HEAD:brainz.config.json"], { cwd: dir, encoding: "utf8" }));
    expect(config.typeSchemas.task.fields.required).toEqual(["owner"]);
    expect(config.taskWorkflow.states.map((st: { id: string }) => st.id)).toEqual(["new", "doing", "done"]);
    expect(vault.typeSchema("task")?.version).toBe(2);
  });
});
