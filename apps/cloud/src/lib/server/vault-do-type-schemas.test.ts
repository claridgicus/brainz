/**
 * Typed concept schemas (SPEC.md "Typed concept schemas") through the REAL
 * VaultDO class over better-sqlite3 (same shim as vault-do-epics.test.ts):
 * the v16 → v17 migration, schemas on the type registry, validation on
 * upsert / create_task with field-level refusals over the fetch router (422),
 * typed values on reads, and the "existing violations are reported" rule.
 */
import Database from "better-sqlite3";
import {
  apiConceptSchema,
  conceptTypeEntrySchema,
  conceptTypeWriteResponseSchema,
  fieldsRefusalSchema,
  typeSchemaViolationsSchema,
} from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { VaultDO } from "./vault-do";

function fakeState(db = new Database(":memory:")) {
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
      transactionSync<R>(fn: () => R): R {
        return db.transaction(fn)();
      },
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  return { state, ready: () => ready, db };
}

async function freshVault() {
  const fake = fakeState();
  const vault = new VaultDO(fake.state as never, {});
  await fake.ready();
  return { vault, fake };
}

async function call(vault: VaultDO, method: string, args: unknown): Promise<{ status: number; body: unknown }> {
  const res = await vault.fetch(
    new Request(`https://vault-do/${method}`, { method: "POST", body: JSON.stringify(args) }),
  );
  return { status: res.status, body: await res.json() };
}

const ticketSchema = {
  fields: {
    type: "object",
    properties: {
      severity: { type: "string", enum: ["low", "high"] },
      url: { type: "string", format: "uri" },
    },
    required: ["severity"],
    additionalProperties: false,
  },
  body: { policy: "capped", maxLength: 40 },
};

describe("VaultDO schema v17 migration", () => {
  it("adds fields_json and the registry's schema columns to a v16 vault", async () => {
    const db = new Database(":memory:");
    const first = fakeState(db);
    new VaultDO(first.state as never, {});
    await first.ready();
    // Roll the vault back to v16's shape.
    db.exec(`ALTER TABLE concept DROP COLUMN fields_json`);
    db.exec(`ALTER TABLE concept_type DROP COLUMN schema_json`);
    db.exec(`ALTER TABLE concept_type DROP COLUMN schema_version`);
    db.prepare(`UPDATE meta SET value = '16' WHERE key = 'schema_version'`).run();

    const again = fakeState(db);
    const vault = new VaultDO(again.state as never, {});
    await again.ready();
    expect(db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get()).toEqual({ value: "17" });
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols("concept")).toContain("fields_json");
    expect(cols("concept_type")).toEqual(expect.arrayContaining(["schema_json", "schema_version"]));
    // Built-ins stay schemaless.
    for (const t of vault.listTypes().types) {
      expect(t.schema).toBeUndefined();
      expect(conceptTypeEntrySchema.safeParse(t).success).toBe(true);
    }
  });
});

describe("typed concept schemas", () => {
  it("stores typed values on a schemaless type and returns them apart from the body", async () => {
    const { vault } = await freshVault();
    const { concept } = await vault.upsertConcept({ title: "Note", body: "text", fields: { score: 3, tags: ["a"] } });
    expect(concept.fields).toEqual({ score: 3, tags: ["a"] });
    expect(concept.body).toBe("text\n");
    const { neighbors: _neighbors, ...read } = vault.getConcept("note").concept!;
    expect(read.fields).toEqual({ score: 3, tags: ["a"] });
    expect(apiConceptSchema.safeParse(read).success).toBe(true);
    // Absent keeps, null clears.
    await vault.upsertConcept({ id: "note", title: "Note", body: "text 2" });
    expect(vault.getConcept("note").concept!.fields).toEqual({ score: 3, tags: ["a"] });
    await vault.upsertConcept({ id: "note", title: "Note", body: "text 2", fields: null });
    expect(vault.getConcept("note").concept!.fields).toBeUndefined();
  });

  it("get_context and take_task briefings carry the typed values as a data block", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ title: "Note", body: "text", fields: { score: 3 } });
    const { markdown } = await vault.context({ ids: ["note"] });
    expect(markdown).toContain('Fields (data):\n\n```json\n{"score":3}\n```');
    const created = await vault.createTask({ title: "Ship it", body: "do [[note]]", fields: { points: 2 } });
    expect(created.ok).toBe(true);
    const taken = await vault.takeTask({ id: "ship-it" });
    expect(taken.context.markdown).toContain('{"points":2}');
  });

  it("creates a typed custom type, validates writes and refuses with field-level errors (422)", async () => {
    const { vault } = await freshVault();
    const created = await call(vault, "createType", { key: "ticket", label: "Ticket", color: "#f00", schema: ticketSchema });
    expect(created.status).toBe(200);
    const entry = (created.body as { type: unknown }).type;
    expect(conceptTypeEntrySchema.parse(entry).schema).toMatchObject({ version: 1, body: { policy: "capped" } });

    const bad = await call(vault, "upsertConcept", {
      title: "Broken checkout",
      type: "ticket",
      body: "this body is much longer than the forty character cap",
      fields: { url: "nope", extra: 1 },
    });
    expect(bad.status).toBe(422);
    const refusal = fieldsRefusalSchema.parse(bad.body);
    expect(refusal).toMatchObject({ type: "ticket", schemaVersion: 1 });
    expect(refusal.schema?.fields).toMatchObject({ required: ["severity"] });
    expect(refusal.fieldErrors.map((e) => e.path).sort()).toEqual(
      ["body", "fields.extra", "fields.severity", "fields.url"].sort(),
    );
    // Nothing was written.
    expect(vault.getConcept("broken-checkout").concept).toBeNull();

    const good = await call(vault, "upsertConcept", {
      title: "Broken checkout",
      type: "ticket",
      body: "Cart 500s.",
      fields: { severity: "high", url: "https://shop.example/cart" },
    });
    expect(good.status).toBe(200);
    expect((good.body as { concept: { fields: unknown } }).concept.fields).toEqual({
      severity: "high",
      url: "https://shop.example/cart",
    });
  });

  it("refuses an invalid schema with 422 and leaves the type unchanged", async () => {
    const { vault } = await freshVault();
    const res = await call(vault, "createType", {
      key: "risk",
      label: "Risk",
      color: "#0f0",
      schema: { fields: { type: "object", properties: { x: { oneOf: [] } } } },
    });
    expect(res.status).toBe(422);
    expect(fieldsRefusalSchema.parse(res.body).fieldErrors[0]?.path).toBe("fields.properties.x.oneOf");
    expect(vault.listTypes().types.some((t) => t.key === "risk")).toBe(false);
  });

  it("versions the schema and reports existing concepts that violate a new one, without changing them", async () => {
    const { vault } = await freshVault();
    vault.createType({ key: "ticket", label: "Ticket", color: "#f00" });
    await vault.upsertConcept({ title: "Old ticket", type: "ticket", body: "x" });
    await vault.upsertConcept({
      title: "Good ticket",
      type: "ticket",
      body: "x",
      fields: { severity: "low" },
      relations: { related_to: ["old-ticket"] },
    });

    const updated = vault.updateType("ticket", { schema: ticketSchema });
    expect(conceptTypeWriteResponseSchema.parse({ ...updated.type, violations: updated.violations }).schema?.version).toBe(1);
    expect(typeSchemaViolationsSchema.parse(updated.violations)).toMatchObject({
      type: "ticket",
      schemaVersion: 1,
      count: 1,
      violations: [{ id: "old-ticket", errors: [{ path: "fields.severity", keyword: "required" }] }],
    });
    // Reported, not broken: still readable, values untouched.
    expect(vault.getConcept("old-ticket").concept).toMatchObject({ type: "ticket", body: "x\n" });

    // Its next write has to satisfy the schema.
    await expect(vault.upsertConcept({ id: "old-ticket", title: "Old ticket", body: "y" })).rejects.toThrow(
      /schema \(v1\) refused/,
    );
    await vault.upsertConcept({ id: "old-ticket", title: "Old ticket", body: "y", fields: { severity: "high" } });
    expect(vault.typeViolations("ticket").count).toBe(0);

    // A label-only edit keeps the version; a schema change bumps it; null clears it.
    expect(vault.updateType("ticket", { label: "Tix" }).type.schema?.version).toBe(1);
    expect(vault.updateType("ticket", { schema: { fields: {} } }).type.schema?.version).toBe(2);
    const cleared = vault.updateType("ticket", { schema: null });
    expect(cleared.type.schema).toBeUndefined();
    expect(cleared.violations).toMatchObject({ schemaVersion: null, count: 0 });
    expect(vault.updateType("ticket", { schema: { fields: {} } }).type.schema?.version).toBe(4);
  });

  it("validates a retype against the new type's schema", async () => {
    const { vault } = await freshVault();
    vault.createType({ key: "ticket", label: "Ticket", color: "#f00", schema: ticketSchema });
    await vault.upsertConcept({ title: "Loose", body: "x" });
    await expect(vault.upsertConcept({ id: "loose", title: "Loose", body: "x", type: "ticket" })).rejects.toThrow(
      /fields\.severity: is required/,
    );
    expect(vault.getConcept("loose").concept!.type).toBe("concept");
  });

  it("create_task checks the task type's schema before the guard and stores the fields", async () => {
    const { vault } = await freshVault();
    vault.updateType("task", {
      schema: { fields: { type: "object", properties: { priority: { type: "integer", minimum: 1 } }, required: ["priority"] } },
    });
    const refused = await vault.createTask({ title: "Fix login", body: "b", fields: { priority: 0 } });
    expect(refused).toMatchObject({ ok: false, fields: { type: "task", fieldErrors: [{ path: "fields.priority", keyword: "minimum" }] } });
    expect(vault.getConcept("fix-login").concept).toBeNull();

    const created = await vault.createTask({ title: "Fix login", body: "b", fields: { priority: 2 } });
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.task.fields).toEqual({ priority: 2 });

    // fields don't apply to a merge.
    const merge = await vault.createTask({ title: "Fix login again", body: "c", duplicateOf: "fix-login", fields: { priority: 3 } });
    expect(merge).toMatchObject({ ok: false, status: 400 });

    // Lifecycle writes don't re-validate and keep the values.
    await vault.takeTask({ id: "fix-login", takenBy: "a" });
    expect(vault.getConcept("fix-login").concept!.fields).toEqual({ priority: 2 });
  });

  it("reports a stored pattern the matcher now refuses under schemaErrors", async () => {
    const { vault, fake } = await freshVault();
    vault.createType({ key: "ticket", label: "Ticket", color: "#f00", schema: { fields: { type: "object" } } });
    // Stored before the state cap existed: a length limit as a counted quantifier.
    fake.db
      .prepare("UPDATE concept_type SET schema_json = ? WHERE key = 'ticket'")
      .run(JSON.stringify({ fields: { type: "object", properties: { summary: { type: "string", pattern: "^.{1,600}$" } } } }));
    const report = typeSchemaViolationsSchema.parse((await call(vault, "typeViolations", { key: "ticket" })).body);
    expect(report.count).toBe(0);
    expect(report.schemaErrors).toEqual([
      expect.objectContaining({ path: "fields.properties.summary.pattern", keyword: "pattern", message: expect.stringMatching(/maxLength/) }),
    ]);
    // A clean schema leaves the key out.
    vault.updateType("ticket", { schema: { fields: { type: "object" } } });
    expect(vault.typeViolations("ticket")).not.toHaveProperty("schemaErrors");
  });

  it("GET violations for an unknown type is a 404", async () => {
    const { vault } = await freshVault();
    expect((await call(vault, "typeViolations", { key: "nope" })).status).toBe(404);
  });

  it("x-enumFrom taskStates checks against the vault's task workflow states", async () => {
    const { vault } = await freshVault();
    vault.createType({
      key: "ticket",
      label: "Ticket",
      color: "#f00",
      schema: { fields: { type: "object", properties: { stage: { type: "string", "x-enumFrom": "taskStates" } } } },
    });
    // The default workflow: open / taken / done.
    await expect(
      vault.upsertConcept({ title: "T1", type: "ticket", body: "x", fields: { stage: "needs_merchant" } }),
    ).rejects.toThrow(/x-enumFrom|taskStates/);
    expect((await vault.upsertConcept({ title: "T1", type: "ticket", body: "x", fields: { stage: "open" } })).concept.fields).toEqual({ stage: "open" });
    vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "needs_merchant", bucket: "taken" },
        { id: "done", bucket: "done" },
      ],
    });
    const { concept } = await vault.upsertConcept({ id: "t1", title: "T1", type: "ticket", body: "x", fields: { stage: "needs_merchant" } });
    expect(concept.fields).toEqual({ stage: "needs_merchant" });
  });

  it("take, transition and complete keep a task that fails a newly added schema moving, with its fields", async () => {
    const { vault } = await freshVault();
    const created = await vault.createTask({ title: "Ship it", body: "b", fields: { note: "kept" } });
    expect(created.ok).toBe(true);
    vault.updateType("task", {
      schema: {
        fields: { type: "object", properties: { priority: { type: "integer" } }, required: ["priority"] },
        body: { policy: "capped", maxLength: 10 },
      },
    });
    expect(vault.typeViolations("task").count).toBe(1);
    await vault.takeTask({ id: "ship-it", takenBy: "a" });
    expect(vault.transitionTask({ id: "ship-it", to: "open", by: "a" }).task.taskStatus).toBe("open");
    await vault.takeTask({ id: "ship-it", takenBy: "a" });
    await vault.completeTask({ id: "ship-it", outcome: "Done, with a long outcome past the cap." });
    const after = vault.getConcept("ship-it").concept!;
    expect(after.taskStatus).toBe("done");
    expect(after.fields).toEqual({ note: "kept" });
  });

  it("the onboarding/sync summary write (lifecycle) skips the spec schema; a plain upsert of it is still checked", async () => {
    const { vault } = await freshVault();
    vault.updateType("spec", {
      schema: {
        fields: { type: "object", properties: { owner: { type: "string" } }, required: ["owner"] },
        body: { policy: "capped", maxLength: 10 },
      },
    });
    const summary = {
      id: "product-onboarding-summary",
      title: "Product onboarding summary",
      type: "spec",
      body: "A summary much longer than the ten character cap.",
    };
    // As the vault client sends it for complete_onboarding / sync.
    const lifecycle = await call(vault, "upsertConcept", { ...summary, lifecycle: true });
    expect(lifecycle.status).toBe(200);
    expect(vault.getConcept("product-onboarding-summary").concept).not.toHaveProperty("lifecycle");
    const plain = await call(vault, "upsertConcept", { ...summary, body: "Another long body past the cap." });
    expect(plain.status).toBe(422);
  });
});
