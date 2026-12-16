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

  it("exempts only the onboarding summary: done tasks count like any concept", () => {
    const concepts = [
      c("t-done", "task", { taskStatus: "done" }),
      c("t-open", "task", { taskStatus: "open" }),
      c("product-onboarding-summary", "concept"),
    ];
    expect(findOrphans(concepts)).toEqual(["t-done", "t-open"]);
  });

  it("findOrphansFromEdges agrees", () => {
    const metas = [c("a", "feature"), c("b", "domain"), c("x", "task", { taskStatus: "done" }), c("y", "spec")];
    expect(findOrphansFromEdges(metas, [{ from: "a", to: "b" }, { from: "y", to: "gone" }, { from: "y", to: "y" }])).toEqual(["x", "y"]);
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
    ];
    const plan = planOrphanAttach(concepts, { cosine: (a, b) => (a === "login-page" && b === "auth" ? 0.5 : null) });
    expect(plan.orphans).toEqual(["billing-invoices", "login-page", "signup-page", "zebra"]);
    expect(plan.links).toEqual([{ from: "billing-invoices", to: "billing", relation: "part_of", score: expect.any(Number) }]);
    expect(plan.ambiguous.map((a) => a.id)).toEqual(["login-page"]);
    expect(plan.ambiguous[0].suggestions[0]).toMatchObject({ id: "auth", score: 0.5 });
    expect(plan.unmatched).toEqual(["signup-page", "zebra"]);
  });
});

// ------------------------------------------------------------- the invariant

import { checkOrphanWrite, linkTargetsOf, memoryOrphanView, type OrphanGuardWrite } from "../src/index.js";

/** A tiny in-memory store that applies writes only when the invariant allows them. */
class Store {
  out = new Map<string, string[]>(); // id → outgoing targets
  edges(): { from: string; to: string }[] {
    return [...this.out].flatMap(([from, targets]) => targets.filter((t) => t !== from).map((to) => ({ from, to })));
  }
  view() {
    return memoryOrphanView(this.out.keys(), this.edges());
  }
  orphanCount(): number {
    return findOrphansFromEdges([...this.out.keys()].map((id) => ({ id, type: "concept" })), this.edges()).length;
  }
  apply(w: OrphanGuardWrite): boolean {
    const r = checkOrphanWrite(this.view(), w);
    if (!r.ok) return false;
    if (w.kind === "upsert") this.out.set(w.id, [...w.targets]);
    else {
      this.out.delete(w.id);
      for (const n of r.reparent ?? []) this.out.set(n, [...(this.out.get(n) ?? []), w.reparentTo!]);
    }
    return true;
  }
}

describe("checkOrphanWrite", () => {
  const view = (ids: string[], edges: [string, string][]) =>
    memoryOrphanView(ids, edges.map(([from, to]) => ({ from, to })));

  it("a new concept must link to an existing one (or be linked from one); the vault's first is exempt", () => {
    expect(checkOrphanWrite(view([], []), { kind: "upsert", id: "a", targets: [] })).toEqual({ ok: true });
    const v = view(["a"], []);
    expect(checkOrphanWrite(v, { kind: "upsert", id: "b", targets: [] })).toEqual({ ok: false, conflict: "unlinked", id: "b" });
    expect(checkOrphanWrite(v, { kind: "upsert", id: "b", targets: ["pending"] })).toMatchObject({ conflict: "unlinked" });
    expect(checkOrphanWrite(v, { kind: "upsert", id: "b", targets: ["a"] })).toEqual({ ok: true });
    // Already linked to by an existing concept (a pending link that now resolves).
    expect(checkOrphanWrite(view(["a"], [["a", "b"]]), { kind: "upsert", id: "b", targets: [] })).toEqual({ ok: true });
  });

  it("an edit may not remove the last edge of the concept or of a former target", () => {
    const v = view(["a", "b", "c"], [["a", "b"], ["c", "a"]]);
    // a keeps c→a, but b loses its only edge.
    expect(checkOrphanWrite(v, { kind: "upsert", id: "a", targets: [] })).toMatchObject({ conflict: "orphans", orphaned: ["b"] });
    const lone = view(["a", "b"], [["a", "b"]]);
    expect(checkOrphanWrite(lone, { kind: "upsert", id: "a", targets: [] })).toMatchObject({ conflict: "orphans", orphaned: ["a", "b"] });
    // Switching the target keeps a linked but orphans the old target.
    expect(checkOrphanWrite(view(["a", "b", "c"], [["a", "b"], ["c", "a"]]), { kind: "upsert", id: "a", targets: ["c"] })).toMatchObject({
      orphaned: ["b"],
    });
    // A target that also links back keeps its edge.
    expect(checkOrphanWrite(view(["a", "b", "c"], [["a", "b"], ["b", "a"], ["c", "a"]]), { kind: "upsert", id: "a", targets: ["c"] })).toEqual({ ok: true });
  });

  it("an existing orphan can be edited (to fix it) but is flagged while still orphaned", () => {
    const v = view(["a", "b", "z"], [["a", "b"]]);
    expect(checkOrphanWrite(v, { kind: "upsert", id: "z", targets: [] })).toEqual({ ok: true, stillOrphan: true });
    expect(checkOrphanWrite(v, { kind: "upsert", id: "z", targets: ["a"] })).toEqual({ ok: true });
  });

  it("a delete may not orphan its neighbours unless reparentTo names a concept that stays linked", () => {
    const v = view(["hub", "x", "y", "other", "o2"], [["x", "hub"], ["y", "hub"], ["y", "other"], ["other", "o2"]]);
    expect(checkOrphanWrite(v, { kind: "delete", id: "hub" })).toMatchObject({ conflict: "orphans", orphaned: ["x"] });
    expect(checkOrphanWrite(v, { kind: "delete", id: "hub", reparentTo: "other" })).toEqual({ ok: true, reparent: ["x"] });
    expect(checkOrphanWrite(v, { kind: "delete", id: "hub", reparentTo: "x" })).toMatchObject({ conflict: "invalid" });
    expect(checkOrphanWrite(v, { kind: "delete", id: "hub", reparentTo: "nope" })).toMatchObject({ conflict: "invalid" });
    expect(checkOrphanWrite(v, { kind: "delete", id: "missing" })).toEqual({ ok: true });
  });

  it("a delete that leaves at most one concept is allowed (the empty-vault exemption in reverse)", () => {
    const two = memoryOrphanView(["a", "b"], [{ from: "b", to: "a" }]);
    expect(checkOrphanWrite(two, { kind: "delete", id: "a" })).toEqual({ ok: true });
    expect(checkOrphanWrite(two, { kind: "delete", id: "b" })).toEqual({ ok: true });
    const three = memoryOrphanView(["a", "b", "c"], [{ from: "b", to: "a" }, { from: "c", to: "a" }]);
    expect(checkOrphanWrite(three, { kind: "delete", id: "a" })).toMatchObject({ conflict: "orphans" });
  });

  it("linkTargetsOf reads a single-string relation value like parseNote does", () => {
    expect(linkTargetsOf({ part_of: "auth" as unknown as string[], related_to: ["x", ""] }, "").sort()).toEqual(["auth", "x"]);
  });

  it("the onboarding summary is never judged itself, but may not drop the last edge of a concept it links to", () => {
    const v = memoryOrphanView(["product-onboarding-summary", "lonely", "a", "b"], [
      { from: "product-onboarding-summary", to: "lonely" },
      { from: "a", to: "b" },
    ]);
    // Rewriting the summary without its [[lonely]] link would orphan "lonely".
    expect(checkOrphanWrite(v, { kind: "upsert", id: "product-onboarding-summary", targets: [] })).toMatchObject({
      conflict: "orphans",
      orphaned: ["lonely"],
    });
    // Keeping the link is fine, and the summary itself linking to nothing is fine.
    expect(checkOrphanWrite(v, { kind: "upsert", id: "product-onboarding-summary", targets: ["lonely"] })).toEqual({ ok: true });
    const bare = memoryOrphanView(["product-onboarding-summary", "a", "b"], [{ from: "a", to: "b" }]);
    expect(checkOrphanWrite(bare, { kind: "upsert", id: "product-onboarding-summary", targets: [] })).toEqual({ ok: true });
  });

    it("done tasks count as linked nodes (an edge to one keeps its neighbour linked)", () => {
    const ids = ["t-done", "feature"];
    expect(findOrphansFromEdges([{ id: "t-done", type: "task", taskStatus: "done" }, { id: "feature", type: "feature" }], [{ from: "t-done", to: "feature" }])).toEqual([]);
    expect(findOrphansFromEdges([{ id: "t-done", type: "task", taskStatus: "done" }], [])).toEqual(["t-done"]);
    // A third, separately linked pair, so the delete doesn't leave the vault at one concept.
    const edges = [{ from: "t-done", to: "feature" }, { from: "x", to: "y" }];
    expect(checkOrphanWrite(memoryOrphanView([...ids, "x", "y"], edges), { kind: "delete", id: "t-done" })).toMatchObject({
      orphaned: ["feature"],
    });
  });

  it("linkTargetsOf unions relations and wiki-links", () => {
    expect(linkTargetsOf({ part_of: ["d"], related_to: ["e", "d"] }, "see [[f]]").sort()).toEqual(["d", "e", "f"]);
  });

  it("property: random create / upsert / unlink / delete sequences never raise the orphan count", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 200; run++) {
      const store = new Store();
      const pool = Array.from({ length: 8 }, (_, i) => `n${i}`);
      let orphans = store.orphanCount();
      for (let step = 0; step < 60; step++) {
        const wasEmpty = store.out.size === 0;
        const id = pool[rnd(pool.length)];
        const kind = rnd(5);
        const targets = Array.from({ length: rnd(3) }, () => (rnd(4) === 0 ? "pending" : pool[rnd(pool.length)]));
        const w: OrphanGuardWrite =
          kind === 4
            ? { kind: "delete", id, ...(rnd(2) ? { reparentTo: pool[rnd(pool.length)] } : {}) }
            : kind === 3
              ? { kind: "upsert", id, targets: [] } // unlink everything
              : { kind: "upsert", id, targets };
        store.apply(w);
        const next = store.orphanCount();
        // The one exception: the first concept of an empty vault.
        if (!wasEmpty) expect(next).toBeLessThanOrEqual(orphans);
        orphans = next;
      }
    }
  });
});
