/**
 * Dreaming end to end through the REAL VaultDO class: its `ctx.storage.sql` is
 * a better-sqlite3 database behind a minimal SqlStorage shim (exec → cursor
 * with toArray/one), and the alarm API is an in-memory slot. Covers the
 * acceptance flow: seeded duplicates + task outcome → one `dream run` merges
 * (edges redirected) and promotes, writes a diary entry, and `dream revert`
 * restores the prior state exactly; the loss rail rejects; no AI ⇒ light only.
 */
import Database from "better-sqlite3";
import { dreamOutputSchema } from "@brainz/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultDO } from "./vault-do";
import { VAULT_ID_HEADER } from "./do-helpers";
import { KILL_SWITCH_FLAG, recordDreamSpend, saveLlmKey, utcDay } from "./dream-budget";
import { fakeD1, seedMember, seedOwner } from "./fake-d1.testutil.js";
import { vaultClient } from "./vault-client";
import { namespaceOf } from "./vault-do-fixtures.testutil";
import type { DreamPlan } from "@brainz/engine";

/** Test seam: lets a test edit the plan planDeep returns (a dream write the planner can't produce yet, e.g. a retype). */
const planHook = vi.hoisted(() => ({ edit: null as ((plan: DreamPlan) => void) | null }));
vi.mock("@brainz/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@brainz/engine")>();
  return {
    ...actual,
    planDeep: (...args: Parameters<typeof actual.planDeep>) => {
      const plan = actual.planDeep(...args);
      planHook.edit?.(plan);
      return plan;
    },
  };
});

function fakeState() {
  const db = new Database(":memory:");
  let alarm: number | null = null;
  let ready: Promise<unknown> = Promise.resolve();
  const sql = {
    exec(query: string, ...binds: unknown[]) {
      const stmt = db.prepare(query);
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
      getAlarm: async () => alarm,
      setAlarm: async (t: number | Date) => {
        alarm = typeof t === "number" ? t : t.getTime();
      },
      deleteAlarm: async () => {
        alarm = null;
      },
      deleteAll: async () => {},
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  return { state, ready: () => ready, alarm: () => alarm, db };
}

const PROPOSALS = {
  merges: [{ keep: "session-refresh", drop: "session-refreshing", confidence: 0.95 }],
  promotions: [
    {
      task: "task-rate-limit",
      title: "Signup rate limit",
      type: "constraint",
      body: "Signups are capped at 5 per IP per hour.",
      confidence: 0.9,
    },
  ],
  themes: ["session lifetime"],
};

/** Workers AI fake: embeddings fail (lexical duplicate detection), chat returns the proposals. */
function fakeAi(proposals: unknown = PROPOSALS) {
  return {
    calls: [] as string[],
    async run(model: string) {
      this.calls.push(model);
      if (model.includes("bge")) throw new Error("no embeddings in tests");
      return { response: JSON.stringify(proposals) };
    },
  };
}

async function seededVault(env: unknown, vaultId = "v1") {
  const fake = fakeState();
  const vault = new VaultDO(fake.state as never, env);
  await fake.ready();
  // Worker → DO calls carry the vault id; the DO bills dreams to its owner.
  await vault.fetch(
    new Request("https://vault-do/stats", { method: "POST", headers: { [VAULT_ID_HEADER]: vaultId }, body: "{}" }),
  );
  await vault.upsertConcept({ id: "auth", title: "Auth", type: "domain", body: "Authentication domain." });
  await vault.upsertConcept({
    id: "session-refresh",
    title: "Session refresh",
    type: "feature",
    body: "Session tokens rotate every 15 minutes.",
    relations: { part_of: ["auth"] },
  });
  await vault.upsertConcept({
    id: "session-refreshing",
    title: "Session Refresh",
    type: "feature",
    body: "Tokens rotate on a 15 minute schedule.",
    codeAreas: ["src/session.ts"],
    // Orphan guard: the duplicate links to a third concept too, so merging it
    // away never leaves anything edgeless (and it isn't an orphan before).
    relations: { part_of: ["auth"] },
  });
  await vault.upsertConcept({
    id: "login-flow",
    title: "Login flow",
    type: "workflow",
    body: "Sign in, then [[session-refreshing]] keeps you in.",
    relations: { depends_on: ["session-refreshing"] },
  });
  await vault.upsertConcept({
    id: "task-rate-limit",
    title: "Rate limit signups",
    type: "task",
    body: "Add a rate limit.",
    // Orphan guard: a done task counts like any concept, so it needs an edge.
    relations: { part_of: ["auth"] },
  });
  await vault.completeTask({ id: "task-rate-limit", outcome: "Signups are capped at 5 per IP per hour." });
  return { vault, ...fake };
}

/** Env with a D1 control plane where u1 owns vault v1 (the seeded vault). */
function billed(extra: Record<string, unknown> = {}) {
  const d1 = fakeD1();
  seedOwner(d1, "u1", "v1");
  seedMember(d1, "v1", "u1", "owner");
  return { d1, env: { DB: d1, BYOK_ENCRYPTION_KEY: "test-secret", ...extra } };
}

/** Everything a revert must restore: concept rows + edges (embeddings/FTS are derived). */
function dump(db: Database.Database) {
  return {
    concepts: db.prepare("SELECT * FROM concept ORDER BY id").all(),
    edges: db.prepare("SELECT * FROM edge ORDER BY from_id, to_id, relation").all(),
  };
}

describe("VaultDO dreaming", () => {
  it("arms the nightly alarm on construction", async () => {
    const { alarm, vault } = await seededVault({});
    expect(alarm()).not.toBeNull();
    const status = await vault.dreamStatus();
    expect(dreamOutputSchema.safeParse(status).success).toBe(true);
    expect(status).toMatchObject({ enabled: true, cadenceHours: 24, llm: null, inFlight: null });
  });

  it("a lane move during the dream survives the dream's relation write (merged onto the current row)", async () => {
    let vaultRef: VaultDO | null = null;
    const ai = {
      async run(model: string) {
        if (model.includes("bge")) throw new Error("no embeddings in tests");
        // After the snapshot, before the write: a runner moves the task to review.
        vaultRef!.setLane({ id: "login-task", lane: { branch: "moved" }, state: "review" });
        return { response: JSON.stringify(PROPOSALS) };
      },
    };
    const { vault } = await seededVault(billed({ AI: ai }).env);
    vaultRef = vault;
    // The task takes login-flow's place in the redirect (keeps the dream inside the default loss rail).
    vault.deleteConcept("login-flow");
    await vault.upsertConcept({
      id: "login-task",
      title: "Login task",
      type: "task",
      body: "Uses [[session-refreshing]].",
      tags: ["ready", "job-running"],
      relations: { depends_on: ["session-refreshing"] },
    });
    vault.setLane({ id: "login-task", lane: { branch: "first" } });
    const run = await vault.dreamRun();
    expect(run.status).toBe("done");
    expect(run.entry?.status).toBe("applied");
    const t = vault.getConcept("login-task").concept!;
    // The dream redirected the edge…
    expect(t.neighbors).toContainEqual(expect.objectContaining({ id: "session-refresh", relation: "depends_on" }));
    // …and kept what the runner wrote meanwhile.
    expect(t.tags).toEqual(["ready", "job-review"]);
    expect(t.lane?.branch).toBe("moved");
  });

  it("one run merges duplicates, redirects edges, promotes an outcome; revert restores exactly", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    const before = dump(db);

    const run = await vault.dreamRun();
    expect(dreamOutputSchema.safeParse(run).success).toBe(true);
    expect(run.status).toBe("done");
    expect(run.entry?.status).toBe("applied");
    expect(run.entry?.deep).toMatchObject({ merged: 1, promoted: 1 });

    expect(vault.getConcept("session-refreshing").concept).toBeNull();
    const keep = vault.getConcept("session-refresh").concept!;
    expect(keep.codeAreas).toEqual(["src/session.ts"]);
    expect(keep.neighbors).toContainEqual(
      expect.objectContaining({ id: "login-flow", relation: "depends_on", direction: "in" }),
    );
    const edges = db.prepare("SELECT from_id, to_id, relation FROM edge").all();
    expect(edges).not.toContainEqual(expect.objectContaining({ to_id: "session-refreshing" }));
    expect(vault.getConcept("signup-rate-limit").concept).toMatchObject({
      type: "constraint",
      tags: ["dreamed"],
    });
    expect((await vault.search({ query: "capped", mode: "keyword" })).hits.map((h) => h.id)).toContain(
      "signup-rate-limit",
    );

    const diary = vault.dreamDiary(5);
    expect(dreamOutputSchema.safeParse(diary).success).toBe(true);
    expect(diary.entries[0].id).toBe(run.id);
    expect(vault.stats().lastDreamAt).toBe(run.entry?.startedAt);

    const reverted = await vault.dreamRevert(run.id!);
    expect(reverted).toEqual({ id: run.id, reverted: true, restored: 4, conflicts: [] });
    expect(dump(db)).toEqual(before);
    expect(vault.dreamDiary(1).entries[0]).toMatchObject({ status: "reverted" });
    await expect(vault.dreamRevert(run.id!)).rejects.toThrow(/already reverted/);
  });

  it("a merge whose referrer sorts after the dropped concept applies (ops run unguarded) and reverts", async () => {
    const { vault } = await seededVault(billed({ AI: fakeAi() }).env);
    // zz-flow's only edge is to the duplicate that the merge drops; its redirect
    // op comes after the delete op, so a per-op orphan check would refuse it.
    await vault.upsertConcept({
      id: "zz-flow",
      title: "ZZ flow",
      type: "workflow",
      body: "Uses the refresh.",
      relations: { depends_on: ["session-refreshing"] },
    });
    // Enough of a vault that the loss rail allows the 4 touched concepts (20% of 20+).
    // Distinct words, so no filler pair looks like a duplicate.
    const words = ["amber", "basalt", "cobalt", "dune", "ember", "fjord", "garnet", "harbor", "indigo", "jasper", "kelp", "lagoon", "mesa", "nectar", "onyx", "prism"];
    for (const w of words) {
      await vault.upsertConcept({ id: `term-${w}`, title: `Term ${w}`, type: "glossary", body: `About ${w} things.`, relations: { part_of: ["auth"] } });
    }
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("applied");
    expect(run.entry?.deep).toMatchObject({ merged: 1 });
    expect(vault.getConcept("session-refreshing").concept).toBeNull();
    expect(vault.graph().edges).toContainEqual({ from: "zz-flow", to: "session-refresh", relation: "depends_on" });
    expect(vault.stats().orphans).toBe(0);
    const reverted = await vault.dreamRevert(run.id!);
    expect(reverted.reverted).toBe(true);
    expect(vault.getConcept("session-refreshing").concept).not.toBeNull();
  });

  it("a concept written during REM, linked only to the merged-away duplicate, is redirected, never orphaned", async () => {
    // The model call is where the sweep awaits; another writer lands there.
    let vaultRef: VaultDO | null = null;
    let wrote = false;
    const ai = fakeAi();
    const env = billed({
      AI: {
        calls: ai.calls,
        async run(model: string) {
          if (!model.includes("bge") && !wrote && vaultRef) {
            wrote = true;
            await vaultRef.upsertConcept({
              id: "late-flow",
              title: "Late flow",
              type: "workflow",
              body: "Written while the dream was thinking.",
              relations: { depends_on: ["session-refreshing"] },
            });
          }
          return ai.run(model);
        },
      },
    }).env;
    const { vault } = await seededVault(env);
    vaultRef = vault;
    // Room under the loss rail for the extra touched concept.
    for (const w of ["amber", "basalt", "cobalt", "dune", "ember", "fjord", "garnet", "harbor", "indigo", "jasper", "kelp", "lagoon", "mesa", "nectar", "onyx", "prism"]) {
      await vault.upsertConcept({ id: `term-${w}`, title: `Term ${w}`, type: "glossary", body: `About ${w} things.`, relations: { part_of: ["auth"] } });
    }
    const run = await vault.dreamRun();
    expect(wrote).toBe(true);
    expect(run.entry?.deep).toMatchObject({ merged: 1 });
    expect(vault.getConcept("session-refreshing").concept).toBeNull();
    expect(vault.graph().edges).toContainEqual({ from: "late-flow", to: "session-refresh", relation: "depends_on" });
    expect(vault.stats().orphans).toBe(0);
  });

  it("refuses to revert over later edits", async () => {
    const { vault } = await seededVault(billed({ AI: fakeAi() }).env);
    const run = await vault.dreamRun();
    await new Promise((r) => setTimeout(r, 2));
    await vault.upsertConcept({
      id: "login-flow",
      title: "Login flow",
      // Keeps its link: dropping login-flow's only edge would be refused by the orphan guard.
      body: "Rewritten by an agent. Uses [[session-refresh]].",
    });
    const res = await vault.dreamRevert(run.id!);
    expect(res).toMatchObject({ reverted: false, conflicts: ["login-flow"] });
  });

  it("rejects a sweep over the loss threshold and writes nothing", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    vault.dreamOptions = { minTouchAllowance: 1 };
    const before = dump(db).concepts;
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("rejected");
    expect(run.entry?.markdown).toContain("loss threshold");
    expect(dump(db).concepts).toEqual(before);
  });

  it("without an AI binding: diary entry with REM/deep skipped, vault untouched", async () => {
    const { vault, db } = await seededVault({});
    const before = dump(db);
    const run = await vault.dreamRun();
    expect(run.entry).toMatchObject({
      status: "light-only",
      rem: { status: "skipped" },
      deep: { status: "skipped" },
      light: { duplicates: 1, outcomes: 1 },
    });
    expect(dump(db)).toEqual(before);
    // Nothing changed since: the next sweep is idle and writes no entry.
    expect((await vault.dreamRun()).status).toBe("idle");
    expect(vault.dreamDiary().count).toBe(1);
  });

  it("chunks a sweep across alarm invocations with a checkpoint", async () => {
    const ai = fakeAi();
    const { vault } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = { lightBatch: 1 };
    await vault.alarm();
    const mid = await vault.dreamStatus();
    expect(mid.inFlight).toMatchObject({ phase: "light" });
    for (let i = 0; i < 10 && (await vault.dreamStatus()).inFlight; i++) await vault.alarm();
    const done = await vault.dreamStatus();
    expect(done.inFlight).toBeNull();
    expect(done.lastEntry).toMatchObject({ trigger: "alarm", status: "applied" });
  });

  it("configure turns dreaming off (no alarm) and clamps the cadence", async () => {
    const { vault, alarm } = await seededVault({});
    const off = await vault.dreamConfigure({ enabled: false, cadenceHours: 500 });
    expect(off).toMatchObject({ enabled: false, cadenceHours: 168, nextDreamAt: null });
    expect(alarm()).toBeNull();
    const on = await vault.dreamConfigure({ enabled: true });
    expect(on.nextDreamAt).not.toBeNull();
  });
});

describe("VaultDO dreaming spend controls", () => {
  // A frozen clock: the ledger's UTC day can't roll over mid-test, and every
  // sweep starts and finishes at the same instant, so a dream's own writes are
  // not "changed since" its start (with a ticking clock the next sweep stages
  // them and is not idle — the flake this replaced).
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("meters Workers AI spend to the owner's daily ledger and reports it in status", async () => {
    const { d1, env } = billed({ AI: fakeAi() });
    const { vault } = await seededVault(env);
    const before = await vault.dreamStatus();
    expect(dreamOutputSchema.safeParse(before).success).toBe(true);
    expect(before).toMatchObject({
      provider: "workers-ai",
      killSwitch: "off",
      spend: { usd: 0, capUsd: 1, remainingUsd: 1 },
    });
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("applied");
    const row = d1.db.prepare(`SELECT usd_micros, calls FROM dream_spend WHERE user_id = 'u1'`).get() as {
      usd_micros: number;
      calls: number;
    };
    expect(row.calls).toBe(1);
    expect(row.usd_micros).toBeGreaterThan(0);
    expect((await vault.dreamStatus()).spend?.usd).toBeCloseTo(row.usd_micros / 1e6, 6);
  });

  it("over budget: light-only with reason budget, no LLM call, and REM is retried next sweep", async () => {
    const ai = fakeAi();
    const { d1, env } = billed({ AI: ai });
    await recordDreamSpend(d1, "u1", utcDay(new Date()), 1, 10);
    const { vault, db } = await seededVault(env);
    const before = dump(db);
    const run = await vault.dreamRun();
    expect(run.entry).toMatchObject({ status: "light-only", rem: { status: "skipped", calls: 0 } });
    expect(run.entry?.rem.reason).toMatch(/^budget: /);
    expect(run.entry?.markdown).toContain("budget");
    expect(ai.calls.filter((m) => !m.includes("bge"))).toEqual([]);
    expect(dump(db)).toEqual(before);

    // Nothing changed, but REM is owed: the next sweep re-stages the same material.
    d1.db.prepare(`DELETE FROM dream_spend`).run();
    const retry = await vault.dreamRun();
    expect(retry.status).toBe("done");
    expect(retry.entry).toMatchObject({ status: "applied", deep: { merged: 1, promoted: 1 } });
    // Once REM ran, the backlog is cleared.
    expect((await vault.dreamRun()).status).toBe("idle");
  });

  it("kill switch: REM skipped as disabled; status reports it", async () => {
    const ai = fakeAi();
    const { d1, env } = billed({ AI: ai });
    d1.db.prepare(`INSERT INTO control_flag (key, value, updated_at) VALUES (?, 'workers-ai', 0)`).run(KILL_SWITCH_FLAG);
    const { vault } = await seededVault(env);
    expect(await vault.dreamStatus()).toMatchObject({ killSwitch: "workers-ai", provider: null, llm: null });
    const run = await vault.dreamRun();
    expect(run.entry?.rem.reason).toMatch(/^disabled: /);
    expect(run.entry?.status).toBe("light-only");
    expect(ai.calls.filter((m) => !m.includes("bge"))).toEqual([]);
  });

  it("BYOK: a failing key is recorded as llm-error and never falls back to Workers AI", async () => {
    const ai = fakeAi();
    const { d1, env } = billed({ AI: ai });
    await saveLlmKey(d1, "test-secret", "u1", { provider: "anthropic", apiKey: "sk-ant-api03-badbadbadbad" });
    const { vault } = await seededVault(env);
    vault.dreamFetch = (async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const status = await vault.dreamStatus();
    expect(status.provider).toBe("byok:anthropic");
    expect(dreamOutputSchema.safeParse(status).success).toBe(true);
    const run = await vault.dreamRun();
    expect(run.entry?.rem.status).toBe("skipped");
    expect(run.entry?.rem.reason).toMatch(/^llm-error: /);
    expect(ai.calls.filter((m) => !m.includes("bge"))).toEqual([]);
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM dream_spend`).get()).toEqual({ n: 0 });
  });

  it.each(["removed", "demoted"])("BYOK: a %s creator's key never sees the vault; REM runs on Workers AI", async (how) => {
    const ai = fakeAi();
    const { d1, env } = billed({ AI: ai });
    await saveLlmKey(d1, "test-secret", "u1", {
      provider: "openai",
      apiKey: "sk-anything1",
      baseUrl: "https://alice.example/v1",
      model: "x",
    });
    const { vault } = await seededVault(env);
    const urls: string[] = [];
    vault.dreamFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    expect((await vault.dreamStatus()).provider).toBe("byok:openai");

    if (how === "removed") d1.db.prepare(`DELETE FROM vault_member WHERE user_id = 'u1'`).run();
    else d1.db.prepare(`UPDATE vault_member SET role = 'editor' WHERE user_id = 'u1'`).run();

    expect((await vault.dreamStatus()).provider).toBe("workers-ai");
    const run = await vault.dreamRun();
    expect(urls).toEqual([]);
    expect(run.entry?.status).toBe("applied");
    expect(ai.calls.filter((m) => !m.includes("bge"))).toHaveLength(1);

    // "The owner's own key only" never falls back: no REM at all.
    await vault.dreamConfigure({ llm: { provider: "byok" } });
    expect((await vault.dreamStatus()).provider).toBeNull();
  });
});

describe("VaultDO dreaming: one step at a time", () => {
  afterEach(() => {
    planHook.edit = null;
    vi.useRealTimers();
  });

  /** Workers AI fake whose chat calls record their prompt and wait until released; `onCall` runs first. */
  function gatedAi() {
    const waiting: (() => void)[] = [];
    const ai = {
      prompts: [] as string[],
      held: false,
      onCall: null as (() => Promise<unknown>) | null,
      async run(model: string, inputs: Record<string, unknown>) {
        if (model.includes("bge")) throw new Error("no embeddings in tests");
        ai.prompts.push((inputs.messages as { content: string }[])[1].content);
        await ai.onCall?.();
        if (ai.held) await new Promise<void>((resolve) => waiting.push(resolve));
        return { response: JSON.stringify(PROPOSALS) };
      },
      release() {
        ai.held = false;
        for (const resolve of waiting.splice(0)) resolve();
      },
    };
    return ai;
  }

  /** Wait (real time, up to 5 s) until `ready`, then for whatever else is due to settle. */
  const settle = async (ready: () => boolean = () => true) => {
    for (let i = 0; i < 1000 && !ready(); i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
  };
  const HOUR = 3_600_000;
  const dreamRows = (db: Database.Database) =>
    db.prepare(`SELECT id, status, preimage_json FROM dream`).all() as { id: string; status: string; preimage_json: string }[];
  const checkpoint = (db: Database.Database) => db.prepare(`SELECT value FROM meta WHERE key = 'dream_checkpoint'`).get();

  /** One changed concept per REM chunk (4 chunks) and one call per step, so a sweep needs several REM steps. */
  const CHUNKED = { remChangedPerCall: 1, maxLlmCallsPerStep: 1 };

  it("a manual run, a retried run and the alarm overlapping never run a chunk twice, and every write has a preimage", async () => {
    const ai = gatedAi();
    const { vault, db, alarm } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    expect((await vault.dreamStatus()).inFlight?.phase).toBe("rem");
    const before = dump(db);

    ai.held = true;
    const run = vault.dreamRun();
    await settle(() => ai.prompts.length === 2);
    const nightly = vault.alarm();
    const retried = vault.dreamRun();
    await settle();
    ai.release();
    const results = await Promise.all([run, retried, nightly]);
    for (let i = 0; i < 10 && (await vault.dreamStatus()).inFlight; i++) await vault.alarm();

    expect(ai.prompts).toHaveLength(4);
    expect(new Set(ai.prompts).size).toBe(4);
    expect(dreamOutputSchema.safeParse(results[1]).success).toBe(true);
    expect(results[1]).toMatchObject({ status: "in-progress", id: results[0].id });
    expect(checkpoint(db)).toBeUndefined();
    expect(alarm()).not.toBeNull();
    const rows = dreamRows(db);
    expect(rows).toHaveLength(1);
    expect(await vault.dreamRevert(rows[0].id)).toMatchObject({ reverted: true, conflicts: [] });
    expect(dump(db)).toEqual(before);
  });

  it("two overlapping first steps start one sweep", async () => {
    const ai = gatedAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    ai.held = true;
    const runs = [vault.dreamRun(), vault.dreamRun()];
    await settle(() => ai.prompts.length > 0);
    ai.release();
    expect((await Promise.all(runs)).map((r) => r.status).sort()).toEqual(["done", "in-progress"]);
    expect(ai.prompts).toHaveLength(1);
    expect(dreamRows(db)).toHaveLength(1);
  });

  it("a step that never returns loses its lease after a while, and writes nothing if it comes back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const ai = gatedAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    ai.held = true;
    const hung = vault.dreamRun();
    await settle(() => ai.prompts.length > 0);
    expect((await vault.dreamRun()).status).toBe("in-progress");
    vi.setSystemTime(new Date("2026-06-15T12:16:00.000Z"));
    ai.held = false;
    expect((await vault.dreamRun()).status).toBe("done");
    const after = dump(db);
    ai.release();
    expect((await hung).status).toBe("idle");
    expect(dreamRows(db)).toHaveLength(1);
    expect(checkpoint(db)).toBeUndefined();
    expect(dump(db)).toEqual(after);
  });

  it("a run hung on an embedding after its writes: the dream is on record, a later run doesn't repeat it, revert works", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    let hold = false;
    const waiting: (() => void)[] = [];
    const ai = {
      async run(model: string) {
        if (!model.includes("bge")) return { response: JSON.stringify(PROPOSALS) };
        if (hold) await new Promise<void>((resolve) => waiting.push(resolve));
        throw new Error("no embeddings in tests");
      },
    };
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    const before = dump(db);
    hold = true;
    const hung = vault.dreamRun();
    await settle(() => waiting.length > 0);
    expect(waiting).toHaveLength(1);
    expect(dreamRows(db)).toHaveLength(1);
    hold = false;
    vi.setSystemTime(new Date("2026-06-15T12:16:00.000Z"));
    await vault.dreamRun();
    for (const resolve of waiting.splice(0)) resolve();
    const run = await hung;
    expect(run.entry?.status).toBe("applied");
    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    expect(dump(db)).toEqual(before);
  });

  it("a retry during the first step names the sweep in flight", async () => {
    const ai = gatedAi();
    const { vault } = await seededVault(billed({ AI: ai }).env);
    ai.held = true;
    const run = vault.dreamRun();
    await settle(() => ai.prompts.length > 0);
    const retry = await vault.dreamRun();
    ai.release();
    expect(retry.id).toBe((await run).id);
    expect(retry.id).not.toBeNull();
    expect(retry.phase).toBe("rem");
  });

  it("a run that takes over a hung one doesn't pay for its answered chunks again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const ai = gatedAi();
    const { vault } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    ai.onCall = async () => {
      if (ai.prompts.length === 2) ai.held = true;
    };
    const hung = vault.dreamRun();
    await settle(() => ai.prompts.length === 2);
    expect(ai.prompts).toHaveLength(2);
    ai.held = false;
    ai.onCall = null;
    vi.setSystemTime(new Date("2026-06-15T12:16:00.000Z"));
    expect((await vault.dreamRun()).status).toBe("done");
    expect(ai.prompts.filter((p) => p === ai.prompts[0])).toHaveLength(1);
    expect(ai.prompts).toHaveLength(5);
    ai.release();
    expect((await hung).status).toBe("idle");
  });

  it("out of budget after paid calls: the sweep waits for the next day and goes on from the next chunk", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const { vault, db, alarm } = await seededVault(env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    // After the first answer another vault of the owner uses up the day.
    ai.onCall = async () => {
      if (ai.prompts.length === 1) await recordDreamSpend(d1, "u1", "2026-06-15", 0.9999, 1);
    };
    const midnight = Date.parse("2026-06-16T00:00:00.000Z");
    const first = await vault.dreamRun();
    expect(first).toMatchObject({ status: "in-progress", phase: "rem" });
    expect(ai.prompts).toHaveLength(1);
    expect(dreamRows(db)).toEqual([]);
    expect(alarm()).toBe(midnight);
    // Trying again the same day costs nothing and keeps waiting.
    expect(await vault.dreamRun()).toMatchObject({ status: "in-progress", id: first.id });
    await vault.dreamConfigure({ cadenceHours: 12 });
    expect(ai.prompts).toHaveLength(1);
    expect(alarm()).toBe(midnight);

    vi.setSystemTime(new Date(midnight));
    await vault.alarm();
    for (let i = 0; i < 5 && (await vault.dreamStatus()).inFlight; i++) await vault.alarm();
    expect(ai.prompts).toHaveLength(4);
    expect(new Set(ai.prompts).size).toBe(4);
    expect(dreamRows(db)).toMatchObject([{ id: first.id, status: "applied" }]);
  });

  it("the kill switch and a phase turned off during a call count from the next call", async () => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const { vault } = await seededVault(env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    ai.onCall = async () => {
      if (ai.prompts.length === 1) await vault.dreamConfigure({ phases: { links: false } });
      else d1.db.prepare(`INSERT INTO control_flag (key, value, updated_at) VALUES (?, 'all', 0)`).run(KILL_SWITCH_FLAG);
    };
    const run = await vault.dreamRun();
    expect(ai.prompts).toHaveLength(2);
    expect(JSON.parse(ai.prompts[0]).off).toBeUndefined();
    expect(JSON.parse(ai.prompts[1]).off).toEqual(["links"]);

    // Two answers are paid for: the sweep waits, and goes on once the switch is cleared.
    expect(run.status).toBe("in-progress");
    expect((await vault.dreamRun()).status).toBe("in-progress");
    expect(ai.prompts).toHaveLength(2);
    d1.db.prepare(`DELETE FROM control_flag`).run();
    ai.onCall = null;
    expect((await vault.dreamRun()).entry).toMatchObject({ id: run.id, rem: { status: "ok", calls: 4 } });
    expect(new Set(ai.prompts).size).toBe(4);
  });

  it("a backlog bigger than a day's budget is finished over days: no chunk sent twice, every day under the cap", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ai = gatedAi();
    const cap = 0.0046;
    const { d1, env } = billed({ AI: ai, DREAM_DAILY_USD_PER_ACCOUNT: String(cap) });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const { vault, db } = await seededVault(env);
    vault.dreamOptions = { remChangedPerCall: 1, maxLlmCallsPerStep: 1 };
    const sentByDay: number[] = [];
    for (let day = 15; day < 22 && dreamRows(db).length === 0; day++) {
      vi.setSystemTime(new Date(`2026-06-${day}T12:00:00.000Z`));
      await vault.dreamRun();
      sentByDay.push(new Set(ai.prompts).size);
    }
    expect(sentByDay.length).toBeGreaterThan(1);
    expect(sentByDay).toEqual([...new Set(sentByDay)]);
    expect(ai.prompts).toHaveLength(4);
    expect(new Set(ai.prompts).size).toBe(4);
    expect(vault.dreamDiary(1).entries[0].rem.status).toBe("ok");
    const days = d1.db.prepare(`SELECT usd_micros FROM dream_spend`).all() as { usd_micros: number }[];
    expect(days).toHaveLength(sentByDay.length);
    for (const d of days) expect(d.usd_micros).toBeLessThanOrEqual(cap * 1e6);
  });

  it.each(["first", "last"])("a chunk that can never fit the daily cap (%s) is passed over; the others are sent, once", async (place) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const ai = gatedAi();
    const { env } = billed({ AI: ai, DREAM_DAILY_USD_PER_ACCOUNT: "0.0055" });
    const { vault, db } = await seededVault(env);
    // 12 long notes fill the chunk before or after the seeded concepts' one.
    const prefix = place === "first" ? "a-long" : "z-long";
    for (let i = 0; place === "last" && i < 8; i++) {
      await vault.upsertConcept({ id: `b-${i}`, title: `Short ${i}`, type: "glossary", body: `${i}`, relations: { part_of: ["auth"] } });
    }
    for (let i = 0; i < 12; i++) {
      await vault.upsertConcept({ id: `${prefix}-${i}`, title: `Long ${i}`, type: "glossary", body: `${i} ${"語".repeat(600)}`, relations: { part_of: ["auth"] } });
    }
    vault.dreamOptions = { duplicateLexical: 1.1, remChangedPerCall: 12 };
    let run = await vault.dreamRun();
    for (let day = 16; day < 20 && run.status === "in-progress"; day++) {
      vi.setSystemTime(new Date(`2026-06-${day}T12:00:00.000Z`));
      run = await vault.dreamRun();
    }
    expect(run.entry?.rem).toMatchObject({ status: "ok", reason: expect.stringMatching(/^budget: one call/) });
    expect(run.entry?.markdown).toContain("not sent");
    expect(dreamOutputSchema.safeParse(run).success).toBe(true);
    expect(ai.prompts.some((p) => p.includes('"auth"'))).toBe(true);
    expect(new Set(ai.prompts).size).toBe(ai.prompts.length);
    expect(db.prepare(`SELECT value FROM meta WHERE key = 'dream_backlog_since'`).get()).toBeUndefined();
  });

  it("a cap lowered to 0 ends a sweep in flight instead of pausing it for good", async () => {
    const ai = gatedAi();
    const { env } = billed({ AI: ai });
    const { vault, state, ready } = await seededVault(env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    const zero = new VaultDO(state as never, { ...env, DREAM_DAILY_USD_PER_ACCOUNT: "0" });
    await ready();
    zero.dreamOptions = CHUNKED;
    const run = await zero.dreamRun();
    expect(run.entry).toMatchObject({ status: "light-only", rem: { reason: "budget: no daily dream budget is set" } });
    expect(ai.prompts).toHaveLength(1);
  });

  it("a concept edited while the sweep was paused isn't merged away by the older proposal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const { vault } = await seededVault(env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    d1.db.prepare(`INSERT INTO control_flag (key, value, updated_at) VALUES (?, 'all', 0)`).run(KILL_SWITCH_FLAG);
    expect((await vault.dreamRun()).status).toBe("in-progress");
    vi.setSystemTime(new Date("2026-06-16T12:00:00.000Z"));
    await vault.upsertConcept({ id: "session-refreshing", title: "Session audit", type: "feature", body: "Who signed in, and when." });
    d1.db.prepare(`DELETE FROM control_flag`).run();
    const run = await vault.dreamRun();
    expect(run.entry).toMatchObject({ rem: { status: "ok" }, deep: { merged: 0 } });
    expect(vault.getConcept("session-refreshing").concept?.title).toBe("Session audit");
  });

  it("a checkpoint from before text marks is staged again from the same point", async () => {
    const ai = gatedAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    const saved = JSON.parse((checkpoint(db) as { value: string }).value);
    delete saved.light.marks;
    db.prepare(`UPDATE meta SET value = ? WHERE key = 'dream_checkpoint'`).run(JSON.stringify(saved));
    const run = await vault.dreamRun();
    expect(run.entry).toMatchObject({ status: "applied", rem: { status: "ok", calls: 4 }, deep: { merged: 1, promoted: 1 } });
  });

  it.each(["over budget", "kill switch"])("a paid sweep with nothing left to ask finishes at once (%s)", async (why) => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const { vault, db } = await seededVault(env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    const saved = JSON.parse((checkpoint(db) as { value: string }).value);
    for (const list of ["changed", "outcomes", "duplicates"]) saved.light[list] = saved.light[list].slice(0, 1);
    saved.light.changed.push("gone-1", "gone-2");
    saved.rem.chunks = 3;
    db.prepare(`UPDATE meta SET value = ? WHERE key = 'dream_checkpoint'`).run(JSON.stringify(saved));
    if (why === "over budget") await recordDreamSpend(d1, "u1", utcDay(new Date()), 5, 0);
    else d1.db.prepare(`INSERT INTO control_flag (key, value, updated_at) VALUES (?, 'all', 0)`).run(KILL_SWITCH_FLAG);
    const run = await vault.dreamRun();
    expect(run).toMatchObject({ status: "done", entry: { status: "applied", rem: { status: "ok", calls: 1 } } });
    expect(ai.prompts).toHaveLength(1);
  });

  it("a concept deleted while a call reserves its budget isn't sent", async () => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    let remove = async (): Promise<unknown> => undefined;
    const { vault } = await seededVault({ ...env, DB: whileReserving(d1, () => remove()) });
    remove = async () => vault.deleteConcept("task-rate-limit");
    expect((await vault.dreamRun()).entry?.rem).toMatchObject({ status: "ok", calls: 1 });
    expect(ai.prompts[0]).not.toContain("capped");
    expect(d1.db.prepare(`SELECT calls FROM dream_spend`).get()).toEqual({ calls: 1 });
  });

  it("the kill switch thrown while a call reserves its budget stops that call and refunds it", async () => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const flip = async () => d1.db.prepare(`INSERT INTO control_flag (key, value, updated_at) VALUES (?, 'all', 0)`).run(KILL_SWITCH_FLAG);
    const { vault } = await seededVault({ ...env, DB: whileReserving(d1, flip) });
    expect((await vault.dreamRun()).entry?.rem.reason).toMatch(/^disabled: /);
    expect(ai.prompts).toEqual([]);
    expect(d1.db.prepare(`SELECT usd_micros, calls FROM dream_spend`).get()).toEqual({ usd_micros: 0, calls: 0 });
  });

  /** The control plane, running `hook` while a budget reservation is on its way back. */
  function whileReserving(d1: ReturnType<typeof fakeD1>, hook: () => Promise<unknown>) {
    let done = false;
    return {
      ...d1,
      prepare: (query: string) => ({
        bind: (...values: unknown[]) => {
          const stmt = d1.prepare(query).bind(...values);
          return {
            ...stmt,
            async first<T>() {
              const row = await stmt.first<T>();
              if (!done && query.includes("INSERT INTO dream_spend")) {
                done = true;
                await hook();
              }
              return row;
            },
          };
        },
      }),
    };
  }

  it("a phase turned off while a call reserves its budget is not asked for", async () => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    let configure = async (): Promise<unknown> => undefined;
    const { vault } = await seededVault({ ...env, DB: whileReserving(d1, () => configure()) });
    configure = () => vault.dreamConfigure({ phases: { merges: false } });
    await vault.dreamRun();
    expect(ai.prompts.map((p) => JSON.parse(p).off)).toEqual([["merges"]]);
  });

  it("a provider changed during the first lookup is used, not the stale refusal", async () => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    let onLookup: (() => Promise<unknown>) | null = null;
    const DB = {
      ...d1,
      prepare: (query: string) => ({
        bind: (...values: unknown[]) => ({
          ...d1.prepare(query).bind(...values),
          async first<T>() {
            const row = await d1.prepare(query).bind(...values).first<T>();
            const hook = onLookup;
            if (hook && query.includes("FROM llm_key")) {
              onLookup = null;
              await hook();
            }
            return row;
          },
        }),
      }),
    };
    const { vault } = await seededVault({ ...env, DB });
    await vault.dreamConfigure({ llm: { provider: "byok" } });
    onLookup = () => vault.dreamConfigure({ llm: { provider: "workers-ai" } });
    expect((await vault.dreamRun()).entry?.rem).toMatchObject({ status: "ok", calls: 1 });
  });

  it("a refusal that comes back after midnight doesn't wait another day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const { vault, alarm, state, ready } = await seededVault(env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    await recordDreamSpend(d1, "u1", "2026-06-15", 0.9999 - (d1.db.prepare(`SELECT usd_micros AS n FROM dream_spend`).get() as { n: number }).n / 1e6, 0);
    vi.setSystemTime(new Date("2026-06-15T23:59:59.990Z"));
    env.DB = whileReserving(d1, async () => vi.setSystemTime(new Date("2026-06-16T00:00:00.010Z"))) as never;
    const late = new VaultDO(state as never, env);
    await ready();
    late.dreamOptions = CHUNKED;
    await late.alarm();
    expect(ai.prompts).toHaveLength(1);
    expect(alarm()!).toBeLessThan(Date.parse("2026-06-16T00:01:00.000Z"));
  });

  it("switching to the owner's own key during a call stops the Workers AI calls", async () => {
    const ai = gatedAi();
    const { vault } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    ai.onCall = () => vault.dreamConfigure({ llm: { provider: "byok" } });
    const run = await vault.dreamRun();
    expect(ai.prompts).toHaveLength(1);
    expect(run.entry?.rem.reason).toMatch(/^no LLM provider available: /);
  });

  it("calls made after midnight are billed to the new day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T23:59:55.000Z"));
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    const { vault } = await seededVault(env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    ai.onCall = async () => vi.setSystemTime(new Date("2026-06-16T00:00:05.000Z"));
    await vault.alarm();
    expect(d1.db.prepare(`SELECT day, calls FROM dream_spend ORDER BY day`).all()).toEqual([
      { day: "2026-06-15", calls: 1 },
      { day: "2026-06-16", calls: 2 },
    ]);
  });

  it("changing another setting while dreaming is off leaves a manual run alone", async () => {
    const ai = gatedAi();
    const { vault } = await seededVault(billed({ AI: ai }).env);
    await vault.dreamConfigure({ enabled: false });
    ai.onCall = () => vault.dreamConfigure({ mode: "propose" });
    expect((await vault.dreamRun()).entry?.status).toBe("proposed");
  });

  it("a step that starts in REM makes at most maxLlmCallsPerStep calls", async () => {
    const ai = gatedAi();
    const { vault } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = CHUNKED;
    await vault.alarm();
    expect(ai.prompts).toHaveLength(1);
    await vault.alarm();
    expect(ai.prompts).toHaveLength(2);
  });

  it("an owner's vaults stepping together stay under the daily cap", async () => {
    const ai = gatedAi();
    const { d1, env } = billed({ AI: ai });
    d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES ('v2', 'u1', 'v2', 'v2', 0)`).run();
    // Room for one step's worst case, not for two.
    await recordDreamSpend(d1, "u1", utcDay(new Date()), 0.994, 10);
    const one = await seededVault(env, "v1");
    const two = await seededVault(env, "v2");
    ai.held = true;
    const runs = [one.vault.dreamRun(), two.vault.dreamRun()];
    await settle(() => ai.prompts.length > 0);
    ai.release();
    const [a, b] = await Promise.all(runs);
    expect(ai.prompts).toHaveLength(1);
    const skipped = [a, b].filter((r) => r.entry?.rem.status === "skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0].entry?.rem.reason).toMatch(/^budget: /);
    const row = d1.db.prepare(`SELECT usd_micros, calls FROM dream_spend`).get() as { usd_micros: number; calls: number };
    expect(row.calls).toBe(11);
    expect(row.usd_micros).toBeGreaterThan(994_000);
    expect(row.usd_micros).toBeLessThanOrEqual(1_000_000);
  });

  it("a sweep that throws waits for the next cadence instead of retrying in a minute", async () => {
    const ai = gatedAi();
    const { vault, db, alarm } = await seededVault(billed({ AI: ai }).env);
    const dayAgo = new Date(Date.now() - 24 * HOUR).toISOString();
    db.prepare(`INSERT INTO meta (key, value) VALUES ('last_dream_at', ?)`).run(dayAgo);
    planHook.edit = () => {
      throw new Error("planner broke");
    };
    await vault.alarm();
    expect(ai.prompts).toHaveLength(1);
    expect(checkpoint(db)).toBeUndefined();
    expect(alarm()!).toBeGreaterThan(Date.now() + 23 * HOUR);
    // A restart or a settings change keeps the wait.
    await vault.dreamConfigure({ mode: "apply" });
    expect(alarm()!).toBeGreaterThan(Date.now() + 23 * HOUR);

    // A manual run fails the same way, and tells its caller.
    await expect(vault.dreamRun()).rejects.toThrow("planner broke");
    expect(checkpoint(db)).toBeUndefined();
    expect(alarm()!).toBeGreaterThan(Date.now() + 23 * HOUR);

    // The material is still owed: the next sweep stages it and clears the wait.
    planHook.edit = null;
    expect((await vault.dreamRun()).entry?.status).toBe("applied");
    expect(db.prepare(`SELECT value FROM meta WHERE key = 'dream_failed_at'`).get()).toBeUndefined();
  });

  it("disabling dreaming during a step's LLM call stops it: no more calls, no writes, nothing left to resume", async () => {
    const ai = gatedAi();
    const { vault, db, alarm } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    const before = dump(db);
    ai.onCall = () => vault.dreamConfigure({ enabled: false });
    await vault.alarm();
    expect(ai.prompts).toHaveLength(1);
    expect((await vault.dreamStatus()).inFlight).toBeNull();
    expect(checkpoint(db)).toBeUndefined();
    expect(dreamRows(db)).toEqual([]);
    expect(dump(db)).toEqual(before);
    expect(alarm()).toBeNull();
    // Re-enabling starts afresh; it doesn't resume the abandoned sweep.
    expect((await vault.dreamConfigure({ enabled: true })).inFlight).toBeNull();
    expect(alarm()!).toBeGreaterThan(Date.now() + 23 * HOUR);
  });

  it("disabling and re-enabling during the call still abandons that sweep", async () => {
    const ai = gatedAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    const before = dump(db);
    ai.onCall = async () => {
      await vault.dreamConfigure({ enabled: false });
      await vault.dreamConfigure({ enabled: true });
    };
    expect((await vault.dreamRun()).status).toBe("idle");
    expect(dreamRows(db)).toEqual([]);
    expect(dump(db)).toEqual(before);
  });

  it("switching to propose during a step's LLM call proposes instead of applying", async () => {
    const ai = gatedAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    const before = dump(db);
    ai.onCall = () => vault.dreamConfigure({ mode: "propose" });
    expect((await vault.dreamRun()).entry).toMatchObject({ status: "proposed", mode: "propose" });
    expect(dump(db)).toEqual(before);
  });

  it("switching to light-only during a step's LLM call makes no further call and writes nothing", async () => {
    const ai = gatedAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    vault.dreamOptions = { remChangedPerCall: 1 };
    const before = dump(db);
    ai.onCall = () => vault.dreamConfigure({ mode: "light-only" });
    const run = await vault.dreamRun();
    expect(ai.prompts).toHaveLength(1);
    expect(run.entry).toMatchObject({ status: "light-only", rem: { status: "skipped", reason: "light-only mode", calls: 1 } });
    expect(dump(db)).toEqual(before);
  });
});

describe("VaultDO per-vault dreaming settings", () => {
  it("configure stores every setting, clamped, and status reports them", async () => {
    const { vault } = await seededVault({});
    const status = await vault.dreamConfigure({
      mode: "propose",
      runHourUtc: 3,
      phases: { links: false },
      thresholds: { merge: 0.9 },
      caps: { maxMerges: 2 },
      lossRail: { maxTouchFraction: 0.9, minTouchAllowance: 1 },
      llm: { provider: "byok", model: "claude-sonnet-5-5" },
    });
    expect(dreamOutputSchema.safeParse(status).success).toBe(true);
    expect(status.settings).toMatchObject({
      enabled: true,
      cadenceHours: 24,
      mode: "propose",
      runHourUtc: 3,
      phases: { merges: true, links: false },
      thresholds: { merge: 0.9, promote: 0.7 },
      caps: { maxMerges: 2, maxLinks: 10 },
      // Stricter only: the fraction is clamped back to the 0.2 floor.
      lossRail: { maxTouchFraction: 0.2, minTouchAllowance: 1 },
      llm: { provider: "byok", model: "claude-sonnet-5-5" },
    });
    // The next nightly run lands on the preferred hour.
    expect(new Date(status.nextDreamAt!).getUTCHours()).toBe(3);
    // A later patch merges field by field.
    const next = await vault.dreamConfigure({ phases: { merges: false }, runHourUtc: null });
    expect(next.settings.phases).toMatchObject({ merges: false, links: false });
    expect(next.settings.runHourUtc).toBeNull();
    expect(next.settings.caps.maxMerges).toBe(2);
  });

  it("settings flow into the sweep: a stricter loss rail rejects the dream", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    const before = dump(db);
    await vault.dreamConfigure({ lossRail: { minTouchAllowance: 1 } });
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("rejected");
    expect(dump(db)).toEqual(before);
  });

  it("light-only mode never calls the LLM", async () => {
    const ai = fakeAi();
    const { vault, db } = await seededVault(billed({ AI: ai }).env);
    const before = dump(db);
    const status = await vault.dreamConfigure({ mode: "light-only" });
    expect(status).toMatchObject({ llm: null, provider: null });
    const run = await vault.dreamRun();
    expect(run.entry).toMatchObject({ status: "light-only", mode: "light-only" });
    expect(run.entry?.rem.reason).toBe("light-only mode");
    expect(ai.calls.filter((m) => !m.includes("bge"))).toEqual([]);
    expect(dump(db)).toEqual(before);
  });

  it("propose → apply: nothing written until approved, then the approved subset applies and reverts", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    const before = dump(db);
    await vault.dreamConfigure({ mode: "propose" });
    const run = await vault.dreamRun();
    expect(dreamOutputSchema.safeParse(run).success).toBe(true);
    expect(run.entry?.status).toBe("proposed");
    expect(run.entry?.proposals?.map((p) => [p.n, p.kind])).toEqual([
      [0, "merge"],
      [1, "promote"],
    ]);
    expect(dump(db)).toEqual(before);
    await expect(vault.dreamRevert(run.id!)).rejects.toThrow(/still proposed/);

    const res = await vault.dreamApply(run.id!, [0]);
    expect(dreamOutputSchema.safeParse(res).success).toBe(true);
    expect(res).toMatchObject({ status: "applied", applied: 1, rejected: 1 });
    expect(vault.getConcept("session-refreshing").concept).toBeNull();
    expect(vault.getConcept("signup-rate-limit").concept).toBeNull();
    expect(vault.dreamDiary(1).entries[0].proposals?.map((p) => p.decision)).toEqual(["approved", "rejected"]);
    await expect(vault.dreamApply(run.id!)).rejects.toThrow(/no pending proposals/);

    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true });
    expect(dump(db)).toEqual(before);
  });

  it("reject all dismisses a proposed dream", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    const before = dump(db);
    await vault.dreamConfigure({ mode: "propose" });
    const run = await vault.dreamRun();
    const res = await vault.dreamApply(run.id!, []);
    expect(res).toMatchObject({ status: "dismissed", applied: 0, rejected: 2 });
    expect(dump(db)).toEqual(before);
  });

  it("llm provider preference: workers-ai skips the owner's key; byok without a key never uses Workers AI", async () => {
    const ai = fakeAi();
    const { d1, env } = billed({ AI: ai });
    const { vault } = await seededVault(env);
    await vault.dreamConfigure({ llm: { provider: "byok" } });
    const status = await vault.dreamStatus();
    expect(status.provider).toBeNull();
    const run = await vault.dreamRun();
    expect(run.entry?.rem.reason).toMatch(/^no LLM provider available: /);
    expect(ai.calls.filter((m) => !m.includes("bge"))).toEqual([]);

    await saveLlmKey(d1, "test-secret", "u1", { provider: "anthropic", apiKey: "sk-ant-api03-goodgoodgood" });
    await vault.dreamConfigure({ llm: { provider: "workers-ai" } });
    expect((await vault.dreamStatus()).provider).toBe("workers-ai");
    await vault.dreamConfigure({ llm: { provider: "auto" } });
    expect((await vault.dreamStatus()).provider).toBe("byok:anthropic");
  });
});

describe("VaultDO dreaming: lane details never outlive the lane (privacy)", () => {
  const where = { branch: "b", machine: "james-box", worktree: "/home/james/code/x", terminal: "%3", runner: "herdr" };
  const rawLane = /james-box|\/home\/james|%3/;
  const preimagesOf = (db: Database.Database, id: string) =>
    (db.prepare("SELECT preimage_json FROM dream WHERE id = ?").get(id) as { preimage_json: string }).preimage_json;
  const laneEvents = (vault: VaultDO, task: string) =>
    vault.taskFeed().events.filter((e) => e.task === task && e.kind === "lane");
  const expectScrubbed = (vault: VaultDO, task: string) => {
    const events = laneEvents(vault, task);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(JSON.stringify(e.lane ?? null)).not.toMatch(rawLane);
  };

  afterEach(() => {
    planHook.edit = null;
  });

  it("a dream write that retypes a task drops its lane, scrubs its history and keeps no lane in the preimage", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    // The task takes login-flow's place in the redirect (keeps the dream inside the default loss rail).
    vault.deleteConcept("login-flow");
    await vault.upsertConcept({
      id: "login-task",
      title: "Login task",
      type: "task",
      body: "Uses [[session-refreshing]].",
      relations: { depends_on: ["session-refreshing"] },
    });
    vault.setLane({ id: "login-task", lane: where });
    planHook.edit = (plan) => {
      for (const op of plan.ops) if (op.id === "login-task" && op.after) op.after = { ...op.after, type: "story" };
    };
    const cursor = vault.taskFeed({ since: "now" }).cursor;

    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("applied");
    const t = vault.getConcept("login-task").concept!;
    expect(t.type).toBe("story");
    expect(t).not.toHaveProperty("lane");
    expect(vault.taskFeed({ since: cursor }).events.filter((e) => e.kind === "lane")).toEqual([
      expect.objectContaining({ task: "login-task", lane: null }),
    ]);
    expectScrubbed(vault, "login-task");
    expect(preimagesOf(db, run.id!)).not.toMatch(rawLane);

    // Revert brings the task back, without the lane the retype cleared.
    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    const back = vault.getConcept("login-task").concept!;
    expect(back.type).toBe("task");
    expect(back).not.toHaveProperty("lane");
  });

  it("a dream that deletes a task holding a lane keeps no lane in the preimage; revert restores it without one", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    // The task and its lane exist before the snapshot; linked to a domain that
    // keeps other edges, so deleting it orphans nothing.
    await vault.upsertConcept({
      id: "lane-task",
      title: "Lane task",
      type: "task",
      body: "Held by a runner.",
      relations: { part_of: ["auth"] },
    });
    vault.setLane({ id: "lane-task", lane: where });
    // The planner never drops a task (tasks aren't mergeable), so the plan gets the delete.
    planHook.edit = (plan) => {
      plan.ops.push({ id: "lane-task", before: null, after: null });
    };
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("applied");
    expect(vault.getConcept("lane-task").concept).toBeNull();
    expectScrubbed(vault, "lane-task");
    expect(preimagesOf(db, run.id!)).toContain('"id":"lane-task"');
    expect(preimagesOf(db, run.id!)).not.toMatch(rawLane);

    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    const back = vault.getConcept("lane-task").concept!;
    expect(back.type).toBe("task");
    expect(back.neighbors).toContainEqual(expect.objectContaining({ id: "auth", relation: "part_of" }));
    expect(back).not.toHaveProperty("lane");
  });

  it("a dream that only edits a task keeps its live lane through the dream and the revert", async () => {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    vault.deleteConcept("login-flow");
    await vault.upsertConcept({
      id: "login-task",
      title: "Login task",
      type: "task",
      body: "Uses [[session-refreshing]].",
      relations: { depends_on: ["session-refreshing"] },
    });
    vault.setLane({ id: "login-task", lane: where });
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("applied");
    expect(vault.getConcept("login-task").concept?.lane).toMatchObject(where);
    expect(preimagesOf(db, run.id!)).not.toMatch(rawLane);
    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    expect(vault.getConcept("login-task").concept?.lane).toMatchObject(where);
  });
});

describe("a dream that moves a task to another status", () => {
  afterEach(() => {
    planHook.edit = null;
  });

  const CLAIM = { takenBy: "alice", takenAt: "2026-10-01T00:00:00.000Z", doneAt: "2026-10-02T00:00:00.000Z" };

  /** A vault with `login-task` stored as `from`, whose next dream edits it and, when `to` is given, moves it there. */
  async function moveVault(from: "open" | "taken" | "done", to?: "open" | "taken" | "done") {
    const { vault, db } = await seededVault(billed({ AI: fakeAi() }).env);
    vault.deleteConcept("login-flow");
    await vault.upsertConcept({
      id: "login-task",
      title: "Login task",
      type: "task",
      body: "Uses [[session-refreshing]].",
      relations: { depends_on: ["session-refreshing"] },
    });
    // The stale fields, as a vault written before they were cleared may hold them.
    db.prepare("UPDATE concept SET task_status = ?, taken_by = ?, taken_at = ?, done_at = ? WHERE id = 'login-task'").run(
      from, CLAIM.takenBy, CLAIM.takenAt, CLAIM.doneAt,
    );
    const before = dump(db);
    // No dream phase moves a task, so the plan gets the move.
    planHook.edit = (plan) => {
      const op = plan.ops.find((o) => o.id === "login-task")!;
      if (to) op.after = { ...op.after!, taskStatus: to };
    };
    return { vault, db, before };
  }

  /** Run that dream. */
  async function dreamMove(from: "open" | "taken" | "done", to?: "open" | "taken" | "done") {
    const { vault, db, before } = await moveVault(from, to);
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("applied");
    const row = db.prepare("SELECT task_status, taken_by, taken_at, done_at, body FROM concept WHERE id = 'login-task'").get() as Record<string, unknown>;
    expect(row.body).toContain("[[session-refresh]]");
    return { vault, db, before, run, claim: [row.task_status, row.taken_by, row.taken_at, row.done_at] };
  }

  it("into open clears the claim and doneAt; the revert restores them", async () => {
    const { vault, db, before, run, claim } = await dreamMove("taken", "open");
    expect(claim).toEqual(["open", null, null, null]);
    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    expect(dump(db)).toEqual(before);
  });

  it("into taken clears doneAt only; the revert restores it", async () => {
    const { vault, db, before, run, claim } = await dreamMove("done", "taken");
    expect(claim).toEqual(["taken", CLAIM.takenBy, CLAIM.takenAt, null]);
    expect(await vault.dreamRevert(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    expect(dump(db)).toEqual(before);
  });

  it("an edit that keeps the status keeps all three", async () => {
    expect((await dreamMove("done")).claim).toEqual(["done", CLAIM.takenBy, CLAIM.takenAt, CLAIM.doneAt]);
  });

  /** login-task's transitions in the feed, as [from, to, actor]. */
  const moves = (vault: VaultDO) =>
    vault
      .taskFeed()
      .events.filter((e) => e.kind === "transition" && e.task === "login-task")
      .map((e) => [e.from, e.to, e.actor]);

  it("a sweep's own move has no `actor`; the revert records its caller", async () => {
    const { vault, run } = await dreamMove("taken", "open");
    expect(moves(vault)).toEqual([["taken", "open", undefined]]);
    await vaultClient(namespaceOf(vault), "v1").dreamRevert(run.id!, { actor: "user:u1" });
    expect(moves(vault)).toEqual([
      ["taken", "open", undefined],
      ["open", "taken", "user:u1"],
    ]);
  });

  it("applying a proposed dream records its caller on the move", async () => {
    const { vault } = await moveVault("taken", "open");
    await vault.dreamConfigure({ mode: "propose" });
    const run = await vault.dreamRun();
    expect(run.entry?.status).toBe("proposed");
    expect(moves(vault)).toEqual([]);
    const res = await vaultClient(namespaceOf(vault), "v1").dreamApply(run.id!, undefined, { actor: "key:k1" });
    expect(res.status).toBe("applied");
    expect(moves(vault)).toEqual([["taken", "open", "key:k1"]]);
  });
});

describe("VaultDO schema v15 migration", () => {
  it("drops the lane from dream preimages already stored", async () => {
    const fake = fakeState();
    new VaultDO(fake.state as never, {});
    await fake.ready();
    const lane = JSON.stringify({ branch: "b", machine: "james-box", worktree: "/home/james/x" });
    const preimages = [
      { id: "t1", before: { id: "t1", type: "task", lane_json: lane, title: "T1" }, afterUpdatedAt: null, afterHash: null },
      { id: "c1", before: null, afterUpdatedAt: "x", afterHash: "y" },
    ];
    fake.db
      .prepare(
        `INSERT INTO dream (id, started_at, finished_at, trigger, status, diary_json, preimage_json) VALUES ('d1', 'a', 'b', 'manual', 'applied', '{}', ?)`,
      )
      .run(JSON.stringify(preimages));
    fake.db.prepare(`UPDATE meta SET value = '14' WHERE key = 'schema_version'`).run();
    new VaultDO(fake.state as never, {});
    await fake.ready();
    const stored = JSON.parse(
      (fake.db.prepare(`SELECT preimage_json FROM dream WHERE id = 'd1'`).get() as { preimage_json: string }).preimage_json,
    );
    expect(stored).toEqual([
      { ...preimages[0], before: { ...preimages[0].before, lane_json: null } },
      preimages[1],
    ]);
    expect(fake.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get()).toEqual({ value: "17" });
  });
});

describe("VaultDO schema v8 migration", () => {
  it("adds dream.pending_json to a v7 vault and keeps its settings defaults", async () => {
    const fake = fakeState();
    new VaultDO(fake.state as never, {});
    await fake.ready();
    fake.db.exec(`ALTER TABLE dream DROP COLUMN pending_json`);
    fake.db.prepare(`UPDATE meta SET value = '7' WHERE key = 'schema_version'`).run();
    const vault = new VaultDO(fake.state as never, {});
    await fake.ready();
    const cols = fake.db.prepare(`PRAGMA table_info(dream)`).all() as { name: string }[];
    expect(cols.map((c) => c.name)).toContain("pending_json");
    // Migrations run to the latest schema (v10 since epics).
    expect(fake.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get()).toEqual({ value: "17" });
    expect((await vault.dreamStatus()).settings.mode).toBe("apply");
  });
});
