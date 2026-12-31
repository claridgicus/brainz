import { describe, expect, it } from "vitest";
import {
  DREAM_DEFAULTS,
  DREAM_SETTINGS_DEFAULTS,
  advanceSweep,
  mergeDreamConcept,
  decideEntry,
  diaryEntry,
  dreamOptionsFromSettings,
  nextDreamDue,
  normalizeDreamSettings,
  patchDreamSettings,
  remChunkPrompt,
  remStepIds,
  remStepRequests,
  selectProposals,
  extractOutcome,
  isEmptySweep,
  parseRemResponse,
  planDeep,
  startSweep,
  type DreamConcept,
  type DreamLlm,
  type DreamLlmRequest,
  type DreamSnapshot,
  type DreamSweepState,
  hasAttachProposals,
} from "../src/dream.js";
import { findOrphans } from "../src/orphans.js";

const T0 = "2026-10-01T00:00:00.000Z";
const NOW = "2026-10-27T03:00:00.000Z";

function concept(id: string, extra: Partial<DreamConcept> = {}): DreamConcept {
  return {
    id,
    title: id.replace(/-/g, " "),
    type: "feature",
    status: "active",
    tags: [],
    codeAreas: [],
    relations: {},
    body: `About ${id}.\n`,
    createdAt: T0,
    updatedAt: T0,
    ...extra,
  };
}

/** A small vault: two duplicate "session refresh" notes, referrers, and a done task. */
function seeded(): DreamSnapshot {
  return {
    concepts: [
      concept("auth", { type: "domain", body: "Authentication domain.\n" }),
      concept("session-refresh", {
        title: "Session refresh",
        body: "Session tokens rotate every 15 minutes so users stay signed in.\n",
        relations: { part_of: ["auth"] },
        tags: ["auth"],
      }),
      concept("session-refreshing", {
        title: "Session Refresh",
        body: "Tokens are rotated on a 15 minute schedule.\n",
        codeAreas: ["src/session.ts"],
      }),
      concept("login-flow", {
        type: "workflow",
        body: "Sign in, then [[session-refreshing|refresh]] keeps you in.\n",
        relations: { depends_on: ["session-refreshing"] },
      }),
      concept("task-rate-limit", {
        type: "task",
        taskStatus: "done",
        doneAt: "2026-10-20T00:00:00.000Z",
        body: "Add a rate limit.\n\n## Outcome\n\nSignups are capped at 5 per IP per hour.\n",
        codeAreas: ["src/rate-limit.ts"],
      }),
    ],
  };
}

describe("planDeep after a skipped REM", () => {
  it("applies only light's orphan links, never the proposals answered before the skip", async () => {
    const snap: DreamSnapshot = { concepts: [...seeded().concepts, concept("lonely")] };
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const attach = [{ from: "lonely", to: "auth", relation: "part_of", confidence: 0.9 }];
    const partial: DreamSweepState = {
      ...state,
      rem: { ...state.rem, status: "skipped", reason: "budget: spent", proposals: { ...state.rem.proposals, attach } },
    };
    const plan = planDeep(partial, snap, { now: NOW, finishing: true });
    expect(plan.applied.map((a) => a.kind)).toEqual(["attach"]);
    expect(plan.ops.filter((op) => op.after === null)).toEqual([]);
    // Someone approving a stored proposal later still gets what was offered.
    const loose = { maxTouchFraction: 1 };
    expect(planDeep(partial, snap, { now: NOW, options: loose }).applied.map((a) => a.kind)).toContain("merge");
  });
});

describe("planDeep finishing a sweep that waited", () => {
  it("drops a promotion when the task's outcome was rewritten since the model read it", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const later: DreamSnapshot = {
      concepts: snap.concepts.map((c) => (c.id === "task-rate-limit" ? { ...c, body: c.body.replace("5 per IP", "50 per IP") } : c)),
    };
    const plan = planDeep(state, later, { now: NOW, finishing: true });
    expect(plan.applied.map((a) => a.kind)).toEqual(["merge"]);
    expect(plan.rejected).toMatchObject({ "not-staged": 1 });
  });

  it("sends only text the vault holds now: a deleted task or rewritten outcome isn't quoted from the staged state", async () => {
    const snap = seeded();
    const options = { remChangedPerCall: 100 };
    let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap });
    state = await advanceSweep(state, snap, { llm: fakeLlm({}), options });
    const gone: DreamSnapshot = { concepts: snap.concepts.filter((c) => c.id !== "task-rate-limit" && c.id !== "session-refreshing") };
    const [request] = remStepRequests(state, gone, options);
    expect(request.user).not.toMatch(/capped|task-rate-limit|session-refreshing"/);

    // A promotion made from the rewritten outcome is judged against that one.
    const rewritten: DreamSnapshot = {
      concepts: snap.concepts.map((c) => (c.id === "task-rate-limit" ? { ...c, body: c.body.replace("5 per IP", "50 per IP") } : c)),
    };
    expect(remStepRequests(state, rewritten, options)[0].user).toContain("50 per IP");
    const done = await advanceSweep(state, rewritten, { llm: fakeLlm(PROPOSALS), options });
    expect(planDeep(done, rewritten, { now: NOW, finishing: true }).applied.map((a) => a.kind)).toContain("promote");
  });

  it("never merges a pair the model judged on other text, even when the staged text is back", async () => {
    const snap = seeded();
    let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap });
    state = await advanceSweep(state, snap, { llm: fakeLlm(PROPOSALS) });
    const meanwhile: DreamSnapshot = {
      concepts: snap.concepts.map((c) => (c.id === "session-refreshing" ? { ...c, body: "Something else for a moment.\n" } : c)),
    };
    expect(JSON.parse(remStepRequests(state, meanwhile)[0].user).duplicates).toEqual([]);
    state = await advanceSweep(state, meanwhile, { llm: fakeLlm(PROPOSALS) });
    expect(planDeep(state, snap, { now: NOW, finishing: true }).applied.map((x) => x.kind)).toEqual(["promote"]);
  });

  it("a merge counts only from a call that quoted the pair, even when merges are turned back on", async () => {
    const snap = seeded();
    let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap });
    state = await advanceSweep(state, snap, { llm: fakeLlm(PROPOSALS) });
    state = await advanceSweep(state, snap, { llm: fakeLlm(PROPOSALS), options: { phases: { ...DREAM_DEFAULTS.phases, merges: false } } });
    const plan = planDeep(state, snap, { now: NOW, finishing: true });
    expect(plan.applied.map((x) => x.kind)).toEqual(["promote"]);
    expect(plan.rejected).toMatchObject({ "not-staged": 1 });
  });

  it("a promotion counts only from the call that quoted its outcome, not one a later call vouches for", async () => {
    const other = concept("task-aa", { type: "task", taskStatus: "done", doneAt: T0, body: "Do it.\n\n## Outcome\n\nDone.\n" });
    const snap: DreamSnapshot = { concepts: [...seeded().concepts, other] };
    const fixed: DreamSnapshot = {
      concepts: snap.concepts.map((c) => (c.id === "task-rate-limit" ? { ...c, body: c.body.replace("5 per IP", "50 per IP") } : c)),
    };
    const options = { remOutcomesPerCall: 1, remChangedPerCall: 100, maxLlmCallsPerStep: 1 };
    const run = async (answers: unknown[]) => {
      let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap });
      state = await advanceSweep(state, snap, { llm: fakeLlm({}), options });
      // The rate-limit task is quoted by the second call.
      state.light.outcomes.sort((a, b) => a.task.localeCompare(b.task));
      state = await advanceSweep(state, snap, { llm: fakeLlm(answers[0]), options });
      expect(remStepRequests(state, fixed, options)[0].user).toContain("50 per IP");
      state = await advanceSweep(state, fixed, { llm: fakeLlm(answers[1]), options });
      return planDeep(state, fixed, { now: NOW, finishing: true }).applied.map((x) => x.kind);
    };
    const { promotions } = PROPOSALS;
    expect(await run([{ promotions }, {}])).toEqual([]);
    expect(await run([{}, { promotions }])).toEqual(["promote"]);
  });

  it("marks a staged pair whose id is an Object.prototype name", async () => {
    const snap: DreamSnapshot = {
      concepts: ["alpha", "beta", "constructor", "zulu"].map((id) => concept(id, { title: id === "constructor" || id === "zulu" ? "Same" : id, body: `${id} text\n` })),
    };
    let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap });
    while (state.phase === "light") state = await advanceSweep(state, snap, { llm: fakeLlm({}), options: { lightBatch: 1 } });
    expect(JSON.parse(remStepRequests(state, snap)[0].user).duplicates).toHaveLength(1);
  });

  it("notices an outcome rewritten beyond the excerpt the model reads", async () => {
    const withEnd = (end: string): DreamSnapshot => ({
      concepts: seeded().concepts.map((c) => (c.id === "task-rate-limit" ? { ...c, body: `${c.body}${"x".repeat(1600)} ${end}\n` } : c)),
    });
    const state = await runToDeep(withEnd("safe"), fakeLlm(PROPOSALS));
    const kinds = (s: DreamSnapshot) => planDeep(state, s, { now: NOW, finishing: true }).applied.map((x) => x.kind);
    expect(kinds(withEnd("safe"))).toContain("promote");
    expect(kinds(withEnd("rolled back"))).not.toContain("promote");
  });

  it("a chunk whose material is all gone needs no LLM call", async () => {
    const snap = seeded();
    let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap });
    const llm = fakeLlm({});
    state = await advanceSweep(state, snap, { llm });
    const empty: DreamSnapshot = { concepts: [concept("later")] };
    expect(remStepRequests(state, empty)).toEqual([]);
    state = await advanceSweep(state, empty, { llm });
    expect(state).toMatchObject({ phase: "deep", rem: { status: "ok", calls: 0 } });
    expect(llm.calls).toBe(0);
  });

  it("stages a finished task's outcome again when the task was edited since the last sweep", () => {
    const snap: DreamSnapshot = {
      concepts: seeded().concepts.map((c) => (c.id === "task-rate-limit" ? { ...c, updatedAt: "2026-10-26T00:00:00.000Z" } : c)),
    };
    const since = "2026-10-25T00:00:00.000Z";
    const stagedIds = (s: DreamSnapshot) =>
      startSweep({ id: "d", trigger: "manual", now: NOW, since, snapshot: s }).light.outcomes.map((x) => x.task);
    expect(stagedIds(snap)).toEqual(["task-rate-limit"]);
    expect(stagedIds(seeded())).toEqual([]);
  });

  it("drops a merge when either concept's text changed since it was staged, whatever its timestamp; an approval doesn't", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    for (const id of ["session-refresh", "session-refreshing"]) {
      const later: DreamSnapshot = {
        concepts: snap.concepts.map((c) => (c.id === id ? { ...c, body: "Something else now.\n" } : c)),
      };
      const plan = planDeep(state, later, { now: NOW, finishing: true });
      expect(plan.applied.map((a) => a.kind)).toEqual(["promote"]);
      expect(plan.rejected).toMatchObject({ "not-staged": 1 });
      expect(planDeep(state, later, { now: NOW }).applied.map((a) => a.kind)).toContain("merge");
    }
    // Metadata alone (a tag, a status) doesn't count.
    const tagged: DreamSnapshot = {
      concepts: snap.concepts.map((c) => (c.id === "session-refresh" ? { ...c, tags: ["x"], updatedAt: "2026-10-28T00:00:00.000Z" } : c)),
    };
    expect(planDeep(state, tagged, { now: NOW, finishing: true }).applied.map((a) => a.kind)).toContain("merge");
  });
});

describe("remStepRequests", () => {
  it("lists exactly the requests the next step sends, at most maxLlmCallsPerStep, and none outside REM", async () => {
    const snap = seeded();
    const options = { remChangedPerCall: 1, maxLlmCallsPerStep: 3 };
    const sent: DreamLlmRequest[] = [];
    const llm: DreamLlm = {
      name: "recorder",
      async complete(request) {
        sent.push(request);
        return "{}";
      },
    };
    let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since: null, snapshot: snap, options });
    expect(remStepRequests(state, snap, options)).toEqual([]);
    state = await advanceSweep(state, snap, { llm, options });
    const sizes: number[] = [];
    while (state.phase === "rem") {
      const expected = remStepRequests(state, snap, options);
      // The ids are all a step's prompts need.
      const ids = new Set(remStepIds(state, options));
      expect(remStepRequests(state, { concepts: snap.concepts.filter((c) => ids.has(c.id)) }, options)).toEqual(expected);
      sent.length = 0;
      state = await advanceSweep(state, snap, { llm, options });
      expect(sent).toEqual(expected);
      sizes.push(expected.length);
    }
    expect(sizes).toEqual([3, 1]);
    expect(remStepRequests(state, snap, options)).toEqual([]);
  });
});

function fakeLlm(response: unknown): DreamLlm & { calls: number } {
  return {
    name: "fake",
    calls: 0,
    async complete() {
      this.calls++;
      return typeof response === "string" ? response : JSON.stringify(response);
    },
  };
}

async function runToDeep(
  snapshot: DreamSnapshot,
  llm: DreamLlm | null,
  since: string | null = null,
): Promise<DreamSweepState> {
  let state = startSweep({ id: "dream-1", trigger: "manual", now: NOW, since, snapshot });
  for (let i = 0; i < 20 && state.phase !== "deep"; i++) {
    state = await advanceSweep(state, snapshot, { llm });
  }
  return state;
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
  links: [],
  contradictions: [],
  themes: ["session lifetime"],
};

describe("light phase", () => {
  it("stages lexical duplicates, outcomes and hygiene counts", async () => {
    const state = await runToDeep(seeded(), null);
    expect(state.light.duplicates).toEqual([
      { a: "session-refresh", b: "session-refreshing", score: 1, basis: "lexical" },
    ]);
    expect(state.light.outcomes.map((o) => o.task)).toEqual(["task-rate-limit"]);
    expect(state.light.outcomes[0].outcome).toBe("Signups are capped at 5 per IP per hour.");
    expect(state.light.orphans).toBe(1); // the done task: done tasks count like any concept
    expect(state.light.missingCodeAreas).toBe(3);
  });

  it("prefers embedding cosine when both concepts have vectors", async () => {
    const snap = seeded();
    const v = new Map<string, Float32Array>([
      ["auth", Float32Array.from([1, 0, 0])],
      ["login-flow", Float32Array.from([0.99, 0.05, 0])],
      ["session-refresh", Float32Array.from([0, 1, 0])],
      ["session-refreshing", Float32Array.from([0, 0, 1])],
    ]);
    snap.vector = (id) => v.get(id) ?? null;
    const state = await runToDeep(snap, null);
    expect(state.light.duplicates).toEqual([
      { a: "auth", b: "login-flow", score: expect.any(Number), basis: "embedding" },
    ]);
  });

  it("only considers changes since the previous sweep", async () => {
    const state = startSweep({
      id: "d",
      trigger: "alarm",
      now: NOW,
      since: "2026-10-25T00:00:00.000Z",
      snapshot: seeded(),
    });
    expect(state.light.changed).toEqual([]);
    expect(isEmptySweep(state)).toBe(true);
  });

  it("chunks duplicate scanning by lightBatch", async () => {
    const snap = seeded();
    let state = startSweep({ id: "d", trigger: "alarm", now: NOW, since: null, snapshot: snap });
    state = await advanceSweep(state, snap, { llm: null, options: { lightBatch: 2 } });
    expect(state.phase).toBe("light");
    expect(state.light.cursor).toBe(2);
  });

  it("extracts the last Outcome section", () => {
    expect(extractOutcome("x\n## Outcome\n\nfirst\n\n## Outcome\n\nsecond\n")).toBe("second");
    expect(extractOutcome("no outcome")).toBeNull();
  });
});

describe("REM phase", () => {
  it("is skipped without an LLM and deep is skipped too", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, null);
    expect(state.rem.status).toBe("skipped");
    const entry = diaryEntry(state, null, NOW);
    expect(entry.status).toBe("light-only");
    expect(entry.deep.status).toBe("skipped");
    expect(entry.markdown).toContain("REM:** skipped");
  });

  it("records the host's skip reason (spend cap / kill switch)", async () => {
    const snap = seeded();
    let state = startSweep({ id: "d", trigger: "alarm", now: NOW, since: null, snapshot: snap });
    while (state.phase !== "deep") {
      state = await advanceSweep(state, snap, { llm: null, skipReason: "budget: cap reached" });
    }
    expect(state.rem).toMatchObject({ status: "skipped", reason: "budget: cap reached", calls: 0 });
    expect(diaryEntry(state, null, NOW).markdown).toContain("budget: cap reached");
  });

  it("collects proposals and tolerates prose around the JSON", async () => {
    const llm = fakeLlm("Sure!\n```json\n" + JSON.stringify(PROPOSALS) + "\n```");
    const state = await runToDeep(seeded(), llm);
    expect(state.rem.status).toBe("ok");
    expect(llm.calls).toBe(1);
    expect(state.rem.proposals.merges).toHaveLength(1);
    expect(state.rem.proposals.themes).toEqual(["session lifetime"]);
  });

  it("counts unparseable responses and marks llm errors as skipped", async () => {
    expect(parseRemResponse("no json here")).toBeNull();
    const garbled = await runToDeep(seeded(), fakeLlm("nope"));
    expect(garbled.rem.unparseable).toBe(1);
    const failing: DreamLlm = {
      name: "boom",
      async complete() {
        throw new Error("model down");
      },
    };
    const failed = await runToDeep(seeded(), failing);
    expect(failed.rem.status).toBe("skipped");
    expect(failed.rem.reason).toContain("model down");
  });
});

describe("deep phase", () => {
  it("merges duplicates with edges redirected and promotes outcomes", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const plan = planDeep(state, snap, { now: NOW });
    expect(plan.status).toBe("apply");
    const byId = new Map(plan.ops.map((op) => [op.id, op]));

    const dropped = byId.get("session-refreshing")!;
    expect(dropped.after).toBeNull();
    expect(dropped.before?.title).toBe("Session Refresh");

    const keep = byId.get("session-refresh")!.after!;
    expect(keep.codeAreas).toEqual(["src/session.ts"]);
    expect(keep.body).toContain("## Merged from Session Refresh (session-refreshing)");
    expect(keep.relations).toEqual({ part_of: ["auth"] });

    const login = byId.get("login-flow")!.after!;
    expect(login.relations).toEqual({ depends_on: ["session-refresh"] });
    expect(login.body).toContain("[[session-refresh|refresh]]");

    const promoted = byId.get("signup-rate-limit")!;
    expect(promoted.before).toBeNull();
    expect(promoted.after).toMatchObject({
      type: "constraint",
      relations: { derived_from: ["task-rate-limit"] },
      tags: ["dreamed"],
      codeAreas: ["src/rate-limit.ts"],
    });

    expect(plan.touched).toBe(3);
    const entry = diaryEntry(state, plan, NOW);
    expect(entry.status).toBe("applied");
    expect(entry.deep).toMatchObject({ merged: 1, promoted: 1 });
    expect(entry.markdown).toContain("1 merged, 1 promoted");
  });

  it("gates proposals: unstaged merges, low confidence, unknown types, existing ids", async () => {
    const snap = seeded();
    const state = await runToDeep(
      snap,
      fakeLlm({
        merges: [
          { keep: "auth", drop: "login-flow", confidence: 0.99 },
          { keep: "session-refresh", drop: "session-refreshing", confidence: 0.5 },
        ],
        promotions: [
          { task: "task-rate-limit", title: "x", type: "banana", body: "b", confidence: 0.9 },
          { task: "task-rate-limit", title: "Auth", type: "constraint", body: "b", confidence: 0.9 },
          { task: "not-a-task", title: "y", type: "constraint", body: "b", confidence: 0.9 },
        ],
        links: [{ from: "auth", to: "ghost", relation: "related_to", confidence: 0.9 }],
        contradictions: [],
      }),
    );
    const plan = planDeep(state, snap, { now: NOW });
    expect(plan.status).toBe("nothing");
    expect(plan.ops).toEqual([]);
    expect(plan.rejected).toEqual({
      "not-staged": 2,
      "below-threshold": 1,
      "bad-type": 1,
      exists: 1,
      missing: 1,
    });
  });

  it("files contradictions as open tasks instead of picking a side", async () => {
    const snap = seeded();
    const state = await runToDeep(
      snap,
      fakeLlm({
        contradictions: [
          { ids: ["session-refresh", "login-flow"], summary: "They disagree on TTL.", confidence: 0.8 },
        ],
      }),
    );
    const plan = planDeep(state, snap, { now: NOW });
    expect(plan.touched).toBe(0);
    const task = plan.ops[0].after!;
    expect(task).toMatchObject({
      type: "task",
      taskStatus: "open",
      tags: ["dream", "contradiction"],
      relations: { related_to: ["login-flow", "session-refresh"] },
    });
  });

  it("rejects a sweep that would touch more than the loss threshold", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const plan = planDeep(state, snap, {
      now: NOW,
      options: { minTouchAllowance: 1, maxTouchFraction: 0.2 },
    });
    expect(plan.status).toBe("rejected");
    expect(plan.ops).toEqual([]);
    const entry = diaryEntry(state, plan, NOW);
    expect(entry.status).toBe("rejected");
    expect(entry.markdown).toContain("Nothing was written");
  });

  it("does not mutate the snapshot", async () => {
    const snap = seeded();
    const before = JSON.stringify(snap.concepts);
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    planDeep(state, snap, { now: NOW });
    expect(JSON.stringify(snap.concepts)).toBe(before);
  });
});

describe("per-vault settings", () => {
  it("defaults reproduce today's engine options", () => {
    const o = dreamOptionsFromSettings(normalizeDreamSettings(undefined));
    expect(o).toMatchObject({
      minMergeConfidence: DREAM_DEFAULTS.minMergeConfidence,
      minPromoteConfidence: DREAM_DEFAULTS.minPromoteConfidence,
      minLinkConfidence: DREAM_DEFAULTS.minLinkConfidence,
      minContradictionConfidence: DREAM_DEFAULTS.minContradictionConfidence,
      maxMerges: 5,
      maxPromotions: 5,
      maxLinks: 10,
      maxContradictions: 3,
      maxTouchFraction: 0.2,
      minTouchAllowance: 3,
    });
    expect(normalizeDreamSettings({})).toEqual(DREAM_SETTINGS_DEFAULTS);
  });

  it("clamps every field into bounds and never loosens the loss rail", () => {
    const s = normalizeDreamSettings({
      cadenceHours: 9999,
      runHourUtc: 30,
      mode: "yolo",
      phases: { merges: "no", links: false },
      thresholds: { merge: 0.1, promote: 2, link: "0.75" },
      caps: { maxMerges: 0, maxLinks: 500, maxContradictions: 2.6 },
      lossRail: { maxTouchFraction: 0.9, minTouchAllowance: 50 },
      llm: { provider: "gpt", model: "bad model!" },
    });
    expect(s.cadenceHours).toBe(168);
    expect(s.runHourUtc).toBe(23);
    expect(s.mode).toBe("apply");
    expect(s.phases).toEqual({ merges: true, promotions: true, links: false, contradictions: true, attach: true });
    expect(s.thresholds).toEqual({ merge: 0.5, promote: 1, link: 0.75, contradiction: 0.6, attach: 0.75 });
    expect(s.caps).toEqual({ maxMerges: 1, maxPromotions: 5, maxLinks: 50, maxContradictions: 3, maxAttach: 20 });
    expect(s.lossRail).toEqual({ maxTouchFraction: 0.2, minTouchAllowance: 3 });
    expect(s.llm).toEqual({ provider: "auto", model: null });
  });

  it("patches nested objects field by field; null clears run hour and model", () => {
    let s = patchDreamSettings(DREAM_SETTINGS_DEFAULTS, {
      mode: "propose",
      runHourUtc: 3,
      phases: { contradictions: false },
      caps: { maxLinks: 4 },
      lossRail: { maxTouchFraction: 0.05 },
      llm: { provider: "byok", model: "claude-sonnet-5-5" },
    });
    expect(s).toMatchObject({
      mode: "propose",
      runHourUtc: 3,
      phases: { merges: true, contradictions: false },
      caps: { maxLinks: 4, maxMerges: 5 },
      lossRail: { maxTouchFraction: 0.05, minTouchAllowance: 3 },
      llm: { provider: "byok", model: "claude-sonnet-5-5" },
    });
    s = patchDreamSettings(s, { runHourUtc: null, llm: { model: null } });
    expect(s.runHourUtc).toBeNull();
    expect(s.llm).toEqual({ provider: "byok", model: null });
    expect(dreamOptionsFromSettings(s)).toMatchObject({ maxLinks: 4, maxTouchFraction: 0.05 });
  });

  it("schedules at the preferred UTC hour when the cadence is at least a day", () => {
    const last = Date.parse("2026-10-27T15:20:00.000Z");
    const now = last + 1000;
    expect(new Date(nextDreamDue(last, now, { cadenceHours: 24, runHourUtc: null })).toISOString()).toBe(
      "2026-10-28T15:20:00.000Z",
    );
    expect(new Date(nextDreamDue(last, now, { cadenceHours: 24, runHourUtc: 3 })).toISOString()).toBe(
      "2026-10-29T03:00:00.000Z",
    );
    expect(new Date(nextDreamDue(last, now, { cadenceHours: 24, runHourUtc: 18 })).toISOString()).toBe(
      "2026-10-28T18:00:00.000Z",
    );
    // Below a day the run hour is ignored.
    expect(new Date(nextDreamDue(last, now, { cadenceHours: 6, runHourUtc: 3 })).toISOString()).toBe(
      "2026-10-27T21:20:00.000Z",
    );
  });

  it("a phase that is off is not asked of the model and its proposals are rejected", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const options = { phases: { ...DREAM_DEFAULTS.phases, merges: false } };
    const prompt = JSON.parse(remChunkPrompt(state, snap, 0, options)) as Record<string, unknown>;
    expect(prompt.duplicates).toEqual([]);
    expect(prompt.off).toEqual(["merges"]);
    expect(JSON.parse(remChunkPrompt(state, snap, 0)).off).toBeUndefined();
    const plan = planDeep(state, snap, { now: NOW, options });
    expect(plan.rejected["phase-off"]).toBe(1);
    expect(plan.applied.map((a) => a.kind)).toEqual(["promote"]);
  });

  it("propose → apply: holds gated changes, then applies the approved subset", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const plan = planDeep(state, snap, { now: NOW });
    const proposed = diaryEntry(state, plan, NOW, { mode: "propose" });
    expect(proposed.status).toBe("proposed");
    expect(proposed.mode).toBe("propose");
    expect(proposed.deep.status).toBe("proposed");
    expect(proposed.applied).toEqual([]);
    expect(proposed.proposals?.map((p) => [p.n, p.kind, p.decision])).toEqual([
      [0, "merge", "pending"],
      [1, "promote", "pending"],
    ]);
    expect(proposed.markdown).toContain("held for approval");

    // Approve only the promotion (#1), re-planned against the vault as it is now.
    const pending = { ...state, rem: { ...state.rem, proposals: selectProposals(plan.accepted, [1]) } };
    const replan = planDeep(pending, snap, { now: NOW });
    expect(replan.applied.map((a) => a.kind)).toEqual(["promote"]);
    const decided = decideEntry(proposed, replan, [1], NOW);
    expect(decided.status).toBe("applied");
    expect(decided.deep).toMatchObject({ status: "applied", promoted: 1, merged: 0 });
    expect(decided.proposals?.map((p) => p.decision)).toEqual(["rejected", "approved"]);
    expect(decided.decidedAt).toBe(NOW);

    const dismissed = decideEntry(proposed, null, [], NOW);
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.proposals?.every((p) => p.decision === "rejected")).toBe(true);
  });

  it("an approved proposal whose target has gone is re-gated, not forced", async () => {
    const snap = seeded();
    const state = await runToDeep(snap, fakeLlm(PROPOSALS));
    const plan = planDeep(state, snap, { now: NOW });
    const later: DreamSnapshot = {
      concepts: snap.concepts.filter((c) => c.id !== "session-refreshing"),
    };
    const pending = { ...state, rem: { ...state.rem, proposals: selectProposals(plan.accepted) } };
    const replan = planDeep(pending, later, { now: NOW });
    expect(replan.rejected.missing).toBe(1);
    expect(replan.applied.map((a) => a.kind)).toEqual(["promote"]);
  });
});

describe("locked concepts", () => {
  it("are never merged away or into (a decision request's asker holds its id)", async () => {
    const locking = (id: string): DreamSnapshot => {
      const snap = seeded();
      return { ...snap, concepts: snap.concepts.map((c) => (c.id === id ? { ...c, locked: true as const } : c)) };
    };
    const open = await runToDeep(seeded(), fakeLlm(PROPOSALS));
    expect(open.light.duplicates).toHaveLength(1);
    for (const id of ["session-refresh", "session-refreshing"]) {
      const snap = locking(id);
      expect((await runToDeep(snap, fakeLlm(PROPOSALS))).light.duplicates).toEqual([]);
      // Staged before it was locked: the plan refuses it.
      const plan = planDeep(open, snap, { now: NOW });
      expect(plan.rejected.protected).toBe(1);
      expect(plan.ops.some((op) => op.id === "session-refreshing" && op.after === null)).toBe(false);
    }
  });
});

describe("mergeDreamConcept", () => {
  const base = {
    id: "t",
    title: "T",
    type: "task",
    status: "active",
    tags: ["job-running"],
    codeAreas: [],
    taskStatus: "taken" as const,
    takenBy: "w",
    relations: {},
    body: "Body.\n",
  };
  it("applies only what the dream changed; everything else is the concept as it is now", () => {
    const after = { ...base, relations: { related_to: ["x"] } };
    const current = { ...base, tags: ["job-review"], body: "Edited.\n", taskStatus: "done" as const };
    expect(mergeDreamConcept(base, after, current)).toEqual({ ...current, relations: { related_to: ["x"] } });
  });
  it("a field both changed takes the dream's value; a create or a vanished concept is written as planned", () => {
    const after = { ...base, body: "Merged.\n" };
    expect(mergeDreamConcept(base, after, { ...base, body: "Edited.\n" }).body).toBe("Merged.\n");
    expect(mergeDreamConcept(null, after, { ...base, tags: ["z"] })).toEqual(after);
    expect(mergeDreamConcept(base, after, null)).toEqual(after);
  });
  it("drops an optional field the dream cleared", () => {
    const after = { ...base, takenBy: undefined };
    expect(mergeDreamConcept(base, after, base)).not.toHaveProperty("takenBy");
  });

  const claimed = { ...base, takenAt: T0, doneAt: NOW };
  const claimOf = (c: DreamConcept) => [c.taskStatus, c.takenBy, c.takenAt, c.doneAt];
  it("a move to open drops the claim and doneAt, a move to taken drops doneAt, a move to done keeps the claim", () => {
    const done = { ...claimed, taskStatus: "done" as const };
    expect(claimOf(mergeDreamConcept(claimed, { ...claimed, taskStatus: "open" }, claimed))).toEqual(["open", undefined, undefined, undefined]);
    expect(claimOf(mergeDreamConcept(done, { ...done, taskStatus: undefined }, done))).toEqual([undefined, undefined, undefined, undefined]);
    expect(claimOf(mergeDreamConcept(done, { ...done, taskStatus: "taken" }, done))).toEqual(["taken", "w", T0, undefined]);
    expect(claimOf(mergeDreamConcept(claimed, { ...claimed, taskStatus: "done" }, claimed))).toEqual(["done", "w", T0, NOW]);
  });
  it("judges the move from the status the task has now, and only for a task that stays one", () => {
    // Claimed after the dream planned done → open: that claim goes with the move.
    const planned = { ...base, taskStatus: "done" as const, takenBy: undefined };
    expect(claimOf(mergeDreamConcept(planned, { ...planned, taskStatus: "open" }, claimed))).toEqual(["open", undefined, undefined, undefined]);
    // An edit inside the bucket, and a retype, keep all three.
    expect(claimOf(mergeDreamConcept(claimed, { ...claimed, title: "New" }, claimed))).toEqual(claimOf(claimed));
    expect(mergeDreamConcept(claimed, { ...claimed, type: "story", taskStatus: undefined }, claimed)).toMatchObject({ takenBy: "w", takenAt: T0, doneAt: NOW });
  });
});

describe("attach orphans", () => {
  /** A vault with a domain, a feature in it, and orphans: one clear match, one ambiguous, one unmatched. */
  function orphaned(): DreamSnapshot {
    return {
      concepts: [
        concept("billing", { type: "domain", title: "Billing", body: "Invoices and payments.\n" }),
        concept("auth", { type: "domain", title: "Authentication", body: "Sign-in.\n", relations: { related_to: ["billing"] } }),
        concept("invoice-pdf", { title: "Invoice PDF", relations: { part_of: ["billing"] } }),
        concept("billing-retries", { title: "Billing retries", body: "Retry failed billing charges.\n" }),
        concept("checkout-auth", { title: "Checkout auth", body: "Billing authentication at checkout.\n" }),
        concept("zebra", { type: "glossary", title: "Zebra", body: "Stripes.\n" }),
        concept("old-task", { type: "task", taskStatus: "done", title: "Billing retries", body: "Done.\n", relations: { part_of: ["billing"] } }),
      ],
    };
  }

  it("light stages each orphan's one clear match and lists the ambiguous ones", () => {
    const state = startSweep({ id: "d", trigger: "manual", now: NOW, since: null, snapshot: orphaned() });
    expect(state.light.orphans).toBe(3);
    expect(state.rem.proposals.attach).toEqual([
      { from: "billing-retries", to: "billing", relation: "part_of", confidence: expect.any(Number) },
    ]);
    expect(state.light.orphanSuggestions?.map((x) => x.id)).toEqual(["checkout-auth"]);
    expect(hasAttachProposals(state)).toBe(true);
  });

  it("only orphans changed since the last sweep are staged: an unchanged vault goes idle", () => {
    const snap = orphaned();
    const idle = startSweep({ id: "d", trigger: "manual", now: NOW, since: NOW, snapshot: snap });
    expect(idle.light.orphans).toBe(3);
    expect(idle.rem.proposals.attach).toEqual([]);
    expect(idle.light.orphanSuggestions).toEqual([]);
    expect(isEmptySweep(idle)).toBe(true);
    // An orphan written after the last sweep is staged (and makes the sweep non-empty).
    const later = "2026-10-28T00:00:00.000Z";
    const touched = {
      concepts: snap.concepts.map((c) => (c.id === "billing-retries" ? { ...c, updatedAt: later } : c)),
    };
    const next = startSweep({ id: "d", trigger: "manual", now: later, since: NOW, snapshot: touched });
    expect(next.rem.proposals.attach?.map((l) => l.from)).toEqual(["billing-retries"]);
    expect(isEmptySweep(next)).toBe(false);
  });

  it("deep applies attach links with REM skipped, counted in the diary", async () => {
    const snap = orphaned();
    const state = await runToDeep(snap, null, null);
    expect(state.rem.status).toBe("skipped");
    const plan = planDeep(state, snap, { now: NOW });
    expect(plan.status).toBe("apply");
    expect(plan.applied).toEqual([expect.objectContaining({ kind: "attach", id: "billing-retries" })]);
    expect(plan.ops[0].after?.relations).toEqual({ part_of: ["billing"] });
    const entry = diaryEntry(state, plan, NOW);
    expect(entry.deep.attached).toBe(1);
    expect(entry.orphanSuggestions?.[0].id).toBe("checkout-auth");
    expect(entry.markdown).toContain("1 orphan attached");
    expect(entry.markdown).toContain("Orphans without a clear match");
  });

  it("respects the phase toggle, the threshold, the cap and an orphan linked since", async () => {
    const snap = orphaned();
    const off = startSweep({ id: "d", trigger: "manual", now: NOW, since: null, snapshot: snap, options: { phases: { ...DREAM_DEFAULTS.phases, attach: false } } });
    expect(off.rem.proposals.attach).toEqual([]);
    expect(off.light.orphanSuggestions).toEqual([]);

    const state = startSweep({ id: "d", trigger: "manual", now: NOW, since: null, snapshot: snap });
    expect(planDeep(state, snap, { now: NOW, options: { minAttachConfidence: 1 } }).rejected).toEqual({ "below-threshold": 1 });
    expect(planDeep(state, snap, { now: NOW, options: { maxAttach: 1 } }).applied).toHaveLength(1);
    expect(
      planDeep(state, snap, { now: NOW, options: { phases: { ...DREAM_DEFAULTS.phases, attach: false } } }).rejected,
    ).toEqual({ "phase-off": 1 });
    // Linked by someone between light and deep: nothing to do.
    const moved = {
      concepts: snap.concepts.map((c) => (c.id === "billing-retries" ? { ...c, relations: { related_to: ["auth"] } } : c)),
    };
    expect(planDeep(state, moved, { now: NOW }).rejected).toEqual({ exists: 1 });
  });

  it("propose mode holds attach links as proposals; apply re-plans the chosen ones", async () => {
    const snap = orphaned();
    const state = await runToDeep(snap, null, null);
    const plan = planDeep(state, snap, { now: NOW });
    const entry = diaryEntry(state, plan, NOW, { mode: "propose" });
    expect(entry.status).toBe("proposed");
    expect(entry.proposals).toEqual([expect.objectContaining({ n: 0, kind: "attach", id: "billing-retries" })]);
    const pending = { ...state, rem: { ...state.rem, proposals: plan.accepted } };
    const chosen = { ...pending, rem: { ...pending.rem, proposals: selectProposals(pending.rem.proposals, [0]) } };
    const replanned = planDeep(chosen, snap, { now: NOW });
    expect(replanned.applied.map((a) => a.kind)).toEqual(["attach"]);
    const none = { ...pending, rem: { ...pending.rem, proposals: selectProposals(pending.rem.proposals, []) } };
    expect(planDeep(none, snap, { now: NOW }).status).toBe("nothing");
  });

  it("attach fills only the loss-rail allowance left, so an orphan backlog never rejects the plan", () => {
    // A linked domain + 12 orphans that each clearly match it: allowance = max(3, floor(0.2 × 14)) = 3.
    const concepts = [
      concept("billing", { type: "domain", title: "Billing", body: "Invoices.\n" }),
      concept("payments", { type: "domain", title: "Payments", relations: { related_to: ["billing"] } }),
      ...Array.from({ length: 12 }, (_, i) =>
        concept(`billing-thing-${i}`, { title: `Billing thing ${i}`, body: `Billing chore ${i}.\n` }),
      ),
    ];
    const snap = { concepts };
    const state = startSweep({ id: "d", trigger: "manual", now: NOW, since: null, snapshot: snap });
    expect(state.rem.proposals.attach).toHaveLength(12);
    const plan = planDeep(state, snap, { now: NOW });
    expect(plan.status).toBe("apply");
    expect(plan.allowance).toBe(3);
    expect(plan.touched).toBe(3);
    expect(plan.applied.filter((a) => a.kind === "attach")).toHaveLength(3);
    expect(plan.rejected).toEqual({ cap: 9 });
  });

  it("settings carry the attach toggle, threshold and cap", () => {
    const s = normalizeDreamSettings({ phases: { attach: false }, thresholds: { attach: 0.2 }, caps: { maxAttach: 999 } });
    expect(s.phases.attach).toBe(false);
    expect(s.thresholds.attach).toBe(0.5);
    expect(s.caps.maxAttach).toBe(50);
    expect(dreamOptionsFromSettings(s)).toMatchObject({ minAttachConfidence: 0.5, maxAttach: 50, phases: { attach: false } });
  });
});

describe("dream merges obey the orphan invariant", () => {
  it("a merge that would orphan a concept is rejected and undone; the rest of the plan stands", () => {
    // a ↔ b only link each other; merging b into a would leave a with only a self-link.
    const snap = {
      concepts: [
        concept("a", { title: "Session refresh", relations: { related_to: ["b"] } }),
        concept("b", { title: "Session refresh" }),
        concept("c", { type: "domain", relations: { related_to: ["d"] } }),
        concept("d", { type: "domain" }),
      ],
    };
    let state = startSweep({ id: "d1", trigger: "manual", now: NOW, since: null, snapshot: snap });
    state = { ...state, phase: "deep", rem: { ...state.rem, status: "ok", proposals: { ...state.rem.proposals, merges: [{ keep: "a", drop: "b", confidence: 0.99 }] } } };
    state.light.duplicates = [{ a: "a", b: "b", score: 1, basis: "lexical" }];
    const plan = planDeep(state, snap, { now: NOW });
    expect(plan.rejected).toMatchObject({ orphans: 1 });
    expect(plan.applied.filter((x) => x.kind === "merge")).toEqual([]);
    expect(plan.ops.find((o) => o.id === "b")).toBeUndefined();
  });

  it("property: random merge proposals never raise the orphan count of the plan's after-state", () => {
    let seed = 11;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 150; run++) {
      const ids = Array.from({ length: 6 }, (_, i) => `c${i}`);
      const concepts = ids.map((id) =>
        concept(id, { title: "Same title", relations: rnd(3) ? { related_to: [ids[rnd(ids.length)]] } : {} }),
      );
      const snap = { concepts };
      const before = findOrphans(concepts).length;
      let state = startSweep({ id: "d", trigger: "manual", now: NOW, since: null, snapshot: snap, options: { phases: { ...DREAM_DEFAULTS.phases, attach: false } } });
      const merges = Array.from({ length: 3 }, () => ({ keep: ids[rnd(6)], drop: ids[rnd(6)], confidence: 0.99 }));
      state = { ...state, rem: { ...state.rem, status: "ok", proposals: { ...state.rem.proposals, merges } } };
      state.light.duplicates = merges.map((m) => ({ a: m.keep < m.drop ? m.keep : m.drop, b: m.keep < m.drop ? m.drop : m.keep, score: 1, basis: "lexical" as const }));
      const plan = planDeep(state, snap, { now: NOW, options: { maxTouchFraction: 0.2, minTouchAllowance: 3 } });
      const after = new Map(concepts.map((c) => [c.id, c]));
      for (const op of plan.ops) {
        if (op.after) after.set(op.id, op.after);
        else after.delete(op.id);
      }
      expect(findOrphans([...after.values()]).length).toBeLessThanOrEqual(before);
    }
  });
});
