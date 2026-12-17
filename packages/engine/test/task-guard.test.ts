import { describe, expect, it } from "vitest";
import {
  DEFAULT_TASK_GUARD_SETTINGS,
  alsoReportedSection,
  createSerialQueue,
  existsConflict,
  firstFreeTaskId,
  planDuplicateReport,
  mergeRelations,
  normalizeTaskGuardSettings,
  patchTaskGuardSettings,
  runCreateTask,
  taskGuardQuery,
  taskSimilarity,
  type TaskGuardHost,
  type TaskGuardRecord,
  type UpsertInput,
} from "../src/index.js";

/** An in-memory host: records are the vault, search returns every id (the guard rescores). */
function memHost(records: TaskGuardRecord[], opts: { cosine?: Record<string, number> } = {}) {
  const store = new Map(records.map((r) => [r.id, { ...r }]));
  const writes: { input: UpsertInput & { id: string }; mode: string }[] = [];
  const reopened: string[] = [];
  const host: TaskGuardHost<TaskGuardRecord> = {
    get: (id) => store.get(id) ?? null,
    search: async () => [...store.keys()].map((id) => ({ id })),
    ...(opts.cosine
      ? { cosine: async (_t: string, ids: string[]) => new Map(ids.filter((i) => i in opts.cosine!).map((i) => [i, opts.cosine![i]])) }
      : {}),
    commitCreate: async (base, fields, { unique }) => {
      const id = unique ? firstFreeTaskId(base, (x) => store.has(x)) : base;
      if (!unique && store.has(base)) return { existing: store.get(base)! };
      writes.push({ input: { ...fields, id }, mode: "create" });
      const rec: TaskGuardRecord = {
        id,
        title: fields.title,
        type: fields.type ?? "concept",
        body: fields.body,
        tags: fields.tags ?? [],
        codeAreas: fields.codeAreas ?? [],
        relations: fields.relations ?? {},
        taskStatus: fields.taskStatus,
      };
      store.set(id, rec);
      return { task: rec };
    },
    commitMerge: async (id, plan) => {
      const current = store.get(id);
      if (!current || current.type !== "task") return null;
      const w = plan(current);
      writes.push({
        input: { id, title: w.title, body: w.body, type: "task", tags: w.tags, codeAreas: w.codeAreas, relations: w.relations },
        mode: "merge",
      });
      const rec: TaskGuardRecord = { ...current, title: w.title, body: w.body, tags: w.tags, codeAreas: w.codeAreas, relations: w.relations };
      if (w.reopen) {
        rec.taskStatus = "open";
        reopened.push(id);
      }
      store.set(id, rec);
      return { task: rec, reopened: w.reopen };
    },
  };
  return { host, store, writes, reopened };
}

const task = (id: string, title: string, body = "", extra: Partial<TaskGuardRecord> = {}): TaskGuardRecord => ({
  id,
  title,
  type: "task",
  body,
  tags: [],
  codeAreas: [],
  relations: {},
  taskStatus: "open",
  ...extra,
});

/** A domain record, so a task's `domain` link names an existing concept. */
const dom = (id: string): TaskGuardRecord => ({ id, title: id, type: "domain", body: "", tags: [], codeAreas: [], relations: {} });

describe("taskSimilarity", () => {
  const sim = (a: string, b: string, ab = "", bb = "") => taskSimilarity({ title: a, body: ab }, { title: b, body: bb });

  it("is 1 for titles with the same slug", () => {
    expect(sim("Fix login redirect", "fix-login  REDIRECT!")).toBe(1);
  });

  it("scores rewordings of the same work at/above the default threshold", () => {
    const t = DEFAULT_TASK_GUARD_SETTINGS.lexicalThreshold;
    expect(sim("Login redirect loops on Safari", "Safari login redirect loops forever")).toBeGreaterThanOrEqual(t);
    expect(
      sim(
        "Burndown velocity ignores reopened tasks",
        "Reopened tasks are ignored by burndown velocity",
        "Velocity drops reopened tasks.",
        "Burndown velocity skips tasks that were reopened.",
      ),
    ).toBeGreaterThanOrEqual(t);
  });

  it("keeps near-misses that share a topic or a verb below the threshold", () => {
    const t = DEFAULT_TASK_GUARD_SETTINGS.lexicalThreshold;
    // Same area, different work.
    expect(sim("Burndown chart: velocity panel", "Burndown chart: scope change markers")).toBeLessThan(t);
    expect(sim("Graph zoom resets on refresh", "Graph search misses titles")).toBeLessThan(t);
    // Only the task verb in common.
    expect(sim("Add logout button", "Add CSV export")).toBeLessThan(t);
    expect(sim("Fix login redirect loop", "Fix invoice rounding")).toBe(0);
    // Short generic titles.
    expect(sim("Task A", "Task B")).toBe(0);
  });

  it("the query is the title plus the head of the body", () => {
    const q = taskGuardQuery("  Title ", `${"x".repeat(1000)}`);
    expect(q.startsWith("Title\n")).toBe(true);
    expect(q.length).toBeLessThanOrEqual("Title\n".length + 400);
  });
});

describe("settings", () => {
  it("fills defaults, clamps thresholds, ignores junk", () => {
    expect(normalizeTaskGuardSettings(undefined)).toEqual(DEFAULT_TASK_GUARD_SETTINGS);
    expect(
      normalizeTaskGuardSettings({
        lexicalThreshold: 0,
        semanticThreshold: 2,
        similarity: "no",
        extra: 1,
        autoLinkThreshold: 0.1,
        autoLinkMargin: 9,
      }),
    ).toEqual({
      similarity: true,
      lexicalThreshold: 0.3,
      semanticThreshold: 1,
      autoLinkThreshold: 0.5,
      autoLinkMargin: 0.5,
    });
    expect(patchTaskGuardSettings(DEFAULT_TASK_GUARD_SETTINGS, { similarity: false, lexicalThreshold: undefined })).toEqual({
      ...DEFAULT_TASK_GUARD_SETTINGS,
      similarity: false,
    });
  });
});

describe("helpers", () => {
  it("firstFreeTaskId finds the first free suffix", () => {
    const taken = new Set(["a", "a-2"]);
    expect(firstFreeTaskId("a", (id) => taken.has(id))).toBe("a-3");
    expect(firstFreeTaskId("b", (id) => taken.has(id))).toBe("b");
  });

  it("planDuplicateReport reopens only a task that is done in the revision it is applied to", () => {
    const report = { title: "R", body: "b", reopen: true };
    expect(planDuplicateReport(task("t", "T", "", { taskStatus: "done" }), report, "2026-11-20").reopen).toBe(true);
    expect(planDuplicateReport(task("t", "T", "", { taskStatus: "taken" }), report, "2026-11-20").reopen).toBe(false);
    expect(planDuplicateReport(task("t", "T", "", { taskStatus: "done" }), { ...report, reopen: false }, "2026-11-20").reopen).toBe(false);
  });

  it("existsConflict escapes line breaks and quotes in the one-line error, keeping the raw title in the payload", () => {
    const c = existsConflict(task("invoice-rounding", 'Invoice\n"rounding"'));
    expect(c.error).not.toContain("\n");
    expect(c.error).toContain('"Invoice\\n\\"rounding\\""');
    if (c.conflict !== "exists") throw new Error("unreachable");
    expect(c.existing.title).toBe('Invoice\n"rounding"');
  });

  it("mergeRelations unions per relation", () => {
    expect(mergeRelations({ part_of: ["d"], realizes: ["f"] }, { part_of: ["d", "e"], governed_by: ["s"] })).toEqual({
      part_of: ["d", "e"],
      realizes: ["f"],
      governed_by: ["s"],
    });
  });

  it("alsoReportedSection is dated and carries the reported title", () => {
    expect(alsoReportedSection("New title", " body \n", "2026-11-20")).toBe(
      "## Also reported (2026-11-20)\n\n**New title**\n\nbody\n",
    );
    expect(alsoReportedSection("T", "", "2026-11-20")).toBe("## Also reported (2026-11-20)\n\n**T**\n");
  });
});

describe("runCreateTask", () => {
  it("creates a new task with its links (mode create)", async () => {
    const { host, writes } = memHost([dom("billing")]);
    const out = await runCreateTask({ title: "Wire billing", body: "x", domain: "billing", tags: ["high"] }, host);
    expect(out).toMatchObject({ ok: true, resolution: "created", task: { id: "wire-billing", taskStatus: "open" } });
    expect(writes).toEqual([
      {
        mode: "create",
        input: expect.objectContaining({ id: "wire-billing", type: "task", taskStatus: "open", relations: { part_of: ["billing"] } }),
      },
    ]);
  });

  it("exists: refuses the derived id and writes nothing", async () => {
    const { host, writes } = memHost([task("wire-billing", "Wire billing", "Old.\n\n## Outcome\n\nDone.", { taskStatus: "done" })]);
    const out = await runCreateTask({ title: "Wire Billing", body: "new" }, host);
    expect(out).toMatchObject({
      ok: false,
      conflict: { conflict: "exists", existing: { id: "wire-billing", title: "Wire billing", type: "task", taskStatus: "done" } },
    });
    if (out.ok || !("conflict" in out)) throw new Error("unreachable");
    expect(out.conflict.error).toContain('"wire-billing"');
    expect(out.conflict.error).toContain("duplicateOf");
    expect(writes).toHaveLength(0);
  });

  it("similar: refuses with task candidates (any status) and features as context", async () => {
    const { host, writes } = memHost([
      task("login-redirect-loops-on-safari", "Login redirect loops on Safari", "", { taskStatus: "done" }),
      task("invoice-rounding", "Invoice rounding is off by a cent"),
      { ...task("safari-login", "Safari login redirect loops"), type: "feature", taskStatus: undefined },
      { ...task("auth", "Safari login redirect loops"), type: "domain", taskStatus: undefined },
    ]);
    const out = await runCreateTask({ title: "Safari login redirect loops forever", body: "" }, host);
    if (out.ok || !("conflict" in out) || out.conflict.conflict !== "similar") throw new Error("expected similar");
    expect(out.conflict.candidates).toEqual([
      expect.objectContaining({ id: "login-redirect-loops-on-safari", taskStatus: "done", basis: "lexical" }),
    ]);
    expect(out.conflict.context.map((c) => c.id)).toEqual(["safari-login"]);
    expect(out.conflict.candidates[0].score).toBeGreaterThanOrEqual(0.7);
    expect(out.conflict.error).toMatch(/similar task already in the vault: "login-redirect-loops-on-safari" \(done, score/);
    expect(writes).toHaveLength(0);
  });

  it("similar via embeddings: a semantic score at/above its threshold refuses even when words differ", async () => {
    const { host } = memHost([task("sso-breaks", "SSO handshake fails for Okta tenants")], {
      cosine: { "sso-breaks": 0.95 },
    });
    const out = await runCreateTask({ title: "Okta sign-in broken", body: "" }, host);
    if (out.ok || !("conflict" in out) || out.conflict.conflict !== "similar") throw new Error("expected similar");
    expect(out.conflict.candidates[0]).toMatchObject({ id: "sso-breaks", basis: "semantic", score: 0.95 });

    const below = memHost([task("sso-breaks", "SSO handshake fails for Okta tenants"), dom("auth")], { cosine: { "sso-breaks": 0.85 } });
    expect((await runCreateTask({ title: "Okta sign-in broken", body: "", domain: "auth" }, below.host)).ok).toBe(true);
  });

  it("ignores the task's own link targets and honours similarity: false", async () => {
    const recs = [task("checkout-retry", "Checkout retry on decline"), dom("checkout")];
    const linked = memHost(recs);
    expect((await runCreateTask({ title: "Checkout retry on card decline", body: "", realizes: ["checkout-retry"] }, linked.host)).ok).toBe(true);
    const off = memHost(recs);
    const out = await runCreateTask(
      { title: "Checkout retry on card decline", body: "", domain: "checkout" },
      off.host,
      { settings: { ...DEFAULT_TASK_GUARD_SETTINGS, similarity: false } },
    );
    expect(out.ok).toBe(true);
    const strict = memHost(recs);
    expect(
      (await runCreateTask({ title: "Checkout retry on card decline", body: "", domain: "checkout" }, strict.host, {
        settings: { ...DEFAULT_TASK_GUARD_SETTINGS, lexicalThreshold: 0.99 },
      })).ok,
    ).toBe(true);
  });

  it("force: a unique id and related_to edges to the existing and similar tasks", async () => {
    const { host, writes } = memHost([
      task("wire-billing", "Wire billing"),
      task("wire-billing-2", "Wire billing"),
      task("wire-billing-webhooks", "Wire billing webhooks"),
    ]);
    const out = await runCreateTask({ title: "Wire billing", body: "y", domain: "billing", force: true }, host);
    expect(out).toMatchObject({ ok: true, resolution: "forced", task: { id: "wire-billing-3" } });
    if (!out.ok || !("resolution" in out)) throw new Error("unreachable");
    expect(out.relatedTo).toEqual(expect.arrayContaining(["wire-billing", "wire-billing-2", "wire-billing-webhooks"]));
    expect(out.relatedTo?.[0]).toBe("wire-billing");
    expect(writes[0].mode).toBe("create");
    expect(writes[0].input.relations).toEqual({ part_of: ["billing"], related_to: out.relatedTo });
  });

  it("force with no conflict is a plain create", async () => {
    const { host } = memHost([dom("d")]);
    expect(await runCreateTask({ title: "Fresh", body: "", domain: "d", force: true }, host)).toMatchObject({
      ok: true,
      resolution: "created",
    });
  });

  it("duplicateOf: appends a dated Also reported section, merges tags/codeAreas/relations, keeps status", async () => {
    const { host, writes, reopened } = memHost([
      task("wire-billing", "Wire billing", "Original.\n\n## Outcome\n\nShipped.\n\n", {
        taskStatus: "done",
        tags: ["high"],
        codeAreas: ["a.ts"],
        relations: { part_of: ["billing"] },
      }),
    ]);
    const out = await runCreateTask(
      {
        title: "Billing webhooks drop events",
        body: "Seen again.",
        tags: ["high", "bug"],
        codeAreas: ["b.ts"],
        domain: "billing",
        realizes: ["stripe"],
        duplicateOf: "wire-billing",
      },
      host,
      { now: "2026-11-20T10:00:00.000Z" },
    );
    expect(out).toMatchObject({ ok: true, resolution: "merged", reopened: false, task: { id: "wire-billing", taskStatus: "done" } });
    expect(writes).toHaveLength(1);
    expect(writes[0].mode).toBe("merge");
    expect(writes[0].input).toMatchObject({
      id: "wire-billing",
      title: "Wire billing",
      tags: ["high", "bug"],
      codeAreas: ["a.ts", "b.ts"],
      relations: { part_of: ["billing"], realizes: ["stripe"] },
      body:
        "Original.\n\n## Outcome\n\nShipped.\n\n## Also reported (2026-11-20)\n\n**Billing webhooks drop events**\n\nSeen again.\n",
    });
    expect(writes[0].input.taskStatus).toBeUndefined();
    expect(reopened).toEqual([]);
  });

  it("duplicateOf + reopen reopens a done task only", async () => {
    const done = memHost([task("t", "T", "", { taskStatus: "done" })]);
    const out = await runCreateTask({ title: "T again", body: "", duplicateOf: "t", reopen: true }, done.host);
    expect(out).toMatchObject({ ok: true, resolution: "merged", reopened: true, task: { taskStatus: "open" } });
    expect(done.reopened).toEqual(["t"]);

    const taken = memHost([task("t", "T", "", { taskStatus: "taken" })]);
    const kept = await runCreateTask({ title: "T again", body: "", duplicateOf: "t", reopen: true }, taken.host);
    expect(kept).toMatchObject({ ok: true, reopened: false, task: { taskStatus: "taken" } });
    expect(taken.reopened).toEqual([]);
  });

  it("duplicateOf skips the exists and similarity checks", async () => {
    const { host } = memHost([task("t", "Same title"), task("u", "Other")]);
    expect(await runCreateTask({ title: "Same title", body: "", duplicateOf: "u" }, host)).toMatchObject({
      ok: true,
      resolution: "merged",
      task: { id: "u" },
    });
  });

  it("a create that loses the race at commit returns the structured exists refusal", async () => {
    const { host, store } = memHost([dom("billing")]);
    const raced: TaskGuardHost<TaskGuardRecord> = {
      ...host,
      commitCreate: async (base, fields, opts) => {
        // Another writer claimed the id after the pre-check.
        store.set(base, task(base, "Wire billing", "theirs"));
        return host.commitCreate(base, fields, opts);
      },
    };
    const out = await runCreateTask({ title: "Wire billing", body: "mine", domain: "billing" }, raced);
    expect(out).toMatchObject({ ok: false, conflict: { conflict: "exists", existing: { id: "wire-billing" } } });
    expect(store.get("wire-billing")!.body).toBe("theirs");
  });

  it("duplicateOf works with a title that has no ASCII slug", async () => {
    const { host } = memHost([task("billing-total", "Billing total")]);
    const out = await runCreateTask({ title: "請求金額", body: "同じ問題", duplicateOf: "billing-total" }, host);
    expect(out).toMatchObject({ ok: true, resolution: "merged", task: { id: "billing-total" } });
    if (!out.ok || !("task" in out)) throw new Error("unreachable");
    expect(out.task.body).toContain("**請求金額**");
  });

  it("invalid input: empty title, unknown or non-task duplicateOf", async () => {
    const { host } = memHost([{ ...task("auth", "Auth"), type: "domain" }]);
    expect(await runCreateTask({ title: "  ", body: "" }, host)).toMatchObject({ ok: false, status: 400 });
    expect(await runCreateTask({ title: "!!!", body: "" }, host)).toMatchObject({ ok: false, status: 400 });
    expect(await runCreateTask({ title: "x", body: "", duplicateOf: "nope" }, host)).toMatchObject({
      ok: false,
      status: 404,
      invalid: 'no task with id "nope"',
    });
    expect(await runCreateTask({ title: "x", body: "", duplicateOf: "auth" }, host)).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses conflicting flags instead of ignoring one: reopen alone, duplicateOf with force", async () => {
    const { host, writes } = memHost([task("billing-total", "Billing total", "", { taskStatus: "done" })]);
    expect(await runCreateTask({ title: "Billing total wrong", body: "", reopen: true }, host)).toMatchObject({
      ok: false,
      status: 400,
      invalid: expect.stringContaining("reopen only applies with duplicateOf"),
    });
    expect(
      await runCreateTask({ title: "Billing total wrong", body: "", duplicateOf: "billing-total", force: true }, host),
    ).toMatchObject({ ok: false, status: 400, invalid: expect.stringContaining("duplicateOf and force conflict") });
    expect(writes).toHaveLength(0);
    // The false values are not conflicts.
    expect(
      await runCreateTask({ title: "Billing total wrong", body: "", duplicateOf: "billing-total", force: false, reopen: false }, host),
    ).toMatchObject({ ok: true, resolution: "merged" });
  });

  it("an existing non-task id is refused with a pick-another-title hint", async () => {
    const { host } = memHost([{ ...task("billing", "Billing"), type: "domain", taskStatus: undefined }]);
    const out = await runCreateTask({ title: "Billing", body: "" }, host);
    if (out.ok || !("conflict" in out)) throw new Error("unreachable");
    expect(out.conflict).toMatchObject({ conflict: "exists", existing: { id: "billing", type: "domain" } });
    expect("taskStatus" in (out.conflict as { existing: object }).existing).toBe(false);
    expect(out.conflict.error).toContain("different title");
  });

  // ------------------------------------------------------------ orphan guard

  const concept = (id: string, title: string, type: string, body = ""): TaskGuardRecord => ({
    id,
    title,
    type,
    body,
    tags: [],
    codeAreas: [],
    relations: {},
  });

  it("unlinked: refuses a task with no relation, with ranked suggestions and their relations", async () => {
    const { host, writes } = memHost([
      concept("billing", "Billing", "domain", "Invoices, payments and the Stripe integration."),
      concept("stripe-webhooks", "Stripe webhooks", "feature", "Billing events from Stripe."),
      concept("billing-spec", "Invoice rounding spec", "spec", "How invoices round totals."),
      concept("onboarding", "Onboarding", "domain", "Sign-up flow."),
    ]);
    const out = await runCreateTask(
      { title: "Invoice totals ignore Stripe credits", body: "Billing totals are off; the Stripe webhooks feed them." },
      host,
    );
    if (out.ok || !("conflict" in out) || out.conflict.conflict !== "unlinked") throw new Error("expected unlinked");
    const ids = out.conflict.suggestions.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(["billing", "stripe-webhooks", "billing-spec"]));
    expect(ids).not.toContain("onboarding");
    const rel = Object.fromEntries(out.conflict.suggestions.map((s) => [s.id, s.relation]));
    expect(rel).toMatchObject({ billing: "part_of", "stripe-webhooks": "realizes", "billing-spec": "governed_by" });
    expect(out.conflict.error).toContain("must link to the graph");
    expect(out.conflict.error).not.toContain("\n");
    expect(writes).toHaveLength(0);
  });

  it("unlinked: never suggests tasks, and says so when nothing matches", async () => {
    const { host } = memHost([task("other", "Invoice totals ignore Stripe credits later")]);
    const out = await runCreateTask(
      { title: "Invoice totals ignore Stripe credits", body: "" },
      host,
      { settings: { ...DEFAULT_TASK_GUARD_SETTINGS, similarity: false } },
    );
    if (out.ok || !("conflict" in out) || out.conflict.conflict !== "unlinked") throw new Error("expected unlinked");
    expect(out.conflict.suggestions).toEqual([]);
    expect(out.conflict.error).toContain("Nothing in the vault matched");
  });

  it("auto-links one clear match and reports autoLinked", async () => {
    const { host, writes } = memHost([
      concept("burndown-chart", "Burndown chart", "feature", "Velocity and scope lines."),
      concept("onboarding", "Onboarding", "domain"),
    ]);
    const out = await runCreateTask({ title: "Burndown chart misses reopened tasks", body: "" }, host);
    expect(out).toMatchObject({
      ok: true,
      resolution: "created",
      autoLinked: { id: "burndown-chart", relation: "realizes" },
    });
    expect(writes[0].input.relations).toEqual({ realizes: ["burndown-chart"] });
  });

  it("does not auto-link when the runner-up is close, or the top score is below the threshold", async () => {
    const close = memHost([
      concept("burndown-chart", "Burndown chart", "feature"),
      concept("burndown-panel", "Burndown chart panel", "feature"),
    ]);
    const a = await runCreateTask({ title: "Burndown chart panel misses reopened tasks", body: "burndown chart" }, close.host);
    expect(a).toMatchObject({ ok: false, conflict: { conflict: "unlinked" } });

    const low = memHost([concept("burndown-chart", "Burndown chart", "feature")]);
    const b = await runCreateTask({ title: "Burndown chart misses reopened tasks", body: "" }, low.host, {
      settings: { ...DEFAULT_TASK_GUARD_SETTINGS, autoLinkThreshold: 1 },
    });
    expect(b).toMatchObject({ ok: false, conflict: { conflict: "unlinked", suggestions: [{ id: "burndown-chart" }] } });
  });

  it("embedding cosine lifts a suggestion into an auto-link", async () => {
    const { host } = memHost([concept("auth", "Authentication", "domain"), concept("misc", "Misc", "domain")], {
      cosine: { auth: 0.93, misc: 0.2 },
    });
    expect(await runCreateTask({ title: "Okta sign-in broken", body: "" }, host)).toMatchObject({
      ok: true,
      autoLinked: { id: "auth", relation: "part_of" },
    });
  });

  it("a body wiki-link to an existing concept counts as a link; a pending one does not", async () => {
    const recs = [concept("billing", "Billing", "domain"), concept("x", "Unrelated words", "domain")];
    const linked = memHost(recs);
    expect(await runCreateTask({ title: "Totals wrong", body: "See [[billing]]." }, linked.host)).toMatchObject({
      ok: true,
      resolution: "created",
    });
    const pending = memHost(recs);
    expect(await runCreateTask({ title: "Totals wrong", body: "See [[not-yet]]." }, pending.host)).toMatchObject({
      ok: false,
      conflict: { conflict: "unlinked" },
    });
  });

  it("force does not create an unlinked task; only the host's allowOrphan (admin / migration) does, flagged", async () => {
    const { host, writes } = memHost([dom("other")]);
    expect(await runCreateTask({ title: "Lonely", body: "", force: true }, host)).toMatchObject({
      ok: false,
      conflict: { conflict: "unlinked" },
    });
    const out = await runCreateTask({ title: "Lonely", body: "" }, host, { allowOrphan: true });
    expect(out).toMatchObject({ ok: true, resolution: "created", unlinked: true, task: { id: "lonely" } });
    expect(writes[0].input.relations).toBeUndefined();
  });

  it("an auto-link is added to the caller's pending links, never replacing them", async () => {
    const { host, writes } = memHost([concept("burndown-chart", "Burndown chart", "feature", "Velocity.")]);
    const out = await runCreateTask({ title: "Burndown chart misses reopened tasks", body: "", epic: "charts-v2" }, host);
    expect(out).toMatchObject({ ok: true, autoLinked: { id: "burndown-chart", relation: "realizes" } });
    expect(writes[0].input.relations).toEqual({ part_of: ["charts-v2"], realizes: ["burndown-chart"] });
  });

  it("a relation to a pending id does not count as a link; the vault's first concept may stand alone", async () => {
    const pending = memHost([dom("other")]);
    expect(await runCreateTask({ title: "Ghost link", body: "", domain: "nowhere" }, pending.host)).toMatchObject({
      ok: false,
      conflict: { conflict: "unlinked" },
    });
    const empty = memHost([]);
    const first = await runCreateTask({ title: "First", body: "" }, { ...empty.host, isEmpty: () => true });
    expect(first).toMatchObject({ ok: true, resolution: "created" });
  });

  it("a forced create related_to similar tasks is linked through them (no unlinked refusal)", async () => {
    const { host } = memHost([task("wire-billing", "Wire billing")]);
    const out = await runCreateTask({ title: "Wire billing", body: "", force: true }, host);
    expect(out).toMatchObject({ ok: true, resolution: "forced", relatedTo: ["wire-billing"] });
    if (!out.ok || !("resolution" in out)) throw new Error("unreachable");
    expect(out.unlinked).toBeUndefined();
  });

  it("the similar refusal comes before the unlinked one", async () => {
    const { host } = memHost([task("login-loops", "Login redirect loops on Safari")]);
    const out = await runCreateTask({ title: "Safari login redirect loops", body: "" }, host);
    expect(out).toMatchObject({ ok: false, conflict: { conflict: "similar" } });
  });
});

describe("near-duplicates and the search window", () => {
  it("searches tasks in their own window, then all types for context", async () => {
    const { host } = memHost([task("wire-billing", "Wire billing")]);
    const calls: (string | undefined)[] = [];
    const spy: TaskGuardHost<TaskGuardRecord> = {
      ...host,
      search: async (q, limit, type) => {
        calls.push(type);
        return host.search(q, limit, type);
      },
    };
    await runCreateTask({ title: "Wire billing up", body: "", domain: "billing" }, spy);
    expect(calls).toEqual(["task", undefined]);
  });

  it("serialize: simultaneous near-duplicates are checked one at a time, so the second is refused", async () => {
    const billing: TaskGuardRecord = { ...task("billing", "Billing"), type: "domain", taskStatus: undefined };
    const { host } = memHost([billing]);
    let paused!: () => void;
    const gate = new Promise<void>((r) => (paused = r));
    let first = true;
    const slow: TaskGuardHost<TaskGuardRecord> = {
      ...host,
      // The first create waits between its similarity check and its commit.
      commitCreate: async (base, fields, opts) => {
        if (first) {
          first = false;
          await gate;
        }
        return host.commitCreate(base, fields, opts);
      },
    };
    const run = (h: TaskGuardHost<TaskGuardRecord>) =>
      Promise.all([
        runCreateTask({ title: "Invoice retry drops events", body: "", domain: "billing" }, h),
        runCreateTask({ title: "Invoice retry drops events on replay", body: "", domain: "billing" }, h),
      ]);

    // Without a queue both pass the check before either commits.
    const unqueued = run(slow);
    await new Promise((r) => setTimeout(r, 0));
    paused();
    expect((await unqueued).map((o) => o.ok)).toEqual([true, true]);

    const fresh = memHost([billing]);
    let release!: () => void;
    const gate2 = new Promise<void>((r) => (release = r));
    let held = true;
    const queued: TaskGuardHost<TaskGuardRecord> = {
      ...fresh.host,
      commitCreate: async (base, fields, opts) => {
        if (held) {
          held = false;
          await gate2;
        }
        return fresh.host.commitCreate(base, fields, opts);
      },
      serialize: createSerialQueue(),
    };
    const both = run(queued);
    await new Promise((r) => setTimeout(r, 0));
    release();
    const [a, b] = await both;
    expect(a).toMatchObject({ ok: true, resolution: "created" });
    expect(b).toMatchObject({ ok: false, conflict: { conflict: "similar", candidates: [{ id: "invoice-retry-drops-events" }] } });
  });

  it("createSerialQueue runs in order and a failure doesn't block the next", async () => {
    const q = createSerialQueue();
    const order: string[] = [];
    const a = q(async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push("a");
      throw new Error("boom");
    });
    const b = q(async () => {
      order.push("b");
      return 2;
    });
    await expect(a).rejects.toThrow("boom");
    expect(await b).toBe(2);
    expect(order).toEqual(["a", "b"]);
  });
});
