import matter from "gray-matter";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFrontmatter, type DreamConcept, type DreamPlan, type TaskStatus } from "@brainz/engine";
import { serializeDreamConcept } from "../src/dream.js";
import { Vault, migrateVault, type DreamLlm } from "../src/index.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function note(fm: Record<string, unknown>, body: string): string {
  return matter.stringify(body, fm);
}

/** Seeded duplicates + a done task with an outcome. */
const FILES = {
  "auth.md": note({ id: "auth", title: "Auth", type: "domain" }, "Authentication domain.\n"),
  "session-refresh.md": note(
    { id: "session-refresh", title: "Session refresh", type: "feature", relations: { part_of: ["auth"] } },
    "Session tokens rotate every 15 minutes.\n",
  ),
  "session-refreshing.md": note(
    { id: "session-refreshing", title: "Session Refresh", type: "feature", code_areas: ["src/session.ts"], custom: "kept" },
    "Tokens rotate on a 15 minute schedule.\n",
  ),
  "login-flow.md": note(
    { id: "login-flow", title: "Login flow", type: "workflow", relations: { depends_on: ["session-refreshing"] } },
    "Sign in, then [[session-refreshing]] keeps you in.\n",
  ),
  "task-rate-limit.md": note(
    { id: "task-rate-limit", title: "Rate limit signups", type: "task", task_status: "done", done_at: "2026-10-20T00:00:00.000Z" },
    "Add a rate limit.\n\n## Outcome\n\nSignups are capped at 5 per IP per hour.\n",
  ),
};

async function makeVault(): Promise<{ vault: Vault; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-dream-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, "brainz.config.json"),
    JSON.stringify({ name: "test", embedding: { provider: "none" } }),
  );
  await mkdir(path.join(dir, "concepts"));
  for (const [name, content] of Object.entries(FILES)) {
    await writeFile(path.join(dir, "concepts", name), content);
  }
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return { vault, dir };
}

const llm: DreamLlm = {
  name: "fake",
  async complete() {
    return JSON.stringify({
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
    });
  },
};

async function snapshotFiles(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(path.join(dir, "concepts"))).sort()) {
    out[name] = await readFile(path.join(dir, "concepts", name), "utf8");
  }
  return out;
}

describe("Vault.dream (local)", () => {
  it("a concept written between planning and apply, linked only to the merged-away one, is never orphaned", async () => {
    const { vault } = await makeVault();
    const before = vault.stats().orphans;
    vault.beforeDreamApply = async () => {
      await vault.upsertConcept({
        id: "late-flow",
        title: "Late flow",
        type: "workflow",
        body: "Written after the dream planned.",
        relations: { depends_on: ["session-refreshing"] },
      });
    };
    const run = await vault.dream({ llm });
    expect(run.status).toBe("done");
    // The merge's delete was skipped: deleting it would have orphaned late-flow.
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
    expect(vault.edges()).toContainEqual({ from: "late-flow", to: "session-refreshing", relation: "depends_on" });
    expect(run.entry?.rejected).toMatchObject({ orphans: 1 });
    expect(run.entry?.applied.find((a) => a.kind === "merge")?.summary).toMatch(/"session-refreshing" was kept/);
    expect(vault.stats().orphans).toBeLessThanOrEqual(before);
  });

  it("a dream whose files changed since the plan writes nothing at all (no half-applied merge)", async () => {
    const { vault } = await makeVault();
    vault.beforeDreamApply = async () => {
      // The merge's survivor is edited between planning and apply.
      await vault.upsertConcept({ id: "session-refresh", title: "Session refresh", type: "feature", body: "Edited meanwhile.", relations: { part_of: ["auth"] } });
    };
    const run = await vault.dream({ llm });
    expect(run.status).toBe("done");
    expect(vault.getConcept("session-refresh")!.body).toContain("Edited meanwhile.");
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
    // login-flow was not redirected either: it still links the duplicate.
    expect(vault.edges()).toContainEqual({ from: "login-flow", to: "session-refreshing", relation: "depends_on" });
    // Reported as nothing applied, not "applied".
    expect(run.entry?.status).toBe("nothing-applied");
    expect(run.entry?.applied).toEqual([]);
    expect(run.entry?.rejected).toMatchObject({ changed: 1 });
    // The baseline didn't move: the next sweep plans again.
    expect(vault.lastDreamAt).toBeNull();
  });

  it("merges duplicates, redirects edges, promotes outcomes, and reverts exactly", async () => {
    const { vault, dir } = await makeVault();
    const before = await snapshotFiles(dir);
    const edgesBefore = vault.edges();

    const run = await vault.dream({ llm });
    expect(run.status).toBe("done");
    expect(run.entry?.status).toBe("applied");
    expect(run.entry?.deep).toMatchObject({ merged: 1, promoted: 1 });

    expect(vault.getConcept("session-refreshing")).toBeNull();
    const keep = vault.getConcept("session-refresh")!;
    expect(keep.codeAreas).toEqual(["src/session.ts"]);
    expect(vault.edges()).toContainEqual({ from: "login-flow", to: "session-refresh", relation: "depends_on" });
    expect(vault.edges().some((e) => e.to === "session-refreshing")).toBe(false);
    expect(vault.getConcept("signup-rate-limit")?.type).toBe("constraint");
    expect(vault.edges()).toContainEqual({ from: "signup-rate-limit", to: "task-rate-limit", relation: "derived_from" });

    const diary = await vault.dreamDiary();
    expect(diary.map((e) => e.id)).toEqual([run.id]);

    const reverted = await vault.revertDream(run.id!);
    expect(reverted).toMatchObject({ reverted: true, restored: 4, conflicts: [] });
    expect(await snapshotFiles(dir)).toEqual(before);
    expect(vault.edges()).toEqual(edgesBefore);
    expect((await vault.dreamDiary())[0].status).toBe("reverted");
    await expect(vault.revertDream(run.id!)).rejects.toThrow(/already reverted/);
  });

  it("refuses to revert over later edits", async () => {
    const { vault } = await makeVault();
    const run = await vault.dream({ llm });
    await vault.upsertConcept({ id: "session-refresh", title: "Session refresh", body: "Edited later.\n" });
    const res = await vault.revertDream(run.id!);
    expect(res).toMatchObject({ reverted: false, conflicts: ["session-refresh"] });
  });

  it("without an LLM writes a light-only diary entry and changes nothing", async () => {
    const { vault, dir } = await makeVault();
    const before = await snapshotFiles(dir);
    const run = await vault.dream();
    expect(run.entry?.status).toBe("light-only");
    expect(run.entry?.rem.status).toBe("skipped");
    expect(run.entry?.deep.status).toBe("skipped");
    expect(run.entry?.light.duplicates).toBe(1);
    expect(await snapshotFiles(dir)).toEqual(before);
    // Nothing changed since: the next sweep is empty and writes no entry.
    expect((await vault.dream()).status).toBe("idle");
    expect(await vault.dreamDiary()).toHaveLength(1);
  });

  it("rejects a sweep over the loss threshold", async () => {
    const { vault, dir } = await makeVault();
    const before = await snapshotFiles(dir);
    const run = await vault.dream({ llm, options: { minTouchAllowance: 1 } });
    expect(run.entry?.status).toBe("rejected");
    expect(await snapshotFiles(dir)).toEqual(before);
  });

  it("persists dreaming settings", async () => {
    const { vault } = await makeVault();
    expect(vault.dreamConfig()).toEqual({ enabled: true, cadenceHours: 24 });
    await vault.configureDreaming({ enabled: false, cadenceHours: 500 });
    expect(vault.dreamConfig()).toEqual({ enabled: false, cadenceHours: 168 });
  });

  it("persists the full settings in brainz.config.json, clamped", async () => {
    const { vault, dir } = await makeVault();
    await vault.configureDreaming({
      mode: "propose",
      runHourUtc: 4,
      phases: { contradictions: false },
      caps: { maxLinks: 2 },
      lossRail: { maxTouchFraction: 0.5 },
    });
    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(config.dreaming).toMatchObject({
      mode: "propose",
      runHourUtc: 4,
      phases: { merges: true, contradictions: false },
      caps: { maxLinks: 2, maxMerges: 5 },
      // The loss rail can only be tightened.
      lossRail: { maxTouchFraction: 0.2 },
    });
    const reopened = await Vault.open(dir);
    cleanups.push(async () => reopened.close());
    expect(reopened.dreamSettings().mode).toBe("propose");
  });

  it("light-only mode never calls the LLM", async () => {
    const { vault, dir } = await makeVault();
    const before = await snapshotFiles(dir);
    let calls = 0;
    await vault.configureDreaming({ mode: "light-only" });
    const run = await vault.dream({ llm: { name: "spy", complete: async () => (calls++, "{}") } });
    expect(calls).toBe(0);
    expect(run.entry).toMatchObject({ status: "light-only", mode: "light-only" });
    expect(run.entry?.rem.reason).toBe("light-only mode");
    expect(await snapshotFiles(dir)).toEqual(before);
  });

  it("a task deleted while a REM call is pending isn't quoted by the next one", async () => {
    const { vault } = await makeVault();
    const second = { id: "task-lockout", outcome: "Accounts lock after 9 failures." };
    await vault.upsertConcept({
      id: second.id,
      title: "Lock accounts",
      type: "task",
      taskStatus: "done",
      doneAt: "2026-10-21T00:00:00.000Z",
      body: `Lock them. See [[auth]].\n\n## Outcome\n\n${second.outcome}\n`,
    });
    const outcomes = { "task-rate-limit": "capped at 5 per IP", [second.id]: second.outcome };
    const prompts: string[] = [];
    let gone = "";
    const slow: DreamLlm = {
      name: "slow",
      async complete({ user }) {
        prompts.push(user);
        if (prompts.length === 1) {
          // Whichever outcome the first call didn't quote is the next one's.
          const [id, text] = Object.entries(outcomes).find(([, t]) => !user.includes(t))!;
          gone = text;
          await vault.deleteConcept(id);
        }
        return "{}";
      },
    };
    await vault.dream({ llm: slow, options: { remOutcomesPerCall: 1, remChangedPerCall: 2 } });
    expect(prompts.length).toBeGreaterThan(1);
    expect(prompts.join()).not.toContain(gone);
  });

  it("settings flow into the engine: a phase that is off is not applied", async () => {
    const { vault } = await makeVault();
    await vault.configureDreaming({ phases: { merges: false } });
    const run = await vault.dream({ llm });
    expect(run.entry?.deep).toMatchObject({ merged: 0, promoted: 1 });
    expect(run.entry?.rejected["phase-off"]).toBe(1);
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
  });

  it("propose mode writes nothing until apply, then applies the approved subset (revertible)", async () => {
    const { vault, dir } = await makeVault();
    const before = await snapshotFiles(dir);
    await vault.configureDreaming({ mode: "propose" });
    const run = await vault.dream({ llm });
    expect(run.entry?.status).toBe("proposed");
    expect(run.entry?.proposals?.map((p) => [p.n, p.kind, p.decision])).toEqual([
      [0, "merge", "pending"],
      [1, "promote", "pending"],
    ]);
    expect(await snapshotFiles(dir)).toEqual(before);
    await expect(vault.revertDream(run.id!)).rejects.toThrow(/still proposed/);

    const res = await vault.applyDream(run.id!, [1]);
    expect(res).toMatchObject({ status: "applied", applied: 1, rejected: 1 });
    expect(res.entry.proposals?.map((p) => p.decision)).toEqual(["rejected", "approved"]);
    expect(vault.getConcept("signup-rate-limit")?.type).toBe("constraint");
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
    expect((await vault.dreamDiary())[0].status).toBe("applied");
    await expect(vault.applyDream(run.id!)).rejects.toThrow(/no pending proposals/);

    expect(await vault.revertDream(run.id!)).toMatchObject({ reverted: true, restored: 1 });
    expect(await snapshotFiles(dir)).toEqual(before);
  });

  it("apply with no proposals dismisses the dream", async () => {
    const { vault, dir } = await makeVault();
    const before = await snapshotFiles(dir);
    await vault.configureDreaming({ mode: "propose" });
    const run = await vault.dream({ llm });
    const res = await vault.applyDream(run.id!, []);
    expect(res).toMatchObject({ status: "dismissed", applied: 0, rejected: 2 });
    expect(await snapshotFiles(dir)).toEqual(before);
  });
});

describe("serializeDreamConcept: workflow state and refs", () => {
  const REFS = [{ kind: "workitem", id: "NF-1", url: "https://tickets.test/NF-1" }];
  const planned = (over: Partial<DreamConcept>): DreamConcept => ({
    id: "t",
    title: "T",
    type: "task",
    status: "active",
    tags: [],
    codeAreas: [],
    relations: {},
    body: "b\n",
    ...over,
  });
  /** The frontmatter a dream writes over a note that stored `prior`. */
  const written = (prior: Record<string, unknown>, over: Partial<DreamConcept>) =>
    readFrontmatter(serializeDreamConcept(planned(over), note({ id: "t", title: "T", type: "task", ...prior }, "b\n"))).frontmatter;

  it("clears the stored state when the task's status changes, and keeps its refs", () => {
    const fm = written({ task_status: "taken", state: "needs_merchant", refs: REFS }, { taskStatus: "done" });
    expect(fm.task_status).toBe("done");
    expect(fm).not.toHaveProperty("state");
    expect(fm.refs).toEqual(REFS);
  });

  it("keeps the state while the status is the same, reading an absent status as open", () => {
    expect(written({ task_status: "taken", state: "needs_merchant" }, { taskStatus: "taken" }).state).toBe("needs_merchant");
    expect(written({ state: "triaged" }, { taskStatus: "open" }).state).toBe("triaged");
    expect(written({ task_status: "open", state: "triaged" }, {}).state).toBe("triaged");
  });

  it("drops state and refs from a concept that is no longer a task", () => {
    const fm = written({ state: "triaged", refs: REFS }, { type: "feature" });
    expect(fm.type).toBe("feature");
    expect(fm).not.toHaveProperty("state");
    expect(fm).not.toHaveProperty("refs");
  });
});

/** Test seam: edits the plan planDeep returns (no dream phase moves a task to another status). */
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

describe.each(["folder", "git"])("a dream that moves a task to another status (%s vault)", (kind) => {
  afterEach(() => {
    planHook.edit = null;
  });

  const CLAIM = { taken_by: "alice", taken_at: "2026-10-01T00:00:00.000Z", done_at: "2026-10-02T00:00:00.000Z" };

  /** Run a dream that edits `login-task` (stored as `from`) and, when `to` is given, moves it there. */
  async function dreamMove(from: string, to?: TaskStatus) {
    const dir = await mkdtemp(path.join(tmpdir(), "brainz-dream-move-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "test", embedding: { provider: "none" } }));
    await mkdir(path.join(dir, "concepts"));
    const { "login-flow.md": _, ...files } = FILES;
    const task = note(
      { id: "login-task", title: "Login task", type: "task", task_status: from, ...CLAIM, relations: { depends_on: ["session-refreshing"] } },
      "Uses [[session-refreshing]].\n",
    );
    for (const [name, content] of Object.entries({ ...files, "login-task.md": task })) {
      await writeFile(path.join(dir, "concepts", name), content);
    }
    if (kind === "git") await migrateVault(dir);
    const vault = await Vault.open(dir);
    cleanups.push(async () => vault.close());
    const read = () => readFile(vault.getConcept("login-task")!.filePath, "utf8");
    const before = await read();
    planHook.edit = (plan) => {
      const op = plan.ops.find((o) => o.id === "login-task")!;
      if (to) op.after = { ...op.after!, taskStatus: to };
    };
    const run = await vault.dream({ llm });
    expect(run.entry?.status).toBe("applied");
    expect(vault.getConcept("login-task")!.body).toContain("[[session-refresh]]");
    const fm = readFrontmatter(await read()).frontmatter;
    return { vault, run, before, read, claim: [fm.task_status, fm.taken_by, fm.taken_at, fm.done_at] };
  }

  it("into open clears the claim and done_at; the revert restores them", async () => {
    const { vault, run, before, read, claim } = await dreamMove("taken", "open");
    expect(claim).toEqual(["open", undefined, undefined, undefined]);
    expect(await vault.revertDream(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
    expect(await read()).toBe(before);
  });

  it("into taken clears done_at only", async () => {
    expect((await dreamMove("done", "taken")).claim).toEqual(["taken", CLAIM.taken_by, CLAIM.taken_at, undefined]);
  });

  it("an edit that keeps the status keeps all three", async () => {
    expect((await dreamMove("done")).claim).toEqual(["done", CLAIM.taken_by, CLAIM.taken_at, CLAIM.done_at]);
  });
});
