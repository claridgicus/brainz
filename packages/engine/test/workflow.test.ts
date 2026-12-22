import { describe, expect, it } from "vitest";
import {
  DEFAULT_TASK_WORKFLOW,
  TaskFieldsError,
  TransitionError,
  WorkflowConfigError,
  allowedTransitions,
  checkTransition,
  defaultStateFor,
  diffFeedEvents,
  effectiveTaskState,
  feedSnapshot,
  isDefaultWorkflow,
  normalizeRefs,
  parseNote,
  parseWorkflow,
  resolveTaskWrite,
  staleClaimFields,
  storedStateAfterWrite,
  transitionLifecycle,
  validateTaskFields,
  workflowEnums,
  workflowErrors,
  workflowOrDefault,
} from "../src/index.js";

/** new-funneled's merchant ticket flow (the task's example). */
const TICKETS = {
  states: [
    { id: "new", bucket: "open" },
    { id: "triaged", label: "Triaged", bucket: "open" },
    { id: "in_progress", label: "In progress", bucket: "taken" },
    { id: "needs_merchant", label: "Needs merchant", bucket: "taken" },
    { id: "done", bucket: "done" },
    { id: "rejected", bucket: "done" },
  ],
  transitions: {
    new: ["triaged", "rejected"],
    triaged: ["in_progress", "rejected"],
    in_progress: ["needs_merchant", "done"],
    needs_merchant: ["in_progress", "done", "rejected"],
    done: [],
    rejected: ["triaged"],
  },
};

describe("workflow config", () => {
  it("parses a valid workflow canonically", () => {
    const wf = parseWorkflow({
      ...TICKETS,
      states: TICKETS.states.map((s) => (s.id === "new" ? { ...s, label: "  " } : s)),
      transitions: { ...TICKETS.transitions, new: ["rejected", "triaged", "triaged", "new"] },
    });
    expect(wf.states[0]).toEqual({ id: "new", bucket: "open" });
    expect(wf.states[1]).toEqual({ id: "triaged", label: "Triaged", bucket: "open" });
    // de-duplicated, self-move dropped, in state order
    expect(wf.transitions!.new).toEqual(["triaged", "rejected"]);
    expect(isDefaultWorkflow(wf)).toBe(false);
    expect(workflowEnums(wf)).toEqual({ taskStates: TICKETS.states.map((s) => s.id) });
  });

  it("reports every problem with a path", () => {
    const errors = workflowErrors({
      states: [
        { id: "Open", bucket: "open" },
        { id: "a", bucket: "nope" },
        { id: "a", bucket: "open" },
      ],
      transitions: { a: ["ghost"], ghost: ["a"] },
    });
    const paths = errors.map((e) => `${e.path}:${e.keyword}`);
    expect(paths).toEqual(
      expect.arrayContaining([
        "states/0/id:format",
        "states/1/bucket:enum",
        "states/2/id:uniqueItems",
        "states:required", // no taken / done state
        "transitions/a/0:enum",
        "transitions/ghost:enum",
      ]),
    );
    expect(() => parseWorkflow({ states: [] })).toThrow(WorkflowConfigError);
    expect(workflowErrors(null)[0]!.keyword).toBe("type");
  });

  it("refuses an empty transitions map, but reads a stored one as 'no moves'", () => {
    const empty = { ...TICKETS, transitions: {} };
    expect(workflowErrors(empty)).toEqual([expect.objectContaining({ path: "transitions", keyword: "minProperties" })]);
    expect(() => parseWorkflow(empty)).toThrow(WorkflowConfigError);
    // A config stored before the rule keeps its meaning instead of becoming the default.
    const stored = workflowOrDefault(empty);
    expect(stored.states).toHaveLength(6);
    expect(allowedTransitions(stored, "new")).toEqual([]);
    expect(Object.keys(stored.transitions!)).toEqual(TICKETS.states.map((s) => s.id));
  });

  it("handles a state named like an Object.prototype key", () => {
    const wf = parseWorkflow({
      states: [
        { id: "constructor", bucket: "open" },
        { id: "taken", bucket: "taken" },
        { id: "done", bucket: "done" },
      ],
      transitions: { taken: ["done"] },
    });
    expect(wf.transitions).toEqual({ taken: ["done"] });
    expect(allowedTransitions(wf, "constructor")).toEqual([]);
    expect(() => checkTransition(wf, "constructor", "taken")).toThrow(TransitionError);
    const open = parseWorkflow({
      states: wf.states,
      transitions: { constructor: ["taken"], taken: ["done"] },
    });
    expect(allowedTransitions(open, "constructor")).toEqual(["taken"]);
  });

  it("recognises the default workflow by structure, not serialisation", () => {
    expect(isDefaultWorkflow(DEFAULT_TASK_WORKFLOW)).toBe(true);
    // key order and an absent label don't matter
    expect(
      isDefaultWorkflow({
        states: [
          { bucket: "open", id: "open", label: undefined },
          { bucket: "taken", id: "taken" },
          { bucket: "done", id: "done" },
        ],
      } as never),
    ).toBe(true);
    // a transitions map that allows every move is still the default
    expect(
      isDefaultWorkflow({
        states: DEFAULT_TASK_WORKFLOW.states,
        transitions: { open: ["taken", "done"], taken: ["open", "done"], done: ["open", "taken"] },
      }),
    ).toBe(true);
    expect(isDefaultWorkflow({ states: DEFAULT_TASK_WORKFLOW.states, transitions: { open: ["taken"] } })).toBe(false);
    expect(
      isDefaultWorkflow({ states: DEFAULT_TASK_WORKFLOW.states.map((s) => ({ ...s, label: s.id.toUpperCase() })) }),
    ).toBe(false);
    expect(isDefaultWorkflow({ states: [...DEFAULT_TASK_WORKFLOW.states].reverse() })).toBe(false);
  });

  it("reads an absent or invalid stored workflow as the default", () => {
    expect(workflowOrDefault(undefined)).toBe(DEFAULT_TASK_WORKFLOW);
    expect(workflowOrDefault({ states: "x" })).toBe(DEFAULT_TASK_WORKFLOW);
    expect(isDefaultWorkflow(workflowOrDefault(null))).toBe(true);
    expect(workflowOrDefault(TICKETS).states).toHaveLength(6);
  });
});

describe("states and transitions", () => {
  const wf = parseWorkflow(TICKETS);

  it("reads a task's effective state from its bucket", () => {
    expect(effectiveTaskState({}, wf)).toBe("new");
    expect(effectiveTaskState({ taskStatus: "taken" }, wf)).toBe("in_progress");
    expect(effectiveTaskState({ taskStatus: "taken", state: "needs_merchant" }, wf)).toBe("needs_merchant");
    // a stored state that disagrees with the bucket, or is unknown, falls back
    expect(effectiveTaskState({ taskStatus: "done", state: "needs_merchant" }, wf)).toBe("done");
    expect(effectiveTaskState({ taskStatus: "open", state: "ghost" }, wf)).toBe("new");
    expect(effectiveTaskState({ taskStatus: "taken" }, DEFAULT_TASK_WORKFLOW)).toBe("taken");
    expect(defaultStateFor(wf, "done")).toBe("done");
  });

  it("allows only configured moves and names the allowed ones", () => {
    expect(allowedTransitions(wf, "triaged")).toEqual(["in_progress", "rejected"]);
    expect(checkTransition(wf, "triaged", "in_progress").bucket).toBe("taken");
    const refused = (() => {
      try {
        checkTransition(wf, "new", "done");
      } catch (err) {
        return err;
      }
      return null;
    })();
    expect(refused).toBeInstanceOf(TransitionError);
    expect((refused as TransitionError).allowed).toEqual(["triaged", "rejected"]);
    expect((refused as TransitionError).message).toContain("allowed: triaged, rejected");
    expect(() => checkTransition(wf, "new", "ghost")).toThrow(/unknown state "ghost"/);
    expect(() => checkTransition(wf, "new", "new")).toThrow(/already in "new"/);
    expect(() => checkTransition(wf, "done", "triaged")).toThrow(/allowed: none/);
  });

  it("allows any move without transitions (the default workflow)", () => {
    expect(allowedTransitions(DEFAULT_TASK_WORKFLOW, "open")).toEqual(["taken", "done"]);
    expect(checkTransition(DEFAULT_TASK_WORKFLOW, "done", "open").id).toBe("open");
  });

  it("names the claim fields a raw move to another bucket makes stale", () => {
    const all = ["takenBy", "takenAt", "doneAt"];
    expect(staleClaimFields("taken", "open")).toEqual(all);
    expect(staleClaimFields("done", "open")).toEqual(all);
    expect(staleClaimFields("done", null)).toEqual(all);
    expect(staleClaimFields("done", "taken")).toEqual(["doneAt"]);
    expect(staleClaimFields(null, "taken")).toEqual(["doneAt"]);
    expect(staleClaimFields("taken", "done")).toEqual([]);
    for (const b of ["open", "taken", "done"] as const) expect(staleClaimFields(b, b)).toEqual([]);
    expect(staleClaimFields(undefined, "open")).toEqual([]);
  });

  it("sets lifecycle fields only on a bucket change", () => {
    const now = "2026-12-17T00:00:00.000Z";
    const taken = checkTransition(wf, "triaged", "in_progress");
    expect(transitionLifecycle(taken, "open", "merchant-bot", now)).toEqual({
      taskStatus: "taken",
      takenBy: "merchant-bot",
      takenAt: now,
      doneAt: null,
    });
    const waiting = checkTransition(wf, "in_progress", "needs_merchant");
    expect(transitionLifecycle(waiting, "taken", "x", now)).toEqual({ taskStatus: "taken" });
    expect(transitionLifecycle(checkTransition(wf, "needs_merchant", "rejected"), "taken", "x", now)).toEqual({
      taskStatus: "done",
      doneAt: now,
    });
    expect(transitionLifecycle(checkTransition(wf, "rejected", "triaged"), "done", "x", now)).toEqual({
      taskStatus: "open",
      takenBy: null,
      takenAt: null,
      doneAt: null,
    });
    // done → taken: a new claim, no longer done
    expect(transitionLifecycle(checkTransition(DEFAULT_TASK_WORKFLOW, "done", "taken"), "done", "x", now)).toEqual({
      taskStatus: "taken",
      takenBy: "x",
      takenAt: now,
      doneAt: null,
    });
  });

  it("keeps a stored state only while its bucket matches", () => {
    expect(storedStateAfterWrite(wf, "needs_merchant", "taken")).toBe("needs_merchant");
    expect(storedStateAfterWrite(wf, "needs_merchant", "done")).toBeNull();
    expect(storedStateAfterWrite(wf, "needs_merchant", "done", "rejected")).toBe("rejected");
    expect(storedStateAfterWrite(wf, "triaged", null)).toBe("triaged");
    expect(storedStateAfterWrite(wf, "triaged", "open", null)).toBeNull();
  });
});

describe("typed task fields", () => {
  const wf = parseWorkflow(TICKETS);

  it("validates state and refs with field paths", () => {
    expect(validateTaskFields({ state: "triaged", refs: [{ kind: "pr", url: "https://x.test/1", id: "1" }] }, wf)).toEqual([]);
    const errors = validateTaskFields(
      {
        state: "ghost",
        refs: [{ kind: "ticket", url: "ftp://x" }, "x", { kind: "url", url: "https://ok.test", extra: 1 }],
      },
      wf,
    );
    expect(errors.map((e) => `${e.path}:${e.keyword}`)).toEqual([
      "state:enum",
      "refs/0/kind:enum",
      "refs/0/url:format",
      "refs/1:type",
      "refs/2/extra:additionalProperties",
    ]);
    expect(validateTaskFields({ refs: new Array(21).fill({ kind: "url", url: "https://a.test" }) }, wf)[0]!.keyword).toBe(
      "maxItems",
    );
  });

  it("resolves a write: state sets the bucket; a disagreeing taskStatus or a non-task is refused", () => {
    expect(resolveTaskWrite(wf, { type: "task", prevStatus: "open", prevState: null, input: { state: "needs_merchant" } })).toEqual({
      taskStatus: "taken",
      state: "needs_merchant",
    });
    // a bucket change without a state clears the stored one
    expect(resolveTaskWrite(wf, { type: "task", prevStatus: "taken", prevState: "needs_merchant", input: { taskStatus: "done" } })).toEqual({
      taskStatus: "done",
      state: null,
    });
    expect(() =>
      resolveTaskWrite(wf, { type: "task", prevStatus: null, prevState: null, input: { state: "done", taskStatus: "open" } }),
    ).toThrow(TaskFieldsError);
    expect(() =>
      resolveTaskWrite(wf, { type: "feature", prevStatus: null, prevState: null, input: { state: "new" } }),
    ).toThrow(/only a task/);
    // a write that creates the task may only name an open state
    expect(() =>
      resolveTaskWrite(wf, { type: "task", prevStatus: null, prevState: null, input: { state: "rejected" }, isNew: true }),
    ).toThrow(/new task starts in an open state/);
    expect(
      resolveTaskWrite(wf, { type: "task", prevStatus: null, prevState: null, input: { state: "triaged" }, isNew: true }),
    ).toEqual({ taskStatus: "open", state: "triaged" });
    expect(resolveTaskWrite(wf, { type: "feature", prevStatus: null, prevState: null, input: {} })).toEqual({
      taskStatus: null,
      state: null,
    });
  });

  it("parses state and refs from task frontmatter only", () => {
    const md = [
      "---",
      "id: t",
      "title: T",
      "type: task",
      "task_status: taken",
      "state: needs_merchant",
      "refs:",
      "  - {kind: pr, id: '42', url: 'https://github.test/pr/42'}",
      "  - {kind: bogus, url: 'https://x.test'}",
      "---",
      "body",
    ].join("\n");
    const { meta } = parseNote(md, { fallbackId: "t" });
    expect(meta.state).toBe("needs_merchant");
    expect(meta.refs).toEqual([{ kind: "pr", id: "42", url: "https://github.test/pr/42" }]);
    const feature = parseNote(md.replace("type: task", "type: feature"), { fallbackId: "t" }).meta;
    expect(feature.state).toBeUndefined();
    expect(feature.refs).toBeUndefined();
    expect(normalizeRefs("x")).toBeUndefined();
  });
});

describe("transition feed events", () => {
  const snap = (state: string, refs?: { kind: "url"; url: string }[]) =>
    feedSnapshot(
      { id: "t", type: "task", title: "T", status: "active", state, ...(refs ? { refs } : {}) },
      "b",
      [],
      () => undefined,
    );

  it("records a state change as a transition with actor and note", () => {
    const events = diffFeedEvents(snap("triaged"), snap("in_progress"), "2026-12-17T00:00:00.000Z", {
      by: "ops",
      note: "picked up",
    });
    expect(events).toEqual([
      { at: "2026-12-17T00:00:00.000Z", task: "t", kind: "transition", from: "triaged", to: "in_progress", by: "ops", note: "picked up" },
    ]);
  });

  it("stamps the host's authenticated actor next to the advisory by", () => {
    const [e] = diffFeedEvents(snap("triaged"), snap("in_progress"), "x", { by: "lane-x", actor: "key:k1" });
    expect(e).toMatchObject({ kind: "transition", by: "lane-x", actor: "key:k1" });
  });

  it("never on creation; a refs change is an edit", () => {
    expect(diffFeedEvents(null, snap("new"), "x")).toEqual([]);
    const events = diffFeedEvents(snap("new"), snap("new", [{ kind: "url", url: "https://a.test" }]), "x");
    expect(events).toEqual([{ at: "x", task: "t", kind: "edited", fields: ["refs"] }]);
  });
});
