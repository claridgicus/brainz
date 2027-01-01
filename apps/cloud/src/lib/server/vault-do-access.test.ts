/**
 * Last accessed (SPEC.md "Last accessed", SPEC-CLOUD.md "Last accessed
 * (cloud)") through the REAL VaultDO class over better-sqlite3 (same shim as
 * vault-do-task-guard.test.ts): what records an access, what doesn't, the
 * throttle, the notAccessedSince filters, the v12 → v13 migration, and that
 * an access never touches the concept row.
 */
import Database from "better-sqlite3";
import {
  apiConceptSchema,
  graphResponseSchema,
  listConceptsOutputSchema,
  listTasksOutputSchema,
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
  const vault = new VaultDO(fake.state as never, {} as never);
  await fake.ready();
  return { vault, db: fake.db };
}

async function seeded() {
  const { vault, db } = await freshVault();
  await vault.upsertConcept({ id: "auth", title: "Auth", body: "Sessions and keys.", type: "domain" });
  await vault.upsertConcept({ id: "login", title: "Login", body: "Part of [[auth]].", type: "feature" });
  // Orphan guard: billing must link to an existing concept.
  await vault.upsertConcept({
    id: "billing",
    title: "Billing",
    body: "Invoices.",
    type: "feature",
    relations: { part_of: ["auth"] },
  });
  return { vault, db };
}

const accessOf = (db: Database.Database, id: string) =>
  db.prepare("SELECT at, by FROM concept_access WHERE id = ?").get(id) as { at: string; by: string } | undefined;

describe("VaultDO get_context reads", () => {
  it("reads the bodies it returns, not the whole vault's", async () => {
    const queries: string[] = [];
    const db = new Database(":memory:");
    const { vault } = await freshVault(db);
    await vault.upsertConcept({ id: "auth", title: "Auth", body: "Sessions and keys.", type: "domain" });
    for (let i = 0; i < 20; i++) {
      await vault.upsertConcept({
        id: `f-${i}`,
        title: `F ${i}`,
        body: `Body ${i}.`,
        type: "feature",
        relations: { part_of: [i === 0 ? "auth" : "f-0"] },
      });
    }
    const prepare = db.prepare.bind(db);
    db.prepare = ((q: string) => (queries.push(q), prepare(q))) as typeof db.prepare;
    const bundle = await vault.context({ ids: ["auth"], depth: 1 });
    expect(bundle.included.map((c) => c.id)).toEqual(["auth", "f-0"]);
    const bodies = queries.filter((q) => /SELECT \* FROM concept\b/.test(q));
    expect(bodies).toEqual(Array(2).fill("SELECT * FROM concept WHERE id = ?"));

    // 19 neighbours that don't fit the budget cost one metadata read each. Access is read for
    // the concept returned and the one that overflowed the budget.
    queries.length = 0;
    await vault.context({ ids: ["f-0"], depth: 1, tokenBudget: 10 });
    expect(queries.filter((q) => q.includes("FROM concept_access"))).toHaveLength(2);
  });
});

describe("VaultDO last accessed", () => {
  it("get_concept records the reader and returns the access before it", async () => {
    const { vault, db } = await seeded();
    const first = vault.getConcept("login", { accessedBy: "herdr:radial" }).concept!;
    expect(first.lastAccessedAt).toBeUndefined();
    expect(accessOf(db, "login")?.by).toBe("herdr:radial");

    const second = vault.getConcept("login", { accessedBy: "a user" }).concept!;
    expect(second.lastAccessedBy).toBe("herdr:radial");
    const { neighbors: _neighbors, ...wire } = second;
    expect(apiConceptSchema.safeParse(wire).success).toBe(true);
    expect(accessOf(db, "login")?.by).toBe("a user");
  });

  it("records nothing without an accessor (public and internal reads)", async () => {
    const { vault, db } = await seeded();
    vault.getConcept("login");
    await vault.context({ ids: ["login"] });
    expect(accessOf(db, "login")).toBeUndefined();
  });

  it("get_context records every concept the briefing returned", async () => {
    const { vault, db } = await seeded();
    const bundle = await vault.context({ ids: ["login"], depth: 1, accessedBy: "agent-x" });
    const ids = bundle.included.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["login", "auth"]));
    for (const id of ids) expect(accessOf(db, id)?.by).toBe("agent-x");
    expect(accessOf(db, "billing")).toBeUndefined();
  });

  it("take_task records the claimer on the task and its briefing", async () => {
    const { vault, db } = await seeded();
    await vault.upsertConcept({
      id: "fix-login",
      title: "Fix login",
      body: "Broken.",
      type: "task",
      relations: { part_of: ["auth"] },
    });
    const taken = await vault.takeTask({ id: "fix-login", takenBy: "herdr:lane" });
    expect(taken.task.lastAccessedAt).toBeUndefined();
    expect(accessOf(db, "fix-login")?.by).toBe("herdr:lane");
    expect(accessOf(db, "auth")?.by).toBe("herdr:lane");

    const { tasks } = vault.listTasks();
    expect(listTasksOutputSchema.safeParse({ count: tasks.length, tasks }).success).toBe(true);
    expect(tasks.find((t) => t.id === "fix-login")?.lastAccessedBy).toBe("herdr:lane");
  });

  it("list, search and graph reads record nothing but carry the fields", async () => {
    const { vault, db } = await seeded();
    vault.recordAccess(["login"], "someone");
    const before = accessOf(db, "login");
    const list = vault.list();
    await vault.search({ query: "login" });
    const graph = vault.graph();
    expect(accessOf(db, "login")).toEqual(before);
    expect(accessOf(db, "billing")).toBeUndefined();
    expect(listConceptsOutputSchema.safeParse(list).success).toBe(true);
    expect(list.concepts.find((c) => c.id === "login")?.lastAccessedBy).toBe("someone");
    expect(graphResponseSchema.safeParse(graph).success).toBe(true);
    expect(graph.nodes.find((n) => n.id === "login")?.lastAccessedAt).toBe(before?.at);
  });

  it("throttles one accessor to one bump per 10 minutes; another accessor still bumps", async () => {
    const { vault, db } = await seeded();
    const t0 = new Date("2026-12-13T10:00:00.000Z");
    vault.recordAccess(["login"], "a", t0);
    vault.recordAccess(["login"], "a", new Date(t0.getTime() + 9 * 60_000));
    expect(accessOf(db, "login")?.at).toBe(t0.toISOString());
    vault.recordAccess(["login"], "b", new Date(t0.getTime() + 60_000));
    expect(accessOf(db, "login")).toEqual({ at: "2026-12-13T10:01:00.000Z", by: "b" });
    vault.recordAccess(["login"], "b", new Date(t0.getTime() + 11 * 60_000));
    expect(accessOf(db, "login")?.at).toBe("2026-12-13T10:11:00.000Z");
  });

  it("the SQL half holds when the in-memory throttle is lost (a new DO instance)", async () => {
    const { vault, db } = await seeded();
    const t0 = new Date("2026-12-13T10:00:00.000Z");
    vault.recordAccess(["login"], "a", t0);
    const { vault: again } = await freshVault(db);
    again.recordAccess(["login"], "a", new Date(t0.getTime() + 60_000));
    expect(accessOf(db, "login")?.at).toBe(t0.toISOString());
  });

  it("skips unknown ids and never touches the concept row", async () => {
    const { vault, db } = await seeded();
    const row = () => db.prepare("SELECT * FROM concept WHERE id = 'login'").get();
    const before = row();
    vault.recordAccess(["login", "nope"], "x");
    expect(row()).toEqual(before);
    expect(accessOf(db, "nope")).toBeUndefined();
  });

  it("filters list and search by notAccessedSince (never accessed counts)", async () => {
    const { vault } = await seeded();
    vault.recordAccess(["login"], "x", new Date());
    vault.recordAccess(["billing"], "x", new Date(Date.now() - 40 * 86_400_000));
    const stale = vault.list({ notAccessedSince: "30d" }).concepts.map((c) => c.id);
    expect(stale.sort()).toEqual(["auth", "billing"]);
    const hits = (await vault.search({ query: "login billing auth", notAccessedSince: "30d" })).hits;
    expect(hits.map((h) => h.id)).not.toContain("login");
    expect(() => vault.list({ notAccessedSince: "soon" })).toThrow(/notAccessedSince/);
  });

  it("deleting a concept drops its access", async () => {
    const { vault, db } = await seeded();
    vault.recordAccess(["billing"], "x");
    vault.deleteConcept("billing");
    expect(accessOf(db, "billing")).toBeUndefined();
  });

  it("migrates a v12 vault by adding the side table", async () => {
    const { db } = await seeded();
    db.exec("DROP TABLE concept_access");
    db.prepare("UPDATE meta SET value = '12' WHERE key = 'schema_version'").run();
    const { vault } = await freshVault(db);
    vault.recordAccess(["login"], "x");
    expect(accessOf(db, "login")?.by).toBe("x");
    expect(
      (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value,
    ).toBe("17");
  });
});

describe("VaultDO listTasks", () => {
  it("filters by status in the query (a task with no status is open) and by domain, without reading bodies", async () => {
    const { vault, db } = await seeded();
    for (const [id, part] of [["t-open", "auth"], ["t-taken", "auth"], ["t-done", "billing"], ["t-legacy", "auth"]]) {
      await vault.upsertConcept({ id, title: id, body: "x".repeat(4000), type: "task", relations: { part_of: [part] } });
    }
    await vault.takeTask({ id: "t-taken", takenBy: "lane-a" });
    await vault.takeTask({ id: "t-done", takenBy: "lane-b" });
    await vault.completeTask({ id: "t-done", outcome: "shipped" });
    db.prepare("UPDATE concept SET task_status = NULL WHERE id = 't-legacy'").run();

    const ids = (f: Parameters<VaultDO["listTasks"]>[0]) => vault.listTasks(f).tasks.map((t) => t.id).sort();
    expect(ids({ taskStatus: "open" })).toEqual(["t-legacy", "t-open"]);
    expect(ids({ taskStatus: "taken" })).toEqual(["t-taken"]);
    expect(ids({ taskStatus: "done" })).toEqual(["t-done"]);
    expect(ids({ domain: "auth" })).toEqual(["t-legacy", "t-open", "t-taken"]);
    expect(ids({ taskStatus: "open", domain: "billing" })).toEqual([]);
    const [taken] = vault.listTasks({ taskStatus: "taken" }).tasks;
    expect(taken).toMatchObject({ id: "t-taken", taskStatus: "taken", takenBy: "lane-a" });
    expect(taken).not.toHaveProperty("body");
  });
});
