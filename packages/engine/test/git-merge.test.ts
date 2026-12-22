import { describe, expect, it } from "vitest";
import {
  MERGE_CONFLICT_TAG,
  diffLines,
  mergeLines,
  mergeNode,
  mergeTrees,
  type MergeNode,
  type MergeTreeNode,
  type NodeMergeResult,
} from "../src/git/merge.js";
import { parseNote, readFrontmatter, serializeNote } from "../src/note.js";

function node(frontmatter: Record<string, unknown>, body: string): MergeNode {
  return { frontmatter, body };
}

function merged(result: NodeMergeResult): MergeNode | null {
  if (result.status !== "merged") throw new Error(`expected a clean merge, got ${JSON.stringify(result)}`);
  return result.node;
}

function tree(...nodes: MergeTreeNode[]): Map<string, MergeTreeNode> {
  return new Map(nodes.map((n) => [n.frontmatter.id as string, n]));
}

describe("diffLines", () => {
  it("matches the longest common subsequence in order", () => {
    const a = ["a", "b", "c", "d", "e"];
    const b = ["a", "x", "c", "e", "f"];
    const pairs = diffLines(a, b);
    expect(pairs).toEqual([
      [0, 0],
      [2, 2],
      [4, 3],
    ]);
  });

  it("handles empty sides and identical input", () => {
    expect(diffLines([], ["a"])).toEqual([]);
    expect(diffLines(["a"], [])).toEqual([]);
    expect(diffLines(["a", "b"], ["a", "b"])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it("finds a shortest edit script on shuffled input", () => {
    const rand = rng(7);
    for (let round = 0; round < 50; round++) {
      const a = Array.from({ length: 1 + Math.floor(rand() * 20) }, () => "abc"[Math.floor(rand() * 3)]);
      const b = Array.from({ length: 1 + Math.floor(rand() * 20) }, () => "abc"[Math.floor(rand() * 3)]);
      const pairs = diffLines(a, b);
      for (const [i, j] of pairs) expect(a[i]).toBe(b[j]);
      for (let k = 1; k < pairs.length; k++) {
        expect(pairs[k][0]).toBeGreaterThan(pairs[k - 1][0]);
        expect(pairs[k][1]).toBeGreaterThan(pairs[k - 1][1]);
      }
      expect(pairs.length).toBe(lcsLength(a, b));
    }
  });
});

describe("mergeLines (diff3)", () => {
  const base = ["one", "two", "three", "four", "five"];

  it("auto-merges disjoint hunks", () => {
    const ours = ["one", "TWO", "three", "four", "five"];
    const theirs = ["one", "two", "three", "four", "FIVE", "six"];
    expect(mergeLines(base, ours, theirs)).toEqual({
      clean: true,
      lines: ["one", "TWO", "three", "four", "FIVE", "six"],
    });
  });

  it("takes an identical change once", () => {
    const side = ["one", "two", "3", "four", "five"];
    expect(mergeLines(base, side, side)).toEqual({ clean: true, lines: side });
  });

  it("reports overlapping hunks as conflicts, never markers", () => {
    const ours = ["one", "two", "THREE", "four", "five"];
    const theirs = ["one", "two", "tres", "four", "five"];
    const result = mergeLines(base, ours, theirs);
    expect(result).toEqual({
      clean: false,
      conflicts: [{ baseStart: 2, base: ["three"], ours: ["THREE"], theirs: ["tres"] }],
    });
  });

  it("gives overlapping hunks to the preferred side and merges the rest", () => {
    const ours = ["ONE", "two", "THREE", "four", "five"];
    const theirs = ["one", "two", "tres", "four", "cinco"];
    expect(mergeLines(base, ours, theirs, "ours")).toEqual({ clean: true, lines: ["ONE", "two", "THREE", "four", "cinco"] });
    expect(mergeLines(base, ours, theirs, "theirs")).toEqual({ clean: true, lines: ["ONE", "two", "tres", "four", "cinco"] });
  });

  it("takes an identical appended block once, whatever else changed", () => {
    const b = ["intro", "--", "end", ""];
    const ours = ["INTRO", "--", "end", "", "## Outcome", "", "done", ""];
    const theirs = ["intro", "--", "end", "", "## Outcome", "", "done", ""];
    expect(mergeLines(b, ours, theirs)).toEqual({ clean: true, lines: ours });
  });

  it("keeps a delete on one side with an untouched other side", () => {
    expect(mergeLines(base, ["one", "five"], base)).toEqual({ clean: true, lines: ["one", "five"] });
  });
});

describe("mergeNode: prefer", () => {
  const base = node({ id: "n", title: "Old", tags: ["a"], relations: { part_of: ["x"] } }, "one\n");
  // Later `updatedAt`s would win without `prefer`.
  const ours = node({ id: "n", title: "Ours", status: "draft", tags: ["o"], relations: { part_of: ["x"], uses: ["u"] }, updatedAt: "2026-12-02T00:00:00Z" }, "ours\n");
  const theirs = node({ id: "n", title: "Theirs", tags: ["t"], relations: { part_of: ["y"] }, updatedAt: "2026-12-01T00:00:00Z" }, "theirs\n");

  it("wins every overlap, keeping what only the other side changed", () => {
    expect(mergeNode(base, ours, theirs, { prefer: "theirs" })).toMatchObject({
      status: "merged",
      node: { frontmatter: { title: "Theirs", status: "draft", tags: ["o", "t"] }, body: "theirs\n" },
    });
    expect(mergeNode(base, ours, theirs, { prefer: "ours" })).toMatchObject({
      status: "merged",
      node: { frontmatter: { title: "Ours", tags: ["o", "t"] }, body: "ours\n" },
    });
  });

  it("takes a list both changed whole with wholeLists", () => {
    expect(mergeNode(base, ours, theirs, { prefer: "theirs", wholeLists: true })).toMatchObject({
      node: { frontmatter: { tags: ["t"], relations: { part_of: ["y"], uses: ["u"] } } },
    });
  });
});

describe("mergeNode: frontmatter", () => {
  const base = node(
    { id: "n", title: "Old", type: "concept", status: "active", updatedAt: "2026-12-01T00:00:00Z" },
    "body\n",
  );

  it("takes the side that changed each field", () => {
    const ours = node({ ...base.frontmatter, title: "New" }, base.body);
    const theirs = node({ ...base.frontmatter, status: "draft" }, base.body);
    expect(merged(mergeNode(base, ours, theirs))?.frontmatter).toMatchObject({ title: "New", status: "draft" });
  });

  it("gives a field both sides changed to the later write", () => {
    const ours = node({ ...base.frontmatter, title: "Ours", updatedAt: "2026-12-02T00:00:00Z" }, base.body);
    const theirs = node({ ...base.frontmatter, title: "Theirs", updatedAt: "2026-12-03T00:00:00Z" }, base.body);
    const result = merged(mergeNode(base, ours, theirs));
    expect(result?.frontmatter.title).toBe("Theirs");
    expect(result?.frontmatter.updatedAt).toBe("2026-12-03T00:00:00Z");
    expect(merged(mergeNode(base, theirs, ours))).toEqual(result);
  });

  it("lets explicit write times override updatedAt", () => {
    const ours = node({ ...base.frontmatter, title: "Ours" }, base.body);
    const theirs = node({ ...base.frontmatter, title: "Theirs" }, base.body);
    const result = mergeNode(base, ours, theirs, { oursTime: "2026-12-05T00:00:00Z", theirsTime: "2026-12-04T00:00:00Z" });
    expect(merged(result)?.frontmatter.title).toBe("Ours");
  });

  it("breaks a tie deterministically, whichever side is ours", () => {
    const ours = node({ ...base.frontmatter, title: "A" }, base.body);
    const theirs = node({ ...base.frontmatter, title: "B" }, base.body);
    expect(merged(mergeNode(base, ours, theirs))).toEqual(merged(mergeNode(base, theirs, ours)));
  });

  it("set-merges tags, code_areas and each relations key", () => {
    const b = node(
      { id: "n", tags: ["a", "b"], code_areas: ["src/x.ts"], relations: { depends_on: ["p", "q"], part_of: ["d"] } },
      "",
    );
    const ours = node(
      { id: "n", tags: ["a", "c"], code_areas: ["src/x.ts", "src/y.ts"], relations: { depends_on: ["p"], part_of: ["d"] } },
      "",
    );
    const theirs = node(
      { id: "n", tags: ["b", "d"], code_areas: ["src/x.ts"], relations: { depends_on: ["p", "q", "r"], related_to: ["z"] } },
      "",
    );
    const fm = merged(mergeNode(b, ours, theirs))?.frontmatter;
    expect(fm?.tags).toEqual(["c", "d"]);
    expect(fm?.code_areas).toEqual(["src/x.ts", "src/y.ts"]);
    expect(fm?.relations).toEqual({ depends_on: ["p", "r"], related_to: ["z"] });
  });

  it("merges a nested map (lane) per sub-field", () => {
    const b = node({ id: "t", lane: { state: "running", branch: "feat/x" } }, "");
    const ours = node({ id: "t", lane: { state: "review", branch: "feat/x" } }, "");
    const theirs = node({ id: "t", lane: { state: "running", branch: "feat/x", head: "abc123" } }, "");
    expect(merged(mergeNode(b, ours, theirs))?.frontmatter.lane).toEqual({
      state: "review",
      branch: "feat/x",
      head: "abc123",
    });
  });

  it("treats YAML dates and ISO strings by value", () => {
    const b = node({ id: "n", createdAt: new Date("2026-12-01T00:00:00Z") }, "x\n");
    const ours = node({ id: "n", createdAt: new Date("2026-12-01T00:00:00Z") }, "y\n");
    const theirs = node({ id: "n", createdAt: new Date("2026-12-01T00:00:00Z"), title: "T" }, "x\n");
    expect(merged(mergeNode(b, ours, theirs))).toEqual(
      node({ id: "n", createdAt: new Date("2026-12-01T00:00:00Z"), title: "T" }, "y\n"),
    );
  });
});

describe("mergeNode: existence", () => {
  const base = node({ id: "n", title: "N", tags: ["x"] }, "body\n");

  it("deletes a node one side deleted and the other left alone", () => {
    expect(mergeNode(base, null, base)).toEqual({ status: "merged", node: null, flagged: false });
    expect(mergeNode(base, base, null)).toEqual({ status: "merged", node: null, flagged: false });
    expect(mergeNode(base, null, null)).toEqual({ status: "merged", node: null, flagged: false });
  });

  it("keeps a node one side modified and the other deleted, tagged merge-conflict", () => {
    const edited = node(base.frontmatter, "body\nmore\n");
    for (const result of [mergeNode(base, edited, null), mergeNode(base, null, edited)]) {
      expect(result).toEqual({
        status: "merged",
        node: node({ id: "n", title: "N", tags: ["x", MERGE_CONFLICT_TAG] }, "body\nmore\n"),
        flagged: true,
      });
    }
  });

  it("adds a node created on one side", () => {
    expect(merged(mergeNode(null, base, null))).toEqual(base);
    expect(merged(mergeNode(null, null, base))).toEqual(base);
  });

  it("conflicts on an add/add with different bodies", () => {
    const result = mergeNode(null, node({ id: "n" }, "ours\n"), node({ id: "n" }, "theirs\n"));
    expect(result).toEqual({
      status: "conflict",
      conflict: { id: "n", base: null, ours: "ours\n", theirs: "theirs\n" },
      frontmatter: { id: "n" },
    });
  });

  it("returns the merged frontmatter alongside a body conflict", () => {
    const b = node({ id: "n", title: "N" }, "line\n");
    const ours = node({ id: "n", title: "Renamed" }, "ours\n");
    const theirs = node({ id: "n", title: "N", status: "draft" }, "theirs\n");
    expect(mergeNode(b, ours, theirs)).toEqual({
      status: "conflict",
      conflict: { id: "n", base: "line\n", ours: "ours\n", theirs: "theirs\n" },
      frontmatter: { id: "n", title: "Renamed", status: "draft" },
    });
  });
});

describe("mergeTrees", () => {
  const a = { ...node({ id: "a", title: "A", type: "concept" }, "alpha\n"), path: "concepts/a.md" };
  const b = { ...node({ id: "b", title: "B", type: "concept" }, "beta\n"), path: "concepts/b.md" };

  it("merges a rename on one side with an edit on the other, by id", () => {
    const ours = tree({ ...a, path: "concept/a.md" }, b);
    const theirs = tree({ ...a, body: "alpha\nedited\n" }, b);
    const result = mergeTrees(tree(a, b), ours, theirs);
    expect(result.conflict).toBeNull();
    expect(result.tree.get("a")).toEqual({ ...a, path: "concept/a.md", body: "alpha\nedited\n" });
    expect(result.tree.get("b")).toEqual(b);
  });

  it("carries adds and deletes from both sides", () => {
    const c = { ...node({ id: "c" }, "gamma\n"), path: "concept/c.md" };
    const result = mergeTrees(tree(a, b), tree(a, b, c), tree(a));
    expect([...result.tree.keys()]).toEqual(["a", "c"]);
  });

  it("collects every conflicted node and keeps the clean ones", () => {
    const ours = tree({ ...a, body: "ALPHA\n" }, { ...b, body: "BETA\n" });
    const theirs = tree({ ...a, body: "alpha!\n" }, { ...b, frontmatter: { ...b.frontmatter, title: "Bee" } });
    const result = mergeTrees(tree(a, b), ours, theirs);
    expect(result.conflict).toEqual({
      conflict: "merge",
      nodes: [{ id: "a", base: "alpha\n", ours: "ALPHA\n", theirs: "alpha!\n" }],
    });
    expect([...result.tree.keys()]).toEqual(["b"]);
    expect(result.tree.get("b")).toEqual({ ...b, body: "BETA\n", frontmatter: { ...b.frontmatter, title: "Bee" } });
  });

  it("reports modify/delete survivors as flagged", () => {
    const result = mergeTrees(tree(a, b), tree(a), tree(a, { ...b, body: "beta\nmore\n" }));
    expect(result.flagged).toEqual(["b"]);
    expect(result.tree.get("b")?.frontmatter.tags).toEqual([MERGE_CONFLICT_TAG]);
  });
});

// ---- dream-concurrency fixtures (spec-git-native-datamodel section 5) ----

/** Parse a markdown note into a merge node the way a store would read a blob. */
function fromMarkdown(markdown: string): MergeNode {
  const { frontmatter, content } = readFrontmatter(markdown);
  return { frontmatter, body: content.replace(/^\r?\n/, "") };
}

function toMarkdown(n: MergeNode): string {
  return serializeNote(n.frontmatter, n.body);
}

describe("dream-concurrency scenarios", () => {
  const task = `---
id: ship-login
title: Ship login
type: task
task_status: taken
taken_by: herdr:login
tags: [area-auth]
relations:
  part_of: [auth-domain]
  depends_on: [old-session-model]
updatedAt: 2026-12-10T00:00:00.000Z
---

Build the login flow on [[old-session-model]].

Acceptance: tests pass.
`;

  it("keeps an appended Outcome when a dream redirects a link", () => {
    const base = fromMarkdown(task);
    // The dream (merging old-session-model into session-model) redirects the link and relation.
    const dream = fromMarkdown(
      task
        .replace("Build the login flow on [[old-session-model]].", "Build the login flow on [[session-model]].")
        .replace("depends_on: [old-session-model]", "depends_on: [session-model]"),
    );
    // Meanwhile complete_task appends an Outcome and finishes the task on main.
    const main = fromMarkdown(
      `${task.replace("task_status: taken", "task_status: done").replace("updatedAt: 2026-12-10T00:00:00.000Z", "updatedAt: 2026-12-11T00:00:00.000Z\ndone_at: 2026-12-11T00:00:00.000Z")}\n## Outcome\n\nShipped behind a flag.\n`,
    );
    for (const result of [mergeNode(base, main, dream), mergeNode(base, dream, main)]) {
      const out = merged(result);
      if (!out) throw new Error("node lost");
      const parsed = parseNote(toMarkdown(out), { fallbackId: "ship-login" });
      expect(parsed.meta.taskStatus).toBe("done");
      expect(parsed.meta.doneAt).toBeDefined();
      expect(parsed.relations.depends_on).toEqual(["session-model"]);
      expect(parsed.wikiLinks).toEqual(["session-model"]);
      expect(parsed.body).toContain("## Outcome\n\nShipped behind a flag.\n");
      expect(parsed.body).not.toContain("old-session-model");
    }
  });

  it("keeps a lane write made during a dream edit", () => {
    const base = fromMarkdown(task);
    const lane = fromMarkdown(
      task.replace(
        "updatedAt: 2026-12-10T00:00:00.000Z",
        "lane:\n  state: review\n  branch: feat/login\n  head: 1a2b3c\nupdatedAt: 2026-12-10T01:00:00.000Z",
      ),
    );
    const dream = fromMarkdown(
      task
        .replace("tags: [area-auth]", "tags: [area-auth, consolidated]")
        .replace("Acceptance: tests pass.", "Acceptance: tests pass and the session model is shared."),
    );
    const out = merged(mergeNode(base, lane, dream));
    expect(out).toEqual(merged(mergeNode(base, dream, lane)));
    const parsed = parseNote(toMarkdown(out as MergeNode), { fallbackId: "ship-login" });
    expect(parsed.frontmatter.lane).toEqual({ state: "review", branch: "feat/login", head: "1a2b3c" });
    expect(parsed.meta.tags).toEqual(["area-auth", "consolidated"]);
    expect(parsed.body).toContain("the session model is shared");
  });

  it("keeps a node deleted on main while a dream promoted an outcome into it", () => {
    const concept = `---
id: session-model
title: Session model
type: concept
---

Sessions are JWTs.
`;
    const base = tree({ ...fromMarkdown(concept), path: "concepts/session-model.md" }, {
      ...fromMarkdown(task),
      path: "concepts/ship-login.md",
    });
    const main = tree({ ...fromMarkdown(task), path: "concepts/ship-login.md" }); // session-model deleted
    const dream = tree(
      {
        ...fromMarkdown(`${concept}\nRefresh tokens rotate on every use (from ship-login).\n`),
        path: "concepts/session-model.md",
      },
      { ...fromMarkdown(task), path: "concepts/ship-login.md" },
    );
    for (const result of [mergeTrees(base, main, dream), mergeTrees(base, dream, main)]) {
      expect(result.conflict).toBeNull();
      expect(result.flagged).toEqual(["session-model"]);
      const survivor = result.tree.get("session-model");
      expect(survivor?.frontmatter.tags).toEqual([MERGE_CONFLICT_TAG]);
      expect(survivor?.body).toContain("Refresh tokens rotate");
      expect(result.tree.get("ship-login")?.body).toBe(fromMarkdown(task).body);
    }
  });
});

// ---- properties (seeded, so failures reproduce) ----

/** mulberry32: a small seeded PRNG. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lcsLength(a: readonly string[], b: readonly string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

const SCALARS = ["title", "status", "product", "estimate", "taken_by"];

function randomBase(rand: () => number): MergeNode {
  const paragraphs = 4 + Math.floor(rand() * 5);
  const lines: string[] = [];
  for (let p = 0; p < paragraphs; p++) {
    lines.push(`para ${p} line a`, `para ${p} line b`, `--- anchor ${p} ---`);
  }
  lines.push("");
  return node(
    {
      id: "prop",
      title: "Prop",
      status: "active",
      product: "acme",
      estimate: 3,
      taken_by: "agent",
      tags: ["t0", "t1", "t2", "t3"],
      code_areas: ["src/a.ts", "src/b.ts"],
      relations: { depends_on: ["d0", "d1"], part_of: ["p0"] },
    },
    lines.join("\n"),
  );
}

type Slot = "ours" | "theirs" | "none";

/**
 * Two sides editing disjoint parts of one base node: each scalar, set item and
 * paragraph is owned by at most one side, and paragraphs stay separated by
 * untouched anchor lines, so no hunk overlaps.
 */
function disjointSides(rand: () => number, base: MergeNode): { ours: MergeNode; theirs: MergeNode } {
  const pick = (): Slot => (["ours", "theirs", "none"] as const)[Math.floor(rand() * 3)];
  const sides = {
    ours: structuredClone(base),
    theirs: structuredClone(base),
  };
  for (const key of SCALARS) {
    const who = pick();
    if (who !== "none") sides[who].frontmatter[key] = `${key}-${who}-${Math.floor(rand() * 1000)}`;
  }
  for (const [key, items] of [
    ["tags", base.frontmatter.tags],
    ["code_areas", base.frontmatter.code_areas],
  ] as const) {
    for (const item of items as string[]) {
      const who = pick();
      if (who !== "none" && rand() < 0.5) {
        sides[who].frontmatter[key] = (sides[who].frontmatter[key] as string[]).filter((x) => x !== item);
      }
    }
    for (const who of ["ours", "theirs"] as const) {
      if (rand() < 0.5) (sides[who].frontmatter[key] as string[]).push(`${key}-added-by-${who}`);
    }
  }
  for (const who of ["ours", "theirs"] as const) {
    if (rand() < 0.5) {
      const rel = sides[who].frontmatter.relations as Record<string, string[]>;
      rel[`rel_${who}`] = [`target-${who}`];
    }
  }
  const paragraphs = (base.body.split("\n").length - 1) / 3;
  const bodies: Record<"ours" | "theirs", string[]> = { ours: [], theirs: [] };
  for (let p = 0; p < paragraphs; p++) {
    const who = pick();
    const edit = Math.floor(rand() * 3);
    // Rewrite one line, replace with three lines, or delete paragraph p; its anchor line stays.
    const replacement =
      edit === 0 ? [`para ${p} rewritten by ${who}`, `para ${p} line b`] : edit === 1 ? [`para ${p} by ${who}`, "x", "y"] : [];
    for (const side of ["ours", "theirs"] as const) {
      bodies[side].push(...(side === who ? replacement : [`para ${p} line a`, `para ${p} line b`]), `--- anchor ${p} ---`);
    }
  }
  sides.ours.body = [...bodies.ours, ""].join("\n");
  sides.theirs.body = [...bodies.theirs, ""].join("\n");
  if (rand() < 0.3) sides.theirs.body = `${sides.theirs.body}\n## Outcome\n\nappended\n`;
  return sides;
}

describe("merge properties", () => {
  it("is commutative on disjoint changes", () => {
    const rand = rng(2026_12_15);
    for (let round = 0; round < 300; round++) {
      const base = randomBase(rand);
      const { ours, theirs } = disjointSides(rand, base);
      const ab = mergeNode(base, ours, theirs);
      const ba = mergeNode(base, theirs, ours);
      expect(ab.status, `round ${round}`).toBe("merged");
      expect(ba, `round ${round}`).toEqual(ab);
    }
  });

  it("keeps both sides' disjoint changes", () => {
    const rand = rng(42);
    for (let round = 0; round < 200; round++) {
      const base = randomBase(rand);
      const { ours, theirs } = disjointSides(rand, base);
      const out = merged(mergeNode(base, ours, theirs)) as MergeNode;
      for (const key of SCALARS) {
        const changed = [ours, theirs].find((s) => s.frontmatter[key] !== base.frontmatter[key]);
        expect(out.frontmatter[key]).toEqual(changed ? changed.frontmatter[key] : base.frontmatter[key]);
      }
      for (const side of [ours, theirs]) {
        for (const tag of side.frontmatter.tags as string[]) {
          if (!(base.frontmatter.tags as string[]).includes(tag)) expect(out.frontmatter.tags).toContain(tag);
        }
        for (const tag of base.frontmatter.tags as string[]) {
          if (!(side.frontmatter.tags as string[]).includes(tag)) expect(out.frontmatter.tags ?? []).not.toContain(tag);
        }
      }
    }
  });

  it("is idempotent", () => {
    const rand = rng(99);
    for (let round = 0; round < 200; round++) {
      const base = randomBase(rand);
      const { ours, theirs } = disjointSides(rand, base);
      for (const x of [ours, theirs]) {
        expect(merged(mergeNode(base, x, x))).toEqual(x);
        expect(merged(mergeNode(base, x, base))).toEqual(x);
        expect(merged(mergeNode(base, base, x))).toEqual(x);
      }
      const m = merged(mergeNode(base, ours, theirs)) as MergeNode;
      // Merging the result again with either side changes nothing.
      expect(merged(mergeNode(base, m, ours))).toEqual(m);
      expect(merged(mergeNode(base, m, theirs))).toEqual(m);
      expect(merged(mergeNode(base, m, m))).toEqual(m);
    }
  });

  it("tree merge is commutative and idempotent on disjoint changes", () => {
    const rand = rng(7_7_7);
    for (let round = 0; round < 50; round++) {
      const bases = Array.from({ length: 4 }, (_, i) => {
        const n = randomBase(rand);
        return { ...n, frontmatter: { ...n.frontmatter, id: `n${i}` }, path: `concept/n${i}.md` };
      });
      const sides = bases.map((b) => disjointSides(rand, b));
      const ours = tree(...bases.map((b, i) => ({ ...sides[i].ours, path: rand() < 0.2 ? `moved/${b.frontmatter.id}.md` : b.path })));
      const theirs = tree(...bases.map((b, i) => ({ ...sides[i].theirs, path: b.path })));
      const base = tree(...bases);
      const ab = mergeTrees(base, ours, theirs);
      expect(ab.conflict).toBeNull();
      expect(mergeTrees(base, theirs, ours)).toEqual(ab);
      expect(mergeTrees(base, ab.tree, ours)).toEqual(ab);
      expect(mergeTrees(base, ab.tree, ab.tree)).toEqual(ab);
    }
  });
});
