#!/usr/bin/env node
/**
 * test-all — THE pre-deploy gate for the Brainz monorepo.
 *
 * `npm run test:all` (repo root) runs, in order:
 *   1. typecheck        — tsc/svelte-check across every workspace
 *   2. unit tests       — vitest for packages/*, apps/cloud and demos, node:test for integrations/ and the gate scripts (scripts/*.test.mjs)
 *   3. svelte-check     — apps/cloud + apps/marketing `check` scripts
 *   4. build            — every workspace (cloud: vite build + DO patch)
 *   5. marketing check  — scripts/check-build.mjs over the fresh build
 *   6. cloud E2E        — full backend journey vs wrangler dev (scripts/e2e.mjs)
 *   7. cloud UI E2E     — SSR dashboard journey vs wrangler dev (scripts/e2e-ui.mjs)
 *   8. cloud graph E2E  — Graph.svelte on the bench harness in headless Chrome
 *                         (scripts/e2e-graph.mjs)
 *
 * Any failing step exits non-zero and prints a summary. Steps run fail-fast:
 * later steps are reported as "skipped". Neighbouring steps that share nothing
 * they write run at the same time (`parallel` in scripts/gate-steps.mjs); each
 * prints its output whole when it ends, and a failure lets the others finish.
 *
 * Step-count floor: each E2E suite's "N passed" line is read from its output
 * and checked against scripts/e2e-baseline.json. A suite that passes with
 * fewer steps than its recorded minimum FAILS the gate — a silently skipped
 * section (a missing browser tool, an early return) can't report green. When
 * you add steps, raise the minimum in the same commit.
 *
 * `--scope marketing` runs the marketing-only subset (check, build,
 * check-build) — used by apps/marketing's predeploy hook.
 *
 * `--group <static|unit|e2e|graph>` runs one slice of the gate. CI
 * (.github/workflows/ci.yml) runs every group as its own parallel job, so it
 * still runs every step; the steps and groups live in scripts/gate-steps.mjs.
 *
 * E2E prerequisites are handled here and inside the e2e scripts themselves:
 * both apply D1 migrations to a scratch --persist-to dir and boot their own
 * `wrangler dev --local`. If apps/cloud/.dev.vars is missing, a minimal one
 * is written (BETTER_AUTH_SECRET only — deliberately NO BETTER_AUTH_URL line,
 * so Better Auth infers the base URL from the wrangler-dev origin). An
 * existing .dev.vars is left untouched.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { requireNode } from "./require-node.mjs";
import { requireAgentBrowser } from "./e2e-preflight.mjs";
import { checkCount } from "./gate-count.mjs";
import { batches, GROUPS, selectSteps } from "./gate-steps.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cloudDir = path.join(root, "apps", "cloud");
const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const scope = flag("--scope") ?? "all";
/** `--group <name>`: one slice of the gate (scripts/gate-steps.mjs GROUPS); CI runs each as its own job. */
const group = flag("--group");

/** Minimum passed-step counts per E2E suite (see the header). */
const BASELINE = JSON.parse(readFileSync(path.join(root, "scripts", "e2e-baseline.json"), "utf8"));

function ensureDevVars() {
  const devVars = path.join(cloudDir, ".dev.vars");
  if (existsSync(devVars)) return "existing apps/cloud/.dev.vars left untouched";
  // Minimal E2E-safe vars: a secret, and deliberately NO BETTER_AUTH_URL —
  // Better Auth then infers the base URL from each request's origin, which
  // is what the ephemeral wrangler-dev ports need.
  writeFileSync(
    devVars,
    "# Written by scripts/test-all.mjs (gate run) — see .dev.vars.example.\n" +
      "BETTER_AUTH_SECRET=dev-insecure-secret-change-me\n",
  );
  return "wrote minimal apps/cloud/.dev.vars (BETTER_AUTH_SECRET only)";
}

function fmt(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

let steps;
try {
  steps = selectSteps(scope, group);
} catch (err) {
  console.error(`test:all: ${err.message}`);
  process.exit(2);
}
// Stop now with a clear message on an older Node, rather than minutes in.
requireNode("test:all");
// The UI E2E's browser, checked (and its Chrome fetched, once per box) before
// minutes of build. The gate never skips it: E2E_UI_ALLOW_SKIP doesn't apply.
if (steps.some((s) => s.browser)) requireAgentBrowser("test:all (cloud UI/graph E2E)", { skippable: false });
const label = group ? `scope: ${scope}, group: ${group}` : `scope: ${scope}`;
console.log(`== Brainz test:all gate (${label}) — ${steps.length} steps ==\n`);
if (scope !== "marketing") console.log(`-- ${ensureDevVars()}\n`);

/**
 * Runs one step. A counted step's output is teed (streamed through and kept)
 * so its passed-step count can be read; the rest inherit stdio. With `hold`
 * (it runs beside other steps) nothing is streamed: all of it is in `held`.
 * @returns {Promise<{code: number | null, output: string, held: Buffer[]}>}
 */
function runStep(step, hold) {
  return new Promise((resolve) => {
    const held = [];
    const child = spawn(step.cmd, step.args, {
      cwd: step.cwd ?? root,
      stdio: hold ? ["ignore", "pipe", "pipe"] : step.count ? ["inherit", "pipe", "pipe"] : "inherit",
      env: { ...process.env, ...(step.env ?? {}) },
    });
    let output = "";
    if (hold || step.count) {
      child.stdout.on("data", (d) => {
        if (hold) held.push(d);
        else process.stdout.write(d);
        if (step.count) output += d;
      });
      child.stderr.on("data", (d) => (hold ? held.push(d) : process.stderr.write(d)));
    }
    child.on("error", (err) => {
      console.error(`${step.cmd}: ${err.message}`);
      resolve({ code: 1, output, held });
    });
    child.on("close", (code) => resolve({ code, output, held }));
  });
}

const results = [];
let failedStep = null;

/** Runs a step, checks its count and prints its result's header (and held output). */
async function gateStep(step, hold) {
  if (!hold) console.log(`\n──── ${step.name} ────`);
  const startedAt = Date.now();
  const res = await runStep(step, hold);
  const ms = Date.now() - startedAt;
  if (hold) {
    console.log(`\n──── ${step.name} ────`);
    process.stdout.write(Buffer.concat(res.held));
  }
  let ok = res.code === 0;
  let note = "";
  if (ok && step.count) {
    const { steps: n, problem } = checkCount(step.count, res.output, BASELINE);
    note = n === null ? "" : `${n} steps, min ${BASELINE[step.count.key].min}`;
    if (problem) {
      ok = false;
      note = problem;
      console.error(`\n✗ ${step.name}: ${problem}`);
    }
  }
  if (!ok) failedStep ??= step.name;
  return { name: step.name, status: ok ? "pass" : "FAIL", ms, note };
}

for (const batch of batches(steps)) {
  if (failedStep) {
    results.push(...batch.map((step) => ({ name: step.name, status: "skipped", ms: 0 })));
    continue;
  }
  const hold = batch.length > 1;
  if (hold) console.log(`\n──── at the same time: ${batch.map((s) => s.name).join("; ")} ────`);
  results.push(...(await Promise.all(batch.map((step) => gateStep(step, hold)))));
}

console.log("\n== test:all summary ==");
for (const r of results) {
  const mark = r.status === "pass" ? "✓" : r.status === "FAIL" ? "✗" : "-";
  const extra = [r.ms ? fmt(r.ms) : "", r.note].filter(Boolean).join("; ");
  console.log(`  ${mark} ${r.status.padEnd(7)} ${r.name}${extra ? ` (${extra})` : ""}`);
}

if (failedStep) {
  console.error(`\ntest:all FAILED at: ${failedStep}`);
  console.error("Deploys are blocked until the gate is green.");
  process.exit(1);
}
console.log(group
  ? `\ntest:all --group ${group} PASSED (the gate is green only when every group is: ${Object.keys(GROUPS).join(", ")}).`
  : "\ntest:all PASSED — safe to deploy.");
