import { describe, expect, it } from "vitest";
import {
  findOrphans,
  findOrphansFromEdges,
  namesId,
  pickAutoLink,
  planOrphanAttach,
  proposedRelation,
  rankLinkSuggestions,
  scoreLink,
  type LinkSuggestion,
  type OrphanScanConcept,
} from "../src/index.js";

const c = (
  id: string,
  type: string,
  extra: Partial<OrphanScanConcept & { title: string }> = {},
): OrphanScanConcept & { title: string } => ({
  id,
  type,
  title: extra.title ?? id.replace(/-/g, " "),
  relations: {},
  body: "",
  ...extra,
});

describe("findOrphans", () => {
  it("counts relations and wiki-links in both directions, ignoring pending targets and self-links", () => {
    const concepts = [
      c("a", "feature", { relations: { part_of: ["d"] } }),
      c("d", "domain"),
      c("w", "decision", { body: "see [[a]]" }),
      c("p", "spec", { relations: { related_to: ["nowhere"] }, body: "[[p]]" }),
      c("lone", "concept"),
    ];
    expect(findOrphans(concepts)).toEqual(["lone", "p"]);
  });

  it("exempts done tasks and the onboarding summary", () => {
    const concepts = [
      c("t-done", "task", { taskStatus: "done" }),
      c("t-open", "task", { taskStatus: "open" }),
      c("product-onboarding-summary", "concept"),
    ];
    expect(findOrphans(concepts)).toEqual(["t-open"]);
  });

  it("findOrphansFromEdges agrees", () => {
    const metas = [c("a", "feature"), c("b", "domain"), c("x", "task", { taskStatus: "done" }), c("y", "spec")];
    expect(findOrphansFromEdges(metas, [{ from: "a", to: "b" }, { from: "y", to: "gone" }, { from: "y", to: "y" }])).toEqual(["y"]);
  });
});

describe("suggestions", () => {
  it("proposedRelation maps the target type", () => {
    expect(proposedRelation("task", "domain")).toBe("part_of");
    expect(proposedRelation("task", "epic")).toBe("part_of");
    expect(proposedRelation("task", "feature")).toBe("realizes");
    expect(proposedRelation("task", "story")).toBe("realizes");
    expect(proposedRelation("task", "spec")).toBe("governed_by");
    expect(proposedRelation("decision", "feature")).toBe("related_to");
    expect(proposedRelation("feature", "domain")).toBe("part_of");
  });

  it("scoreLink: naming a multi-word id or wiki-linking scores 1; unrelated text scores 0", () => {
    const cand = { id: "burndown-chart", title: "Burndown chart", type: "feature", body: "" };
    expect(scoreLink({ title: "x", type: "task", body: "touches burndown-chart" }, cand)).toBe(1);
    expect(scoreLink({ title: "x", type: "task", body: "see [[burndown-chart]]" }, cand)).toBe(1);
    expect(scoreLink({ title: "Invoice rounding", type: "task", body: "" }, cand)).toBe(0);
  });

  it("a named id only counts as a whole slug: user-auth is not in user-authored / user-authorization", () => {
    expect(namesId("touches user-auth today", "user-auth")).toBe(true);
    expect(namesId("(user-auth)", "user-auth")).toBe(true);
    expect(namesId("user-auth", "user-auth")).toBe(true);
    expect(namesId("moderate user-authored comments", "user-auth")).toBe(false);
    expect(namesId("user-authorization flow", "user-auth")).toBe(false);
    expect(namesId("super-user-auth", "user-auth")).toBe(false);
    expect(namesId("user-authored then user-auth", "user-auth")).toBe(true);
    const cand = { id: "user-auth", title: "User auth", type: "feature", body: "Sign-in." };
    const comments = { title: "Moderate user-authored comments", type: "task", body: "" };
    expect(scoreLink(comments, cand)).toBeLessThan(1);
    // The reported case: no auto-link, nor in the batch planner dreaming and the backfill use.
    expect(pickAutoLink(rankLinkSuggestions(comments, [cand]))).toBeNull();
    const plan = planOrphanAttach([
      { id: "user-auth", type: "feature", title: "User auth", relations: { part_of: ["auth"] }, body: "" },
      { id: "auth", type: "domain", title: "Auth", relations: {}, body: "" },
      { id: "moderate-comments", type: "feature", title: "Moderate user-authored comments", relations: {}, body: "" },
    ]);
    expect(plan.links).toEqual([]);
  });

  it("rank: tasks only link to domain/epic/feature/story/spec; others to anything but tasks", () => {
    const pool = [
      { id: "graph", title: "Graph view", type: "domain", body: "" },
      { id: "graph-zoom", title: "Graph view zoom", type: "task", body: "" },
      { id: "graph-glossary", title: "Graph view", type: "glossary", body: "" },
    ];
    const forTask = rankLinkSuggestions({ title: "Graph view flickers", type: "task", body: "" }, pool);
    expect(forTask.map((s) => s.id)).toEqual(["graph"]);
    const forDecision = rankLinkSuggestions({ title: "Graph view flickers", type: "decision", body: "" }, pool);
    expect(forDecision.map((s) => s.id).sort()).toEqual(["graph", "graph-glossary"]);
  });

  it("pickAutoLink needs a high score and a clear lead", () => {
    const s = (id: string, score: number): LinkSuggestion => ({ id, title: id, type: "domain", score, relation: "part_of" });
    expect(pickAutoLink([s("a", 0.9), s("b", 0.5)])?.id).toBe("a");
    expect(pickAutoLink([s("a", 0.9)])?.id).toBe("a");
    expect(pickAutoLink([s("a", 0.9), s("b", 0.8)])).toBeNull();
    expect(pickAutoLink([s("a", 0.6)])).toBeNull();
    expect(pickAutoLink([])).toBeNull();
  });
});

describe("planOrphanAttach", () => {
  it("links clear matches, lists ambiguous and unmatched orphans, never pairs two orphans", () => {
    const concepts = [
      c("billing", "domain", { title: "Billing", relations: { related_to: ["auth"] } }),
      c("auth", "domain", { title: "Authentication" }),
      c("billing-invoices", "feature", { title: "Billing invoices", body: "Invoices are part of billing." }),
      c("login-page", "feature", { title: "Login page" }),
      c("signup-page", "feature", { title: "Login page signup" }),
      c("zebra", "glossary", { title: "Zebra stripes" }),
      c("t-done", "task", { taskStatus: "done", title: "Billing invoices" }),
    ];
    const plan = planOrphanAttach(concepts, { cosine: (a, b) => (a === "login-page" && b === "auth" ? 0.5 : null) });
    expect(plan.orphans).toEqual(["billing-invoices", "login-page", "signup-page", "zebra"]);
    expect(plan.links).toEqual([{ from: "billing-invoices", to: "billing", relation: "part_of", score: expect.any(Number) }]);
    expect(plan.ambiguous.map((a) => a.id)).toEqual(["login-page"]);
    expect(plan.ambiguous[0].suggestions[0]).toMatchObject({ id: "auth", score: 0.5 });
    expect(plan.unmatched).toEqual(["signup-page", "zebra"]);
  });
});
