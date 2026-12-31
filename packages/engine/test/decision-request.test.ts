/** Decision requests (SPEC.md "Decision requests"): planning asks and answers, the reserved field, listing. */
import { describe, expect, it } from "vitest";
import {
  DECISION_REQUEST_FIELD,
  requestFields,
  DecisionGraph,
  DecisionRequestError,
  PENDING_DECISION_TYPE,
  TypeSchemaError,
  checkAskTargets,
  conceptWriteRefusal,
  decisionAnsweredEvents,
  decisionFlowType,
  decisionScopeLinks,
  extractWikiLinks,
  guardRequestFields,
  isSameAsk,
  normalizeDecisionFilter,
  parseDecisionRequest,
  planDecisionAnswer,
  planDecisionAsk,
  withoutRequest,
  type AskDecisionInput,
} from "../src/index.js";

const NOW = "2026-12-31T00:00:00.000Z";
const LATER = "2026-12-31T01:00:00.000Z";
const ask = (over: Partial<AskDecisionInput> = {}) =>
  planDecisionAsk(
    {
      question: "Split the bill?",
      options: [
        { id: "yes", label: "Split it", detail: "One each." },
        { id: "no", label: "Keep one" },
      ],
      recommended: "yes",
      blocks: ["t1"],
      governs: ["feat"],
      ...over,
    },
    "lane-a",
    NOW,
    "n0nce",
  );
const answer = (plan = ask(), input: { option?: string; text?: string; note?: string } = { option: "yes" }) =>
  planDecisionAnswer({ id: "d", title: plan.title, body: plan.body, request: plan.request }, { id: "d", ...input }, "Jo", LATER);
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof DecisionRequestError ? err.code : String(err);
  }
  return undefined;
};

describe("planDecisionAsk", () => {
  it("lays out a readable note linked to what it blocks and governs", () => {
    const plan = ask({ context: [{ label: "The [report]", url: "https://x.test/r" }], details: "See [[ledger]]." });
    expect(plan.id).toBe("decision-split-the-bill-n0nce");
    expect(plan.relations).toEqual({ governs: ["t1", "feat"] });
    expect(plan.request).toMatchObject({ askedBy: "lane-a", askedAt: NOW, blocks: ["t1"], urgency: "normal", allowFreeText: true });
    expect(plan.body).toContain("See [[ledger]].");
    expect(plan.body).toContain("- **Split it** (`yes`, recommended): One each.");
    expect(plan.body).toContain("- [The report](<https://x.test/r>)");
    expect(plan.body.endsWith("## Answer\n\n_Pending._\n")).toBe(true);
    expect(parseDecisionRequest(JSON.parse(JSON.stringify(requestFields(plan.request))))).toEqual(plan.request);
  });

  it("bounds a long title and id, and handles a question with no latin letters", () => {
    const long = ask({ question: "word ".repeat(200) });
    expect(long.title.length).toBeLessThanOrEqual(120);
    expect(long.id.length).toBeLessThanOrEqual(100);
    expect(long.id.endsWith("-n0nce")).toBe(true);
    expect(ask({ question: "どうする？" }).id).toBe("decision-request-n0nce");
    expect(ask({ title: "Decision: x" }).id).toBe("decision-x-n0nce");
  });

  it("refuses what can't be answered", () => {
    expect(codeOf(() => ask({ question: "  " }))).toBe("invalid");
    expect(codeOf(() => ask({ recommended: "maybe" }))).toBe("invalid");
    expect(codeOf(() => ask({ options: [{ id: "a", label: "A" }, { id: "a", label: "B" }], recommended: undefined }))).toBe("invalid");
    expect(codeOf(() => ask({ options: [], recommended: undefined, allowFreeText: false }))).toBe("invalid");
  });

  it("checks its targets exist and that `blocks` are tasks", () => {
    const types: Record<string, string> = { t1: "task", feat: "feature" };
    expect(codeOf(() => checkAskTargets(ask(), (id) => types[id]))).toBeUndefined();
    expect(codeOf(() => checkAskTargets(ask({ governs: ["ghost"] }), (id) => types[id]))).toBe("invalid");
    expect(codeOf(() => checkAskTargets(ask({ blocks: ["feat"] }), (id) => types[id]))).toBe("invalid");
  });

  it("recognises a repeated ask by key, else by the question's text, per asker", () => {
    expect(isSameAsk(ask().request, ask({ question: " split  THE bill? " }).request)).toBe(true);
    expect(isSameAsk(ask({ key: "k" }).request, ask({ key: "k", question: "Reworded?" }).request)).toBe(true);
    expect(isSameAsk(ask({ key: "k" }).request, ask({ key: "k2" }).request)).toBe(false);
    expect(isSameAsk(ask({ key: "split the bill?" }).request, ask().request)).toBe(false);
    expect(isSameAsk(ask().request, { ...ask().request, askedBy: "lane-b" })).toBe(false);
  });
});

describe("planDecisionAnswer", () => {
  it("writes the choice into the title, the body and the request", () => {
    const next = answer(ask(), { option: "yes", note: "Do it now." })!;
    expect(next.title).toBe("Split the bill? → Split it");
    expect(next.request.answer).toEqual({ option: "yes", note: "Do it now.", by: "Jo", at: LATER });
    expect(next.body).not.toContain("_Pending._");
    expect(next.body.endsWith("## Answer\n\n**Split it** (`yes`)\n\nDo it now.\n\nAnswered by Jo, 2026-12-31.\n")).toBe(true);
  });

  it("keeps a body edited while the request was pending", () => {
    const plan = ask();
    const next = planDecisionAnswer({ id: "d", title: "T", body: "Rewritten.\n", request: plan.request }, { id: "d", text: "Later" }, "Jo", LATER)!;
    expect(next.body.startsWith("Rewritten.\n\n## Answer\n\nLater")).toBe(true);
  });

  it("refuses both or neither, an unknown option, and free text where none is allowed", () => {
    expect(codeOf(() => answer(ask(), {}))).toBe("invalid");
    expect(codeOf(() => answer(ask(), { option: "yes", text: "x" }))).toBe("invalid");
    expect(codeOf(() => answer(ask(), { option: "maybe" }))).toBe("invalid");
    expect(codeOf(() => answer(ask({ allowFreeText: false }), { text: "x" }))).toBe("invalid");
  });

  it("takes the same answer again as a no-op and refuses a different one with the standing answer", () => {
    const next = answer()!;
    const again = (option: string) =>
      planDecisionAnswer({ id: "d", title: next.title, body: next.body, request: next.request }, { id: "d", option }, "Al", LATER);
    expect(again("yes")).toBeNull();
    let err: unknown;
    try {
      again("no");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DecisionRequestError);
    expect((err as DecisionRequestError).refusal).toMatchObject({ code: "already_answered", decision: { answer: { option: "yes" } } });
  });
});

it("takes http(s) context links only, whoever calls it", () => {
  for (const url of ["file:///tmp/report", "javascript:alert(1)", "https://a.example/>x"]) {
    expect(() => ask({ context: [{ label: "Report", url }] })).toThrow(DecisionRequestError);
  }
});

it("answers in place, keeping what was added after the pending section, or at the end without one", () => {
  const plan = ask();
  const at = (body: string) =>
    planDecisionAnswer({ id: "d", title: plan.title, body, request: plan.request }, { id: "d", option: "yes" }, "Jo", LATER)!.body;
  const added = at(`${plan.body}\nAddendum.\n`);
  expect(added).not.toContain("_Pending._");
  expect(added.match(/## Answer/g)).toHaveLength(1);
  expect(added.endsWith("\n\nAddendum.\n")).toBe(true);
  expect(at(`${plan.body}\n    code\n`).endsWith(".\n\n    code\n")).toBe(true);
  const crlf = at(plan.body.replace(/\n/g, "\r\n"));
  expect(crlf).not.toContain("_Pending._");
  expect(crlf).not.toMatch(/[^\r]\n/);
  expect(at("Rewritten.\n")).toMatch(/^Rewritten\.\n\n## Answer\n/);
});

it("takes ISO times only in `since`, and turns them into the stored form", () => {
  for (const since of ["1", "soon", "Dec 1 2026", "2026-02-31", "2026-02-31T00:00:00Z"]) {
    expect(codeOf(() => normalizeDecisionFilter({ since }))).toBe("invalid");
  }
  expect(normalizeDecisionFilter({ since: "2026-12-01" })).toEqual({ since: "2026-12-01T00:00:00.000Z", limit: 50 });
  expect(normalizeDecisionFilter({ since: "2026-12-01T02:00:00+02:00", limit: 999 })).toEqual({ since: "2026-12-01T00:00:00.000Z", limit: 200 });
});

describe("a code fence in an answer", () => {
  const below = (text: string, body = `${ask().body}\nSee [[feat]].\n`) =>
    planDecisionAnswer({ id: "d", title: "T", body, request: ask().request }, { id: "d", text }, "Jo", LATER)!;

  it("is made literal when it is never closed, so the links below stay links", () => {
    const open = ["```\nmake", "~~~sh\nmake", "ok\r\n  ```\r\nmake", "````\nmake\n```", "```\na\n```\n~~~\nb", "```\na\n``` b", "\t```\nmake"];
    for (const text of open) {
      const next = below(text);
      expect(extractWikiLinks(next.body)).toEqual(["feat"]);
      expect(next.request.answer!.text).toBe(text.trim());
    }
    expect(below("```\na\n```\n~~~\nb").body).toContain("```\na\n```\n\\~\\~\\~\nb");
    expect(answer(ask(), { option: "yes", note: "```\nmake" })!.body).toContain("\\`\\`\\`\nmake");
  });

  it("is kept when it is closed", () => {
    for (const text of ["```sh\nmake [[x]]\n```", "~~~\n```\n~~~\nok", "````\n~~~\n````", "use ``` here"]) {
      const next = below(text);
      expect(next.body).toContain(`## Answer\n\n${text}\n\nAnswered by`);
      expect(extractWikiLinks(next.body)).toEqual(["feat"]);
    }
  });

  it("never closes a block the section stands in", () => {
    // The tilde fence in the answer would stay open once its backticks closed the note's own block.
    const body = `\`\`\`\n${ask().body}\`\`\`\nSee [[feat]].\n`;
    expect(extractWikiLinks(below("~~~\n```\n~~~", body).body)).toEqual(["feat"]);
  });
});

describe("the reserved field", () => {
  const stored = { ...requestFields(ask().request), owner: "x" };

  const edit = (input: unknown, held: unknown = stored) => guardRequestFields(input, held, "decision", "decision");

  it("survives edits that omit, clear or echo it", () => {
    expect(edit(undefined)).toBeUndefined();
    expect(edit(null)).toEqual(requestFields(ask().request));
    expect(edit({ owner: "y" })).toEqual({ ...stored, owner: "y" });
    expect(edit(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(edit({ owner: "y" }, {})).toEqual({ owner: "y" });
  });

  it("can't be forged, overwritten or retyped away", () => {
    const forged = requestFields(answer()!.request);
    expect(() => edit(forged)).toThrow(TypeSchemaError);
    expect(() => edit(forged, {})).toThrow(TypeSchemaError);
    expect(() => edit({ [DECISION_REQUEST_FIELD]: "junk" })).toThrow(TypeSchemaError);
    expect(() => guardRequestFields(forged, {}, undefined, "decision")).toThrow(TypeSchemaError);
    expect(() => guardRequestFields(undefined, forged, "feature", "decision")).toThrow(TypeSchemaError);
    expect(() => guardRequestFields(undefined, stored, "decision", "constraint")).toThrow("a decision request stays a decision");
  });

  it("leaves a field of the same name on other concepts alone", () => {
    const own = { [DECISION_REQUEST_FIELD]: "R-17" };
    expect(guardRequestFields(own, {}, undefined, "feature")).toEqual(own);
    expect(guardRequestFields({ [DECISION_REQUEST_FIELD]: "R-18" }, own, "decision", "decision")).toEqual({ [DECISION_REQUEST_FIELD]: "R-18" });
    const ticket = { question: "q", askedBy: "x", askedAt: NOW, ticket: "R-17" };
    expect(decisionFlowType("decision", { [DECISION_REQUEST_FIELD]: ticket })).toBe("decision");
    const properties = { [DECISION_REQUEST_FIELD]: { type: "string" as const } };
    const schema = { version: 1, fields: { type: "object" as const, properties, required: [DECISION_REQUEST_FIELD] } };
    expect(conceptWriteRefusal("feature", schema, withoutRequest("feature", own), "")).toBeNull();
    expect(conceptWriteRefusal("decision", schema, withoutRequest("decision", own), "")).toBeNull();
  });

  it("is told by its marker, never by its shape", () => {
    const alike = { [DECISION_REQUEST_FIELD]: { ...ask().request, ticket: "R-17" } };
    expect(parseDecisionRequest(alike)).toBeNull();
    expect(guardRequestFields(alike, {}, undefined, "decision")).toBe(alike);
    expect(guardRequestFields(undefined, alike, "decision", "decision")).toBeUndefined();
    expect(withoutRequest("decision", alike)).toBe(alike);
    // The marker is refused on any type, even on a value that isn't a whole request.
    const { question: _question, ...partial } = requestFields(ask().request)[DECISION_REQUEST_FIELD];
    for (const type of ["decision", "feature"]) {
      expect(() => guardRequestFields({ [DECISION_REQUEST_FIELD]: partial }, {}, undefined, type)).toThrow(TypeSchemaError);
      expect(() => guardRequestFields({ [DECISION_REQUEST_FIELD]: partial }, alike, type, type)).toThrow(TypeSchemaError);
    }
  });

  it("is not checked against the decision type's schema", () => {
    const schema = { version: 1, fields: { type: "object" as const, properties: { owner: { type: "string" as const } }, additionalProperties: false } };
    expect(conceptWriteRefusal("decision", schema, withoutRequest("decision", stored), "")).toBeNull();
    expect(conceptWriteRefusal("decision", schema, withoutRequest("decision", { ...stored, other: 1 }), "")!.fieldErrors).toHaveLength(1);
    expect(withoutRequest("decision", stored)).toEqual({ owner: "x" });
    expect(withoutRequest("feature", stored)).toBe(stored);
  });
});

describe("decision flow", () => {
  const pending = requestFields(ask().request);
  const answered = requestFields(answer()!.request);

  it("sees a pending request as neither a decision nor a scope", () => {
    expect(decisionFlowType("decision", JSON.stringify(pending))).toBe(PENDING_DECISION_TYPE);
    expect(decisionFlowType("decision", answered)).toBe("decision");
    expect(decisionFlowType("decision", null)).toBe("decision");
    const types: Record<string, string> = { req: PENDING_DECISION_TYPE, feat: "feature", old: "decision" };
    const edges = [
      { from: "req", to: "feat", relation: "governs" },
      { from: "req", to: "old", relation: "supersedes" },
    ];
    for (const id of Object.keys(types)) expect(decisionScopeLinks(id, edges, (x) => types[x])).toEqual([]);
  });

  it("does not let a pending request supersede a standing decision", () => {
    const metas = (type: string) =>
      new Map(
        [
          { id: "t1", title: "T", type: "task", status: "active" },
          { id: "old", title: "Old", type: "decision", status: "active" },
          { id: "req", title: "Req", type, status: "draft" },
        ].map((m) => [m.id, m]),
      );
    const edges = [
      { from: "old", to: "t1", relation: "governs" },
      { from: "req", to: "old", relation: "supersedes" },
      { from: "req", to: "t1", relation: "governs" },
    ];
    const ids = (type: string) => new DecisionGraph(edges, (id) => metas(type).get(id)).inherited("t1").decisions.map((d) => d.id);
    expect(ids(PENDING_DECISION_TYPE)).toEqual(["old"]);
    expect(ids("decision")).toEqual(["req"]);
  });

  it("emits decision_answered once per blocked task, or on the request itself", () => {
    const before = ask({ blocks: ["t1", "t2"] }).request;
    const after = { ...before, answer: { text: "Wait", by: "Jo", at: LATER } };
    expect(decisionAnsweredEvents("d", before, after, LATER, "user:1")).toEqual(
      ["t1", "t2"].map((task) => ({
        at: LATER, task, kind: "decision_answered", concept: "d", by: "Jo", askedBy: "lane-a", text: "Wait", actor: "user:1",
      })),
    );
    expect(decisionAnsweredEvents("d", { ...before, blocks: [] }, { ...after, blocks: [] }, LATER).map((e) => e.task)).toEqual(["d"]);
    expect(decisionAnsweredEvents("d", after, after, LATER)).toEqual([]);
    expect(decisionAnsweredEvents("d", null, after, LATER)).toEqual([]);
    expect(decisionAnsweredEvents("d", before, null, LATER)).toEqual([]);
  });
});
