import { describe, expect, it } from "vitest";
import {
  DECISION_OUTCOME_RE,
  capDecisions,
  fitDecisionsSections,
  DecisionGraph,
  decisionScopeLinks,
  decisionsMark,
  decisionsSection,
  fanOutDecisionEvents,
  inheritedDecisions,
  latestDeliveries,
  liveTasksInScope,
  markNewDecisions,
  taskScopeSuggestions,
  unlinkedDecisionWarning,
  withDecisionsSection,
  type DecisionFlowConcept,
} from "../src/decisions.js";
import type { Edge } from "../src/types.js";

function vault(concepts: DecisionFlowConcept[]): (id: string) => DecisionFlowConcept | undefined {
  const byId = new Map(concepts.map((c) => [c.id, c]));
  return (id) => byId.get(id);
}
const c = (id: string, type: string, extra: Partial<DecisionFlowConcept> = {}): DecisionFlowConcept => ({
  id,
  title: id.toUpperCase(),
  type,
  status: "active",
  ...extra,
});
const e = (from: string, relation: string, to: string): Edge => ({ from, to, relation });

describe("inheritedDecisions: ancestry", () => {
  const concepts = [
    c("t", "task", { taskStatus: "taken", takenAt: "2026-12-01T00:00:00.000Z" }),
    c("feat", "feature"),
    c("story", "story"),
    c("epic", "epic"),
    c("dom", "domain"),
    c("d-task", "decision", { updatedAt: "2026-11-01T00:00:00.000Z" }),
    c("d-feat", "decision", { updatedAt: "2026-11-05T00:00:00.000Z" }),
    c("d-epic", "constraint", { updatedAt: "2026-11-03T00:00:00.000Z" }),
    c("d-dom", "decision", { createdAt: "2026-10-01T00:00:00.000Z" }),
    c("d-story", "decision", { updatedAt: "2026-11-04T00:00:00.000Z" }),
    c("other", "concept"),
    c("d-elsewhere", "decision"),
  ];
  const edges = [
    e("t", "part_of", "feat"),
    e("t", "realizes", "story"), // multi-parent
    e("feat", "part_of", "epic"),
    e("epic", "part_of", "dom"),
    e("t", "governed_by", "d-task"),
    e("d-feat", "governs", "feat"), // held on the decision side
    e("epic", "references", "d-epic"),
    e("d-dom", "related_to", "dom"),
    e("story", "governed_by", "d-story"),
    e("other", "governed_by", "d-elsewhere"),
  ];

  it("collects decisions and constraints from the task and every ancestor, newest first", () => {
    const flow = inheritedDecisions("t", edges, vault(concepts));
    expect(flow.total).toBe(5);
    expect(flow.decisions.map((d) => d.id)).toEqual(["d-feat", "d-story", "d-epic", "d-task", "d-dom"]);
    const byId = Object.fromEntries(flow.decisions.map((d) => [d.id, d]));
    expect(byId["d-task"]).toMatchObject({ from: "t", depth: 0, relation: "governed_by" });
    expect(byId["d-feat"]).toMatchObject({ from: "feat", depth: 1, relation: "governs" });
    expect(byId["d-story"]).toMatchObject({ from: "story", depth: 1 });
    expect(byId["d-epic"]).toMatchObject({ from: "epic", depth: 2, type: "constraint", relation: "references" });
    expect(byId["d-dom"]).toMatchObject({ from: "dom", depth: 3, at: "2026-10-01T00:00:00.000Z" });
  });

  it("is cycle-safe and keeps the nearest path", () => {
    const cyclic = [...edges, e("dom", "part_of", "t"), e("epic", "part_of", "feat"), e("feat", "governed_by", "d-epic")];
    const flow = inheritedDecisions("t", cyclic, vault(concepts));
    expect(flow.total).toBe(5);
    expect(flow.decisions.find((d) => d.id === "d-epic")).toMatchObject({ from: "feat", depth: 1 });
  });

  it("caps the walk at six hops", () => {
    const chain: Edge[] = [];
    const cs = [c("t", "task")];
    let prev = "t";
    for (let i = 1; i <= 8; i++) {
      cs.push(c(`n${i}`, "feature"), c(`d${i}`, "decision"));
      chain.push(e(prev, "part_of", `n${i}`), e(`n${i}`, "governed_by", `d${i}`));
      prev = `n${i}`;
    }
    const ids = inheritedDecisions("t", chain, vault(cs)).decisions.map((d) => d.id).sort();
    expect(ids).toEqual(["d1", "d2", "d3", "d4", "d5", "d6"]);
  });

  it("never walks up through a decision, and skips pending ids", () => {
    const cs = [c("t", "task"), c("d", "decision"), c("f", "feature"), c("d2", "decision")];
    const flow = inheritedDecisions("t", [e("t", "part_of", "d"), e("d", "part_of", "f"), e("f", "governs", "d2"), e("t", "governed_by", "ghost")], vault(cs));
    expect(flow.decisions.map((d) => d.id)).toEqual(["d"]);
  });

  it("caps the list and reports the total", () => {
    const cs = [c("t", "task")];
    const es: Edge[] = [];
    for (let i = 0; i < 40; i++) {
      cs.push(c(`d${String(i).padStart(2, "0")}`, "decision"));
      es.push(e("t", "governed_by", `d${String(i).padStart(2, "0")}`));
    }
    const flow = inheritedDecisions("t", es, vault(cs), 30);
    expect(flow.total).toBe(40);
    expect(flow.decisions).toHaveLength(30);
  });

  it("is empty for an unknown task", () => {
    expect(inheritedDecisions("nope", edges, vault(concepts))).toEqual({ decisions: [], total: 0 });
  });
});

describe("inheritedDecisions: supersede", () => {
  const cs = [
    c("t", "task"),
    c("f", "feature"),
    c("old", "decision", { updatedAt: "2026-01-01T00:00:00.000Z" }),
    c("mid", "decision", { updatedAt: "2026-02-01T00:00:00.000Z" }),
    c("new", "decision", { updatedAt: "2026-03-01T00:00:00.000Z" }),
  ];

  it("folds a superseded decision under its successor, following the chain", () => {
    const flow = inheritedDecisions(
      "t",
      [e("f", "governed_by", "old"), e("t", "part_of", "f"), e("mid", "supersedes", "old"), e("mid", "superseded_by", "new")],
      vault(cs),
    );
    // `new` is not linked to the scope itself: it stands in for `old`, on old's path.
    expect(flow.decisions).toHaveLength(1);
    expect(flow.decisions[0]).toMatchObject({ id: "new", from: "f", depth: 1, supersedes: ["old"] });
  });

  it("merges folds into a successor that is linked too", () => {
    const flow = inheritedDecisions(
      "t",
      [e("t", "governed_by", "old"), e("t", "governed_by", "mid"), e("t", "governed_by", "new"), e("mid", "supersedes", "old"), e("new", "supersedes", "mid")],
      vault(cs),
    );
    expect(flow.decisions).toHaveLength(1);
    expect(flow.decisions[0]).toMatchObject({ id: "new", depth: 0, supersedes: ["mid", "old"] });
  });

  it("keeps both sides of a supersede cycle", () => {
    const flow = inheritedDecisions(
      "t",
      [e("t", "governed_by", "old"), e("t", "governed_by", "mid"), e("mid", "supersedes", "old"), e("old", "supersedes", "mid")],
      vault(cs),
    );
    expect(flow.decisions.map((d) => d.id).sort()).toEqual(["mid", "old"]);
  });

  it("ignores supersedes from a concept that is not a decision", () => {
    const flow = inheritedDecisions("t", [e("t", "governed_by", "old"), e("f", "supersedes", "old")], vault(cs));
    expect(flow.decisions.map((d) => d.id)).toEqual(["old"]);
  });
});

describe("decisionsMark / markNewDecisions", () => {
  it("takes the later of takenAt and the last ack; none for done or never taken", () => {
    const taken = { taskStatus: "taken", takenAt: "2026-12-01T00:00:00.000Z" };
    expect(decisionsMark(taken, undefined)).toBe("2026-12-01T00:00:00.000Z");
    expect(decisionsMark(taken, "2026-12-02T00:00:00.000Z")).toBe("2026-12-02T00:00:00.000Z");
    expect(decisionsMark(taken, "2026-11-30T00:00:00.000Z")).toBe("2026-12-01T00:00:00.000Z");
    expect(decisionsMark({ taskStatus: "open" }, undefined)).toBeUndefined();
    expect(decisionsMark({ taskStatus: "open" }, "2026-12-02T00:00:00.000Z")).toBe("2026-12-02T00:00:00.000Z");
    expect(decisionsMark({ taskStatus: "done", takenAt: "2026-12-01T00:00:00.000Z" }, "x")).toBeUndefined();
    // A stale takenAt left on an open (released) task does not count.
    expect(decisionsMark({ taskStatus: "open", takenAt: "2026-12-01T00:00:00.000Z" }, undefined)).toBeUndefined();
  });

  const list = [
    { id: "a", title: "A", type: "decision", status: "active", from: "t", relation: "r", depth: 0, at: "2026-12-05T00:00:00.000Z" },
    { id: "b", title: "B", type: "decision", status: "active", from: "f", relation: "r", depth: 1, at: "2026-11-01T00:00:00.000Z" },
    { id: "c", title: "C", type: "decision", status: "active", from: "f", relation: "r", depth: 1, at: "2026-11-01T00:00:00.000Z", supersedes: ["z"] },
  ];

  it("flags decisions written after the mark", () => {
    const { decisions, since } = markNewDecisions(list, "2026-12-01T00:00:00.000Z");
    expect(since).toEqual(["a"]);
    expect(decisions[0]!.new).toBe(true);
    expect(decisions[1]!.new).toBeUndefined();
  });

  it("flags decisions delivered after the mark, including through a folded predecessor", () => {
    const delivered = latestDeliveries([
      { concept: "b", change: "linked", at: "2026-12-03T00:00:00.000Z" },
      { concept: "z", change: "edited", at: "2026-12-04T00:00:00.000Z" },
      { concept: "a", change: "unlinked", at: "2026-12-09T00:00:00.000Z" },
    ]);
    expect(delivered.has("a")).toBe(false);
    const { since } = markNewDecisions(list, "2026-12-01T00:00:00.000Z", delivered);
    expect(since).toEqual(["a", "b", "c"]);
    expect(markNewDecisions(list, "2026-12-06T00:00:00.000Z", delivered).since).toEqual([]);
  });

  it("flags nothing without a mark", () => {
    expect(markNewDecisions(list, undefined).since).toEqual([]);
  });
});

describe("capDecisions", () => {
  it("keeps every new decision inside the cap, filling with the rest in order", () => {
    const list = Array.from({ length: 35 }, (_, i) => ({ id: `d${i}`, ...(i === 33 ? { new: true as const } : {}) }));
    const capped = capDecisions(list, 30);
    expect(capped).toHaveLength(30);
    expect(capped.map((d) => d.id)).toContain("d33");
    expect(capped.map((d) => d.id).slice(0, 3)).toEqual(["d0", "d1", "d2"]);
    expect(capped.map((d) => d.id)).not.toContain("d29");
    expect(capDecisions(list.slice(0, 5), 30)).toHaveLength(5);
  });

  it("grows past the cap rather than drop a new one", () => {
    const list = Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, ...(i >= 5 ? { new: true as const } : {}) }));
    expect(capDecisions(list, 30)).toEqual(list.slice(5));
  });
});

describe("new decisions are never lost to the cap", () => {
  it("an old decision linked late to a task with 35 inherited decisions is listed, flagged and acked", () => {
    const cs = [c("t", "task", { taskStatus: "taken", takenAt: "2026-12-01T00:00:00.000Z" }), c("ep", "epic"), c("old", "decision", { updatedAt: "2025-01-01T00:00:00.000Z" })];
    const es: Edge[] = [e("t", "part_of", "ep"), e("ep", "governed_by", "old")];
    for (let i = 0; i < 35; i++) {
      const id = `d${String(i).padStart(2, "0")}`;
      cs.push(c(id, "decision", { updatedAt: `2026-11-${String(10 + (i % 18)).padStart(2, "0")}T00:00:00.000Z` }));
      es.push(e("t", "governed_by", id));
    }
    const flow = inheritedDecisions("t", es, vault(cs), Number.POSITIVE_INFINITY);
    expect(flow.total).toBe(36);
    // "old" sorts last (oldest); the cloud delivered its link after the claim.
    expect(flow.decisions.at(-1)!.id).toBe("old");
    const marked = markNewDecisions(flow.decisions, "2026-12-01T00:00:00.000Z", new Map([["old", "2026-12-02T00:00:00.000Z"]]));
    expect(marked.since).toEqual(["old"]);
    const shown = capDecisions(marked.decisions, 30);
    expect(shown).toHaveLength(30);
    expect(shown.find((d) => d.id === "old")?.new).toBe(true);
  });
});

describe("fitDecisionsSections", () => {
  const many = (n: number, fresh: number[] = []) => ({
    total: n,
    decisions: Array.from({ length: n }, (_, i) => ({
      id: `decision-number-${i}`,
      title: `A fairly long decision title number ${i} about retries`,
      type: "decision",
      status: "active",
      from: "epic-with-a-long-id",
      relation: "governed_by",
      depth: 2,
      ...(fresh.includes(i) ? { new: true as const } : {}),
    })),
  });

  it("says how many of the decisions it cut are new", () => {
    const all = Array.from({ length: 40 }, (_, i) => i);
    const fit = fitDecisionsSections([{ flow: many(40, all) }], () => "Epic", 800);
    const shown = fit.section.match(/\*\*NEW\*\*/g)!.length;
    expect(shown).toBeLessThan(40);
    expect(fit.section).toContain(`…and ${40 - shown} more (${40 - shown} of them new).`);
    expect(fit.section).toContain("40 new since");
  });

  it("keeps sections within half the budget, cutting old ones before new ones", () => {
    const fit = fitDecisionsSections([{ flow: many(30, [29]) }], () => "Epic", 400);
    expect(fit.truncated).toBe(true);
    expect(fit.tokens).toBeLessThanOrEqual(200);
    expect(fit.remaining).toBe(400 - fit.tokens);
    expect(fit.section).toContain("decision-number-29");
    expect(fit.section).toContain("more.");
  });

  it("leaves a small section whole and splits the half between several tasks", () => {
    // A title is looked up once, however much is cut (each lookup is a query in the cloud).
    let lookups = 0;
    fitDecisionsSections([{ flow: many(1000) }], () => (lookups++, "Epic"), 4000);
    expect(lookups).toBeLessThanOrEqual(1);
    const small = fitDecisionsSections([{ flow: many(2) }], () => "Epic", 4000);
    expect(small.truncated).toBe(false);
    expect(small.section).toContain("decision-number-1");
    const two = fitDecisionsSections([{ flow: many(30), heading: "A" }, { flow: many(30), heading: "B" }], () => "Epic", 1000);
    expect(two.tokens).toBeLessThanOrEqual(500);
    expect(two.section).toContain("## A");
    expect(two.section).toContain("## B");
    expect(fitDecisionsSections([], () => undefined, 100)).toEqual({ section: "", tokens: 0, remaining: 100, truncated: false });
  });
});

describe("decisionsSection", () => {
  it("lists each decision with where it came from, NEW flags and folds", () => {
    const section = decisionsSection(
      {
        total: 3,
        decisions: [
          { id: "a", title: "Use X", type: "decision", status: "active", from: "t", relation: "governed_by", depth: 0, at: "2026-12-05T00:00:00.000Z", new: true },
          { id: "b", title: "No Y", type: "constraint", status: "active", from: "epic", relation: "governs", depth: 2, supersedes: ["old"] },
        ],
      },
      (id) => (id === "epic" ? "The Epic" : undefined),
    );
    expect(section).toContain("## Decisions (inherited)");
    expect(section).toContain("- Use X (`a`, decision, 2026-12-05): on this task (governed_by) **NEW**");
    expect(section).toContain("- No Y (`b`, constraint): via The Epic (`epic`, governs)");
    expect(section).toContain("supersedes `old`");
    expect(section).toContain("…and 1 more.");
    expect(section).toContain("1 new since this task was taken or last acknowledged");
    expect(decisionsSection({ total: 0, decisions: [] }, () => undefined)).toBe("");
    expect(withDecisionsSection("body", "")).toBe("body");
    expect(withDecisionsSection("body", "S")).toBe("S\n\nbody");
    expect(withDecisionsSection("", "S")).toBe("S");
  });
});

describe("fan-out", () => {
  const types: Record<string, string> = { f: "feature", ep: "epic", d: "decision", d2: "constraint", t1: "task", t2: "task", t3: "task" };
  const typeOf = (id: string): string | undefined => types[id];

  it("decisionScopeLinks pairs decisions with non-task scopes from either side", () => {
    const edges = [e("f", "governed_by", "d"), e("d2", "governs", "f"), e("t1", "governed_by", "f"), e("f", "part_of", "ep"), e("f", "governs", "ghost")];
    expect(decisionScopeLinks("f", edges, typeOf)).toEqual(["f>d", "f>d2"]);
    expect(decisionScopeLinks("d", [e("f", "governed_by", "d"), e("t1", "governed_by", "d"), e("d", "supersedes", "d2")], typeOf)).toEqual(["f>d"]);
    expect(decisionScopeLinks("t1", edges, typeOf)).toEqual([]);
    expect(decisionScopeLinks("ghost", edges, typeOf)).toEqual([]);
  });

  const edges = [e("t1", "part_of", "f"), e("f", "part_of", "ep"), e("t2", "part_of", "ep"), e("t3", "part_of", "ep")];
  const status: Record<string, string | undefined> = { t1: "taken", t2: undefined, t3: "done", f: undefined, ep: undefined };
  const statusOf = (id: string): string | undefined | null => (types[id] === "task" ? status[id] : null);

  it("liveTasksInScope lists open and taken tasks in the closure", () => {
    expect(liveTasksInScope("ep", edges, statusOf)).toEqual(["t1", "t2"]);
    expect(liveTasksInScope("f", edges, statusOf)).toEqual(["t1"]);
  });

  const tasksIn = (scope: string): string[] => liveTasksInScope(scope, edges, statusOf);

  it("emits created, linked, unlinked and deleted with the scope as via", () => {
    const at = "2026-12-10T00:00:00.000Z";
    expect(fanOutDecisionEvents(null, { links: ["ep>d"], isDecision: true }, at, tasksIn)).toEqual([
      { at, task: "t1", kind: "decision", concept: "d", change: "created", via: "ep" },
      { at, task: "t2", kind: "decision", concept: "d", change: "created", via: "ep" },
    ]);
    // Linked from the scope side (a feature write).
    expect(fanOutDecisionEvents({ links: [], isDecision: false }, { links: ["f>d"], isDecision: false }, at, tasksIn)).toEqual([
      { at, task: "t1", kind: "decision", concept: "d", change: "linked", via: "f" },
    ]);
    expect(fanOutDecisionEvents({ links: ["f>d"], isDecision: false }, { links: [], isDecision: false }, at, tasksIn)).toEqual([
      { at, task: "t1", kind: "decision", concept: "d", change: "unlinked", via: "f" },
    ]);
    expect(fanOutDecisionEvents({ links: ["f>d"], isDecision: true }, null, at, tasksIn)).toEqual([
      { at, task: "t1", kind: "decision", concept: "d", change: "deleted", via: "f" },
    ]);
  });

  it("emits edited for kept scopes when the decision changed, once per task, skipping direct-link events", () => {
    const at = "2026-12-10T00:00:00.000Z";
    const out = fanOutDecisionEvents(
      { links: ["ep>d", "f>d"], isDecision: true },
      { links: ["ep>d", "f>d"], isDecision: true },
      at,
      tasksIn,
      { editedFields: ["body"], existing: [{ at, task: "t2", kind: "decision", concept: "d", change: "edited" }] },
    );
    expect(out).toEqual([{ at, task: "t1", kind: "decision", concept: "d", change: "edited", via: "ep", fields: ["body"] }]);
    expect(fanOutDecisionEvents({ links: ["f>d"], isDecision: true }, { links: ["f>d"], isDecision: true }, at, tasksIn)).toEqual([]);
  });
});

describe("nudges", () => {
  it("matches outcomes that record a decision", () => {
    expect(DECISION_OUTCOME_RE.test("We decided to ship cloud-only")).toBe(true);
    expect(DECISION_OUTCOME_RE.test("James chose option B")).toBe(true);
    expect(DECISION_OUTCOME_RE.test("Landed as abc123")).toBe(false);
    expect(DECISION_OUTCOME_RE.test("undecidedness")).toBe(false);
  });

  it("names suggested scopes", () => {
    expect(unlinkedDecisionWarning("d", "decision", [{ id: "ep", title: "E", type: "epic" }])).toContain("Likely scopes: ep (epic)");
    const g = new DecisionGraph([e("t", "part_of", "f"), e("f", "part_of", "ep")], vault([c("t", "task"), c("f", "feature"), c("ep", "epic")]));
    expect(taskScopeSuggestions(g, "t", vault([c("t", "task"), c("f", "feature"), c("ep", "epic")])).map((s) => s.id)).toEqual(["f", "ep"]);
  });
});
