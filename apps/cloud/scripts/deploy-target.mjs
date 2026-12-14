#!/usr/bin/env node
/**
 * Which commit should this deploy run ship? Used by the guard step of
 * .github/workflows/deploy.yml, inside a checkout with origin/main fetched and
 * GH_TOKEN set (it asks GitHub which commits have `ci` runs):
 *
 *   node apps/cloud/scripts/deploy-target.mjs <ci'd sha>     (workflow_run)
 *   node apps/cloud/scripts/deploy-target.mjs --dispatch     (manual run)
 *
 * Outcomes (`action=`):
 * The newest later commit that runs CI ("next") decides:
 * - deploy      ship `target` = the tip of main. Either the CI'd sha is the
 *               tip, or next's `ci` run already passed (its own deploy run may
 *               have been dropped from the concurrency queue, so this run ships
 *               it rather than leave it stranded), or there is no next and the
 *               later commits are all skip-ci. Commits after the gated sha must
 *               skip CI AND only touch SKIP_CI_PATHS (the merge orchestrator's
 *               `docs(changelog)` commit right after each landing): no CI run
 *               will come for them, and they carry no gated code.
 * - superseded  next's `ci` run is still going; its deploy run ships
 *               everything. This run cancels itself.
 * - blocked     next's `ci` run failed (main is red); next has no `ci` run (it
 *               was pushed under a skip-ci head); a skip-ci commit after the
 *               gated sha touches files outside SKIP_CI_PATHS; or, on a manual
 *               run, main's newest CI'd commit failed or is still running. The
 *               run fails with the reason; a later green CI run (or a dispatch)
 *               retries.
 *
 * Writes `action`, `target`, `deploy_sha`, `tip` and `reason` to $GITHUB_OUTPUT
 * and stdout.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Files a skip-ci commit may touch and still ship without its own CI run. */
export const SKIP_CI_PATHS = ["apps/marketing/src/lib/changelog.json"];

/** GitHub Actions' skip markers (in a pushed head commit, they skip push workflows). */
const SKIP_MARKERS = ["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]"];

/** True when a commit message makes GitHub skip CI for its push. */
export function skipsCi(message) {
  const lower = message.toLowerCase();
  if (SKIP_MARKERS.some((m) => lower.includes(m))) return true;
  return /^skip-checks:\s*true\s*$/m.test(lower);
}

/**
 * @typedef {{ sha: string, message: string, files: string[] }} Commit
 * @typedef {{ status: string, conclusion: string | null } | null} CiRun  the newest `ci` push run for a sha
 * @param {{ deploySha: string, tip: string, onMain: boolean, later: Commit[], ciRun: (sha: string) => CiRun }} input
 *   later: the commits in deploySha..tip, oldest first
 * @returns {{ action: "deploy" | "superseded" | "blocked", target: string, reason: string }}
 */
export function decideTarget({ deploySha, tip, onMain, later, ciRun }) {
  const short = (sha) => sha.slice(0, 7);
  if (!onMain) return { action: "superseded", target: deploySha, reason: `${short(deploySha)} is not on main any more` };
  if (deploySha === tip) return { action: "deploy", target: tip, reason: "tip of main" };

  const gatedIdx = later.findLastIndex((c) => !skipsCi(c.message));
  let gatedNote = "";
  if (gatedIdx >= 0) {
    const next = later[gatedIdx];
    const run = ciRun(next.sha);
    if (!run) {
      return {
        action: "blocked",
        target: deploySha,
        reason: `${short(next.sha)} on main has no ci run (pushed together with a skip-ci commit?); push a commit that runs ci`,
      };
    }
    if (run.status !== "completed") {
      return { action: "superseded", target: deploySha, reason: `ci is still running on ${short(next.sha)}; its deploy run ships it` };
    }
    if (run.conclusion !== "success") {
      return { action: "blocked", target: deploySha, reason: `main is red: ci on ${short(next.sha)} is ${run.conclusion}` };
    }
    gatedNote = `ci on the later ${short(next.sha)} passed, and `;
  }

  // Commits after the newest gated one were never CI'd: only the changelog may ship.
  const unchecked = later.slice(gatedIdx + 1);
  const ungated = unchecked.filter((c) => c.files.some((f) => !SKIP_CI_PATHS.includes(f)));
  if (ungated.length > 0) {
    return {
      action: "blocked",
      target: deploySha,
      reason: `skip-ci commit ${short(ungated[0].sha)} changes files outside ${SKIP_CI_PATHS.join(", ")}; it must go through ci before it deploys`,
    };
  }
  return {
    action: "deploy",
    target: tip,
    reason: `${gatedNote}the ${unchecked.length} commit(s) after it only update the changelog, so the tip ships with this run`,
  };
}

/**
 * Manual run: the newest commit on main (walking back from the tip) that has a
 * `ci` push run. Commits without one (skip-ci) are passed over.
 * @param {string[]} shas  main, newest first
 * @returns {{ deploySha: string | null, reason: string }}
 */
export function pickDispatchSha(shas, ciRun) {
  for (const sha of shas) {
    const run = ciRun(sha);
    if (!run) continue;
    if (run.status !== "completed") return { deploySha: null, reason: `ci is still running on ${sha.slice(0, 7)}; its deploy run ships it` };
    if (run.conclusion !== "success") return { deploySha: null, reason: `main's newest ci'd commit ${sha.slice(0, 7)} is ${run.conclusion}` };
    return { deploySha: sha, reason: "newest green ci'd commit on main" };
  }
  return { deploySha: null, reason: `none of main's last ${shas.length} commits has a ci run` };
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

/**
 * The GitHub API path for the newest `ci` run of a push to main for this sha.
 * `branch=main`: the same sha pushed to a lane branch has its own ci run,
 * which must not count as main's.
 */
export function ciRunsPath(repo, sha) {
  return `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=1`;
}

/** The newest `ci` run of a push to main for this sha, via the GitHub API (gh + GH_TOKEN). */
function githubCiRun(sha) {
  const out = execFileSync("gh", ["api", ciRunsPath(process.env.GITHUB_REPOSITORY, sha), "--jq", ".workflow_runs[0] // empty"], {
    encoding: "utf8",
  }).trim();
  return out ? JSON.parse(out) : null;
}

function emit(fields) {
  const lines = Object.entries(fields).map(([k, v]) => `${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = process.argv[2];
  if (!arg) {
    console.error("usage: deploy-target.mjs <sha> | --dispatch");
    process.exit(2);
  }
  const tip = git("rev-parse", "origin/main").trim();
  let deploySha = arg;
  if (arg === "--dispatch") {
    const picked = pickDispatchSha(git("rev-list", "--max-count=30", tip).trim().split("\n"), githubCiRun);
    if (!picked.deploySha) {
      emit({ action: "blocked", target: "", deploy_sha: "", tip, reason: picked.reason });
      process.exit(0);
    }
    deploySha = picked.deploySha;
  }
  let onMain = true;
  try {
    git("merge-base", "--is-ancestor", deploySha, tip);
  } catch {
    onMain = false;
  }
  const later = onMain
    ? git("rev-list", "--reverse", `${deploySha}..${tip}`)
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((sha) => ({
          sha,
          message: git("log", "-1", "--format=%B", sha),
          files: git("diff-tree", "--no-commit-id", "--name-only", "-r", sha).trim().split("\n").filter(Boolean),
        }))
    : [];
  // A just-pushed commit's ci run can take a few seconds to appear: look again
  // before calling it missing.
  const ciRunWithRetry = (sha) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const run = githubCiRun(sha);
      if (run || attempt === 3) return run;
      execFileSync("sleep", ["15"]);
    }
    return null;
  };
  const d = decideTarget({ deploySha, tip, onMain, later, ciRun: ciRunWithRetry });
  emit({ action: d.action, target: d.target, deploy_sha: deploySha, tip, reason: d.reason });
}
