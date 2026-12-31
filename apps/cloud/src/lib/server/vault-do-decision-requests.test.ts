/**
 * Decision requests (SPEC.md "Decision requests") through the REAL VaultDO
 * class over better-sqlite3 (the shim of vault-do-decisions.test.ts): asking,
 * answering, the feed event with its authenticated actor, decision flow before
 * and after, idempotent asks, the reserved field, and dreaming's hands off.
 */
import Database from "better-sqlite3";
import {
  askDecisionOutputSchema,
  decisionRefusalSchema,
  getDecisionOutputSchema,
  listDecisionsOutputSchema,
  taskFeedResultSchema,
} from "@brainz/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultDO } from "./vault-do";

/** Every row the vault's queries returned to JS since a test last cleared it. */
const read: Record<string, unknown>[] = [];

function fakeState(db = new Database(":memory:")) {
  let ready: Promise<unknown> = Promise.resolve();
  const sql = {
    exec(query: string, ...raw: unknown[]) {
      const binds = raw.map((b) => (b instanceof ArrayBuffer ? Buffer.from(b) : b));
      const stmt = db.prepare(query);
      const rows = stmt.reader ? (stmt.all(...binds) as Record<string, unknown>[]) : (stmt.run(...binds), []);
      read.push(...rows);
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

async function freshVault(db?: Database.Database, env: Record<string, unknown> = {}) {
  const fake = fakeState(db);
  const vault = new VaultDO(fake.state as never, env);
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

async function seeded(env?: Record<string, unknown>) {
  const v = await freshVault(undefined, env);
  await v.vault.upsertConcept({ id: "feat", title: "Billing", body: "x", type: "feature" });
  await v.vault.upsertConcept({ id: "t1", title: "Retry", body: "x", type: "task", relations: { part_of: ["feat"] } });
  await v.vault.upsertConcept({ id: "t2", title: "Refund", body: "x", type: "task", relations: { part_of: ["feat"] } });
  tick();
  return v;
}

const ASK = {
  question: "Split the bill?",
  options: [
    { id: "yes", label: "Split it" },
    { id: "no", label: "Keep one" },
  ],
  recommended: "yes",
  askedBy: "lane-a",
  blocks: ["t1"],
};

/** One RPC as the vault client sends it. */
async function rpc(vault: VaultDO, method: string, args: unknown): Promise<{ status: number; body: any }> {
  const res = await vault.fetch(new Request(`https://vault-do/${method}`, { method: "POST", body: JSON.stringify(args) }));
  return { status: res.status, body: await res.json() };
}

describe("VaultDO decision requests", () => {
  it("files a pending request that decision flow ignores until it is answered", async () => {
    const { vault } = await seeded();
    await vault.takeTask({ id: "t1", takenBy: "lane-a" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    tick();
    const asked = await vault.askDecision({ ...ASK, governs: ["feat"] });
    expect(askDecisionOutputSchema.safeParse(asked).success).toBe(true);
    const id = asked.decision.id;
    expect(vault.taskDecisions({ id: "t1" }).decisionsTotal).toBe(0);
    expect(vault.taskFeed({ since: head }).events).toEqual([]);

    tick();
    await vault.answerDecision({ id, option: "yes", by: "Jo", actor: "user:u1" });
    const read = vault.getDecision({ id });
    expect(getDecisionOutputSchema.safeParse(read).success).toBe(true);
    expect(read.decision).toMatchObject({ state: "answered", title: "Split the bill? → Split it", answer: { option: "yes", by: "Jo" } });
    expect(vault.getConcept(id).concept).toMatchObject({ status: "active" });
    // The task taken before the answer sees it as new.
    expect(vault.taskDecisions({ id: "t1" })).toMatchObject({ decisionsTotal: 1, decisionsSince: [id] });

    const feed = vault.taskFeed({ since: head });
    expect(taskFeedResultSchema.safeParse(feed).success).toBe(true);
    expect(feed.events.map(({ at: _at, ...e }) => e)).toEqual([
      { task: "t1", kind: "decision_answered", concept: id, by: "Jo", askedBy: "lane-a", option: "yes", actor: "user:u1" },
      { task: "t1", kind: "decision", concept: id, change: "created" },
      { task: "t2", kind: "decision", concept: id, change: "created", via: "feat" },
    ]);
  });

  it("puts the event on the request itself when it blocks no task", async () => {
    const { vault } = await seeded();
    const { decision } = await vault.askDecision({ ...ASK, blocks: [], governs: ["feat"] });
    const head = vault.taskFeed({ since: "now" }).cursor;
    await vault.answerDecision({ id: decision.id, text: "Wait" });
    expect(vault.taskFeed({ since: head }).events[0]).toMatchObject({ kind: "decision_answered", task: decision.id, text: "Wait" });
  });

  it("returns the standing request for a repeated ask, before and after its answer, even two at once", async () => {
    const { vault } = await seeded();
    const both = await Promise.all([vault.askDecision({ ...ASK, key: "k" }), vault.askDecision({ ...ASK, key: "k", question: "Reworded?" })]);
    expect(both.map((r) => r.existing).sort()).toEqual([false, true]);
    const id = both[0].decision.id;
    await vault.answerDecision({ id, option: "no" });
    expect(await vault.askDecision({ ...ASK, key: "k" })).toMatchObject({ existing: true, decision: { id, state: "answered" } });
    expect((await vault.askDecision({ ...ASK, key: "k", askedBy: "lane-b" })).decision.id).not.toBe(id);
    const list = vault.listDecisions();
    expect(listDecisionsOutputSchema.safeParse(list).success).toBe(true);
    expect(list.decisions.map((d) => d.state)).toEqual(["pending", "answered"]);
  });

  it("lets one of two different answers sent together win", async () => {
    const { vault } = await seeded();
    const { decision } = await vault.askDecision(ASK);
    const results = await Promise.allSettled([
      vault.answerDecision({ id: decision.id, option: "yes" }),
      vault.answerDecision({ id: decision.id, option: "no" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(vault.taskFeed().events.filter((e) => e.kind === "decision_answered")).toHaveLength(1);
  });

  it("maps refusals: 400 invalid, 404 unknown, 409 answered (with the standing decision) or unlinked", async () => {
    const { vault } = await seeded();
    const { decision } = await vault.askDecision(ASK);
    const id = decision.id;
    expect((await rpc(vault, "answerDecision", { id, option: "maybe" })).status).toBe(400);
    expect((await rpc(vault, "askDecision", { ...ASK, question: "Other?", blocks: ["feat"] })).status).toBe(400);
    expect((await rpc(vault, "getDecision", { id: "feat" })).status).toBe(404);
    const unlinked = await rpc(vault, "askDecision", { question: "Zzz qqq?", askedBy: "x" });
    expect(unlinked.status).toBe(409);
    expect(decisionRefusalSchema.parse(unlinked.body)).toMatchObject({ code: "unlinked", suggestions: [] });
    await vault.answerDecision({ id, option: "yes" });
    const again = await rpc(vault, "answerDecision", { id, option: "no" });
    expect(again.status).toBe(409);
    expect(decisionRefusalSchema.safeParse(again.body).success).toBe(true);
    expect(again.body).toMatchObject({ code: "already_answered", decision: { answer: { option: "yes" } } });
  });

  it("keeps the request through ordinary edits", async () => {
    const { vault } = await seeded();
    const { decision } = await vault.askDecision(ASK);
    await vault.upsertConcept({ id: decision.id, title: "Renamed", body: "Edited.", fields: { owner: "x" } });
    expect(vault.getDecision({ id: decision.id }).decision).toMatchObject({ title: "Renamed", state: "pending" });
  });

  it("treats a vault's own look-alike field as an ordinary decision's, and refuses the reserved marker", async () => {
    const { vault } = await seeded();
    const own = {
      decisionRequest: { question: "q", options: [], blocks: ["t1"], allowFreeText: true, askedBy: "x", askedAt: "2026-12-01T00:00:00.000Z", ticket: "R-17" },
    };
    const write = { id: "d1", title: "D1", body: "[[feat]]", type: "decision", relations: { governs: ["feat"] } };
    expect((await rpc(vault, "upsertConcept", { ...write, fields: own })).status).toBe(200);
    await vault.upsertConcept({ id: "d1", title: "D1", body: "Edited [[feat]]" });
    expect(vault.getConcept("d1").concept).toMatchObject({ status: "active", fields: own });
    expect(vault.taskDecisions({ id: "t1" }).decisionsTotal).toBe(1);
    expect(vault.listDecisions().total).toBe(0);
    expect((await rpc(vault, "answerDecision", { id: "d1", text: "Yes" })).status).toBe(404);
    expect(vault.getConcept("d1").concept).toMatchObject({ title: "D1", fields: own });

    // What a real request stores can't be copied, whole or in part, onto any type.
    const { decision } = await vault.askDecision(ASK);
    const stored = (vault.getConcept(decision.id).concept as unknown as { fields: { decisionRequest: Record<string, unknown> } }).fields;
    const { question: _question, ...partial } = stored.decisionRequest;
    for (const type of ["decision", "feature"]) {
      for (const decisionRequest of [stored.decisionRequest, partial]) {
        const forged = await rpc(vault, "upsertConcept", { ...write, id: "d2", type, fields: { decisionRequest } });
        expect(forged.status).toBe(422);
      }
    }
    expect((await rpc(vault, "upsertConcept", { ...write, fields: stored })).status).toBe(422);
    // Echoing the request's own fields back changes nothing.
    await vault.upsertConcept({ id: decision.id, title: decision.title, body: "Edited.", fields: stored });
    expect(vault.getDecision({ id: decision.id }).decision).toEqual(decision);
  });

  it("never applies an old answer to a later request, though the title is the same", async () => {
    const { vault } = await seeded();
    // The same question asked again, and another one under the same title.
    for (const [i, question] of ["Run a dry run?", "Release to production?"].entries()) {
      const ask = { ...ASK, title: `Rollout ${i}`, question: "Run a dry run?" };
      const { decision } = await vault.askDecision(ask);
      const old = { id: decision.id, option: "yes" };
      await vault.answerDecision(old);
      const answered = vault.getDecision({ id: decision.id });
      const { cursor } = vault.taskFeed({ since: "now" });
      expect((await vault.answerDecision(old)).decision).toEqual(answered.decision); // an honest retry
      expect(vault.taskFeed({ since: cursor }).events).toEqual([]);

      vault.deleteConcept(decision.id);
      const { decision: later, existing } = await vault.askDecision({ ...ask, question });
      expect(existing).toBe(false);
      const { cursor: after } = vault.taskFeed({ since: "now" });
      expect((await rpc(vault, "answerDecision", old)).status).toBe(404);
      expect(vault.getDecision({ id: later.id }).decision.state).toBe("pending");
      expect(vault.taskFeed({ since: after }).events).toEqual([]);
      expect(await vault.askDecision({ ...ask, question })).toMatchObject({ existing: true, decision: { id: later.id } });
      vault.deleteConcept(later.id);
    }
  });

  it("refuses an answer whose request is deleted and asked again while it is hashed", async () => {
    const { vault } = await seeded();
    const { decision } = await vault.askDecision(ASK);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (alg, data) => {
      await held;
      return digest(alg, data);
    });
    try {
      const answering = vault.answerDecision({ id: decision.id, option: "yes" });
      vault.deleteConcept(decision.id);
      const { decision: later } = await vault.askDecision(ASK);
      release();
      await expect(answering).rejects.toMatchObject({ code: "not_found" });
      expect(vault.getDecision({ id: later.id }).decision.state).toBe("pending");
    } finally {
      spy.mockRestore();
    }
  });

  it("returns the request it answered even when that is deleted before it is embedded", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const run = async (_model: string, input: { text: string[] }) => {
      if (input.text[0]!.includes("Answered by")) await held;
      return { data: [[1, 0, 0, 0]] };
    };
    const { vault } = await seeded({ AI: { run } });
    const { decision } = await vault.askDecision(ASK);
    const answering = vault.answerDecision({ id: decision.id, option: "yes" });
    await new Promise((r) => setTimeout(r, 20)); // the answer lands; its embed is held
    expect(vault.listDecisions({ state: "answered" }).total).toBe(1);
    vault.deleteConcept(decision.id);
    release();
    expect((await answering).decision).toMatchObject({ state: "answered", askedBy: "lane-a" });
  });

  it("refuses to retype a request", async () => {
    const { vault } = await seeded();
    const { decision } = await vault.askDecision(ASK);
    const res = await rpc(vault, "upsertConcept", { id: decision.id, title: "T", body: "[[feat]]", type: "constraint" });
    expect(res.status).toBe(422);
    expect(vault.taskDecisions({ id: "t1" }).decisionsTotal).toBe(0);
    expect(vault.listDecisions({ state: "pending" }).total).toBe(1);
  });

  it("suggests or adds a link for an unlinked ask, whatever holds the plain title slug", async () => {
    const { vault } = await seeded();
    await vault.upsertConcept({ id: "billing-rules", title: "Billing rules", body: "[[feat]]", type: "feature" });
    const ask = { question: "Should billing rules change?", title: "Billing rules rollout", askedBy: "x" };
    const free = await rpc(vault, "askDecision", ask);
    await vault.upsertConcept({ id: "decision-billing-rules-rollout", title: "Old", body: "[[feat]]", type: "decision" });
    const taken = await rpc(vault, "askDecision", { ...ask, askedBy: "y" });
    expect(taken.status).toBe(free.status);
    if (free.status === 200) expect(taken.body.autoLinked).toEqual(free.body.autoLinked);
    else expect(taken.body.error).toContain("billing-rules");
  });

  it("keeps the links below an answer that opens a code fence and never closes it", async () => {
    for (const said of [{ text: "Run:\n```sh\nmake" }, { text: "~~~\nmake" }, { option: "yes", note: "```\nmake" }]) {
      const { vault, db } = await seeded();
      const { decision } = await vault.askDecision({ ...ASK, blocks: [], governs: ["feat"] });
      const { body } = vault.getDecision(decision);
      // Its only link stands below the answer.
      await vault.upsertConcept({ id: decision.id, title: decision.title, body: `${body}\nAbout [[feat]].\n`, relations: {} });
      const edges = () => db.prepare(`SELECT to_id, relation FROM edge WHERE from_id = ?`).all(decision.id);
      expect(edges()).toEqual([{ to_id: "feat", relation: "references" }]);
      const after = await vault.answerDecision({ id: decision.id, ...said });
      expect(edges()).toEqual([{ to_id: "feat", relation: "references" }]);
      expect(after.decision.answer).toMatchObject(said); // recorded as given
    }
  });

  describe("with a long history", () => {
    /** 300 answered requests by one asker, two pending ones, and an ordinary decision, each with bulky fields. */
    async function history() {
      const { vault, db } = await seeded();
      const { decision } = await vault.askDecision(ASK);
      await vault.answerDecision({ id: decision.id, option: "yes" });
      const row = db.prepare(`SELECT * FROM concept WHERE id = ?`).get(decision.id) as Record<string, unknown>;
      const insert = db.prepare(`INSERT INTO concept (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map((k) => `@${k}`).join(", ")})`);
      const stored = JSON.parse(row.fields_json as string);
      for (let i = 0; i < 300; i++) {
        const at = new Date(clock + i * 1000).toISOString();
        const request = { ...stored.decisionRequest, question: `Old ${i}?`, lane: i % 2 ? "odd" : "even" };
        if (i % 3 === 0) request.key = `key-${i}`;
        request.answer = { ...request.answer, at };
        const id = `old-${String(i).padStart(3, "0")}`;
        insert.run({ ...row, id, fields_json: JSON.stringify({ decisionRequest: request, pad: `BULK ${id}` }) });
      }
      tick(3_600_000);
      const first = await vault.askDecision({ ...ASK, question: "First?" });
      tick();
      const second = await vault.askDecision({ ...ASK, question: "Größe  ÄNDERN?", askedBy: "lane-b", lane: "even" });
      await vault.upsertConcept({ id: "plain", title: "Plain", body: "x", type: "decision", relations: { governs: ["t1"] }, fields: { pad: "BULK plain" } });
      read.length = 0;
      return { vault, db, first: first.decision.id, second: second.decision.id };
    }
    const bulky = () => read.filter((r) => Object.values(r).some((v) => typeof v === "string" && v.includes("BULK"))).length;

    it("filters, counts, orders and limits list_decisions without reading the rest", async () => {
      const { vault, first, second } = await history();
      const ids = (f: Parameters<VaultDO["listDecisions"]>[0]) => vault.listDecisions(f).decisions.map((d) => d.id);
      expect(vault.listDecisions({ state: "pending" })).toMatchObject({ total: 2, decisions: [{ id: first }, { id: second }] });
      expect(ids({ askedBy: "lane-b" })).toEqual([second]);
      expect(bulky()).toBe(0);
      const some = vault.listDecisions({ state: "answered", lane: "odd", limit: 2 });
      expect(some.total).toBe(150);
      expect(some.decisions.map((d) => d.id)).toEqual(["old-299", "old-297"]);
      expect(bulky()).toBe(2);
      expect(ids({ limit: 3 })).toEqual([first, second, "old-299"]);
      // Strictly after, whatever offset it is given in.
      const at = vault.getDecision({ id: "old-297" }).decision.answer!.at;
      const offset = new Date(Date.parse(at) + 7_200_000).toISOString().replace("Z", "+02:00");
      for (const since of [at, offset]) expect(ids({ state: "answered", since })).toEqual(["old-299", "old-298"]);
      expect((await rpc(vault, "listDecisions", { since: "yesterday" })).status).toBe(400);
      expect(vault.listDecisions().decisions).toHaveLength(50);
    });

    it("finds a repeated ask without reading the asker's other requests", async () => {
      const { vault, second } = await history();
      expect(await vault.askDecision({ ...ASK, question: " OLD\n 7? " })).toMatchObject({ existing: true, decision: { id: "old-007" } });
      expect(bulky()).toBe(1);
      expect(await vault.askDecision({ ...ASK, key: "key-9", question: "Reworded?" })).toMatchObject({ existing: true, decision: { id: "old-009" } });
      expect(bulky()).toBe(2);
      // A keyed request is not repeated by its text, and case folds beyond ASCII.
      expect((await vault.askDecision({ ...ASK, question: "Old 9?" })).existing).toBe(false);
      expect(await vault.askDecision({ ...ASK, question: "größe ändern?", askedBy: "lane-b" })).toMatchObject({ existing: true, decision: { id: second } });
      expect(bulky()).toBe(2);
      // Of 300 old questions, only the two repeated ones left SQLite.
      expect(read.filter((r) => String(r.question ?? "").startsWith("Old ")).map((r) => r.id)).toEqual(["old-007", "old-009"]);
    });

    it("counts decisions on the board without reading any decision's fields", async () => {
      const { vault, db, first } = await history();
      db.prepare(`DELETE FROM concept WHERE id LIKE 'old-%'`).run();
      const count = () => vault.listTasks({}).tasks.find((t) => t.id === "t1")!.decisionCount;
      expect(count()).toBe(2); // the answered one and the plain one; not the pending ones
      expect(bulky()).toBe(0);
      expect(read.some((r) => "fields_json" in r && r.fields_json)).toBe(false);
      await vault.answerDecision({ id: first, option: "yes" });
      expect(count()).toBe(3);
    });
  });
});
