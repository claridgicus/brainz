import { describe, expect, it } from "vitest";
import { mergeTrees, type MergeTreeNode } from "@brainz/engine";
import * as contracts from "../src/index.js";
import { mergeConflictSchema } from "../src/git-merge.js";

describe("merge conflict shape", () => {
  const node = (body: string): MergeTreeNode => ({ frontmatter: { id: "n" }, body, path: "concept/n.md" });

  it("parses the conflict mergeTrees returns", () => {
    const result = mergeTrees(
      new Map([["n", node("base\n")]]),
      new Map([["n", node("ours\n")]]),
      new Map([["n", node("theirs\n")]]),
    );
    expect(mergeConflictSchema.parse(result.conflict)).toEqual({
      conflict: "merge",
      nodes: [{ id: "n", base: "base\n", ours: "ours\n", theirs: "theirs\n" }],
    });
  });

  it("accepts a missing side as null and refuses an empty node list", () => {
    expect(
      mergeConflictSchema.safeParse({ conflict: "merge", nodes: [{ id: "n", base: null, ours: "a", theirs: "b" }] })
        .success,
    ).toBe(true);
    expect(mergeConflictSchema.safeParse({ conflict: "merge", nodes: [] }).success).toBe(false);
  });

  it("is public since contracts 40 (upsert_concept's stale-baseCommit refusal)", () => {
    expect(Object.keys(contracts)).toContain("mergeConflictSchema");
  });
});
