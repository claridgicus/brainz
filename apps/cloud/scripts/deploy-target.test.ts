import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs script, no type declarations
import { ciRunsPath, decideTarget, followUp, pickDispatchSha, skipsCi } from "./deploy-target.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const CHANGELOG = "apps/marketing/src/lib/changelog.json";
const changelogCommit = (sha: string) => ({
  sha,
  message: "docs(changelog): 2026-12-14 1 change(s)\n\n[skip ci]\n",
  files: [CHANGELOG],
});
const featCommit = (sha: string) => ({ sha, message: "feat(cloud): something (#9)\n", files: ["apps/cloud/src/x.ts"] });

type Run = { status: string; conclusion: string | null } | null;
const runs =
  (table: Record<string, Run>) =>
  (sha: string): Run =>
    table[sha] ?? null;
const green = { status: "completed", conclusion: "success" };

describe("skipsCi", () => {
  it("recognises GitHub's skip markers, case-insensitively", () => {
    expect(skipsCi("docs(changelog): 2026-12-14 1 change(s)\n\n[skip ci]")).toBe(true);
    expect(skipsCi("chore: x [CI SKIP]")).toBe(true);
    expect(skipsCi("chore: x [no ci]")).toBe(true);
    expect(skipsCi("chore: x [skip actions]")).toBe(true);
    expect(skipsCi("chore: x\n\nskip-checks: true")).toBe(true);
  });

  it("does not skip an ordinary commit", () => {
    expect(skipsCi("feat(cloud): remember view preferences per account (#7)")).toBe(false);
    expect(skipsCi("docs: explain skip ci markers")).toBe(false);
  });
});

describe("decideTarget", () => {
  const base = { deploySha: A, tip: B, onMain: true, ciRun: runs({}) };

  it("deploys the tip of main", () => {
    expect(decideTarget({ ...base, tip: A, later: [] })).toMatchObject({ action: "deploy", target: A });
  });

  it("ships the tip when the landing is followed by the skip-ci changelog commit", () => {
    expect(decideTarget({ ...base, later: [changelogCommit(B)] })).toMatchObject({ action: "deploy", target: B });
  });

  it("blocks a skip-ci commit that changes code: it was never gated", () => {
    const hotfix = { sha: B, message: "fix(cloud): hotfix [skip ci]", files: ["apps/cloud/src/x.ts"] };
    const d = decideTarget({ ...base, later: [hotfix] });
    expect(d).toMatchObject({ action: "blocked", target: A });
    expect(d.reason).toContain("outside");
  });

  it("is superseded while a later commit's ci run is still going", () => {
    const running = { status: "in_progress", conclusion: null };
    const d = decideTarget({ ...base, tip: C, later: [changelogCommit(B), featCommit(C)], ciRun: runs({ [C]: running }) });
    expect(d).toMatchObject({ action: "superseded", target: A });
  });

  it("ships the tip when a later commit's ci already passed (its own queued deploy may have been dropped)", () => {
    // Y (=B) went green and queued; a re-run of older X (=A) replaced Y's pending deploy in the group.
    const d = decideTarget({ ...base, tip: C, later: [featCommit(B), changelogCommit(C)], ciRun: runs({ [B]: green }) });
    expect(d).toMatchObject({ action: "deploy", target: C });
  });

  it("blocks when main is red at a later commit", () => {
    const red = { status: "completed", conclusion: "failure" };
    const d = decideTarget({ ...base, later: [featCommit(B)], ciRun: runs({ [B]: red }) });
    expect(d).toMatchObject({ action: "blocked", target: A });
    expect(d.reason).toContain("main is red");
  });

  it("blocks an ungated skip-ci commit after a later green commit", () => {
    const hotfix = { sha: C, message: "fix(cloud): hotfix [skip ci]", files: ["apps/cloud/src/x.ts"] };
    const d = decideTarget({ ...base, tip: C, later: [featCommit(B), hotfix], ciRun: runs({ [B]: green }) });
    expect(d).toMatchObject({ action: "blocked", target: A });
  });

  it("blocks when a later commit has no ci run (GitHub reads the skip marker only on a push's head commit)", () => {
    // feat B and the changelog C pushed together: C's marker skipped ci for B too.
    const d = decideTarget({ ...base, tip: C, later: [featCommit(B), changelogCommit(C)], ciRun: runs({}) });
    expect(d).toMatchObject({ action: "blocked", target: A });
    expect(d.reason).toContain("no ci run");
  });

  it("blocks a skip-ci merge commit after the gated sha, whatever it touched", () => {
    const merge = { ...changelogCommit(B), merge: true };
    const d = decideTarget({ ...base, later: [merge] });
    expect(d).toMatchObject({ action: "blocked", target: A });
    expect(d.reason).toContain("merge commit");
  });

  it("blocks a skip-ci commit that touches nothing it can vouch for (empty diff)", () => {
    const empty = { ...changelogCommit(B), files: [] };
    expect(decideTarget({ ...base, later: [empty] })).toMatchObject({ action: "blocked" });
  });

  it("never deploys a sha that is no longer on main", () => {
    expect(decideTarget({ ...base, onMain: false, later: [] })).toMatchObject({ action: "superseded", target: A });
  });
});

describe("followUp", () => {
  it("dispatches one more run for a changelog commit pushed while this one deployed", () => {
    expect(followUp({ deployed: A, tip: B, later: [changelogCommit(B)] })).toMatchObject({ dispatch: true });
  });

  it("does nothing when main has not moved", () => {
    expect(followUp({ deployed: A, tip: A, later: [] })).toMatchObject({ dispatch: false });
  });

  it("leaves a commit that runs ci to its own deploy run", () => {
    expect(followUp({ deployed: A, tip: C, later: [changelogCommit(B), featCommit(C)] })).toMatchObject({ dispatch: false });
  });

  it("never dispatches for a merge or a skip-ci commit that changes code", () => {
    expect(followUp({ deployed: A, tip: B, later: [{ ...changelogCommit(B), merge: true }] }).dispatch).toBe(false);
    const hotfix = { ...changelogCommit(B), files: ["apps/cloud/src/x.ts"] };
    expect(followUp({ deployed: A, tip: B, later: [hotfix] }).dispatch).toBe(false);
  });
});

describe("pickDispatchSha", () => {
  it("passes over skip-ci commits to the newest green ci'd one", () => {
    expect(pickDispatchSha([C, B, A], runs({ [B]: green }))).toEqual({
      deploySha: B,
      reason: "newest green ci'd commit on main",
    });
  });

  it("refuses when main's newest ci'd commit failed or is still running", () => {
    expect(pickDispatchSha([B, A], runs({ [B]: { status: "completed", conclusion: "failure" }, [A]: green })).deploySha).toBeNull();
    expect(pickDispatchSha([B], runs({ [B]: { status: "in_progress", conclusion: null } })).reason).toContain("still running");
  });

  it("refuses when no recent commit has a ci run", () => {
    expect(pickDispatchSha([B, A], runs({})).deploySha).toBeNull();
  });
});

describe("ciRunsPath", () => {
  it("asks only for ci runs of pushes to main, so a lane branch's run of the same sha never counts", () => {
    const url = new URL(`https://api.github.com/${ciRunsPath("o/r", A)}`);
    expect(url.pathname).toBe("/repos/o/r/actions/workflows/ci.yml/runs");
    expect(Object.fromEntries(url.searchParams)).toEqual({ head_sha: A, event: "push", branch: "main", per_page: "1" });
  });
});
