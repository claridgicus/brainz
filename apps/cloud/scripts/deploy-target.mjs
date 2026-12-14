#!/usr/bin/env node
/**
 * Which commit should this deploy run ship? Used by the guard step of
 * .github/workflows/deploy.yml: `node apps/cloud/scripts/deploy-target.mjs <sha>`
 * (run inside a checkout with origin/main fetched).
 *
 * - <sha> is the tip of main → deploy it.
 * - Every commit after <sha> on main skips CI (`[skip ci]` and friends, e.g. the
 *   merge orchestrator's `docs(changelog)` commit right after each landing) →
 *   deploy the tip: no CI run will come for those commits, and they carry no
 *   gated code change.
 * - Some later commit gets its own CI run → this run is superseded; that
 *   commit's run deploys everything.
 *
 * Writes `skip=true|false` and `target=<sha>` to $GITHUB_OUTPUT (or stdout).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** GitHub Actions' skip markers (any of them in a pushed head commit skips push workflows). */
const SKIP_MARKERS = ["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]"];

/** True when a commit message makes GitHub skip CI for its push. */
export function skipsCi(message) {
  const lower = message.toLowerCase();
  if (SKIP_MARKERS.some((m) => lower.includes(m))) return true;
  return /^skip-checks:\s*true\s*$/m.test(lower);
}

/**
 * @param {{ deploySha: string, tip: string, laterMessages: string[] }} input
 *   laterMessages: messages of the commits in deploySha..tip
 * @returns {{ skip: boolean, target: string, reason: string }}
 */
export function decideTarget({ deploySha, tip, laterMessages }) {
  if (deploySha === tip) return { skip: false, target: tip, reason: "tip of main" };
  if (laterMessages.length > 0 && laterMessages.every(skipsCi)) {
    return {
      skip: false,
      target: tip,
      reason: `the ${laterMessages.length} later commit(s) skip CI, so the tip ships with this run`,
    };
  }
  return { skip: true, target: deploySha, reason: "a later commit on main has its own CI run, which deploys it" };
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const deploySha = process.argv[2];
  if (!deploySha) {
    console.error("usage: deploy-target.mjs <sha>");
    process.exit(2);
  }
  const tip = git("rev-parse", "origin/main").trim();
  // A sha that is not an ancestor of main (main was rewritten) never deploys.
  let laterMessages = [];
  let decision;
  try {
    git("merge-base", "--is-ancestor", deploySha, tip);
    laterMessages = git("log", "--format=%B%x00", `${deploySha}..${tip}`)
      .split("\0")
      .map((m) => m.trim())
      .filter(Boolean);
    decision = decideTarget({ deploySha, tip, laterMessages });
  } catch {
    decision = { skip: true, target: deploySha, reason: `${deploySha} is not on main any more` };
  }
  const lines = [`skip=${decision.skip}`, `target=${decision.target}`, `tip=${tip}`, `reason=${decision.reason}`];
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}
