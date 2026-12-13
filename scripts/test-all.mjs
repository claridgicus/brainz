#!/usr/bin/env node
/**
 * test-all — THE pre-deploy gate for the Brainz monorepo.
 *
 * `npm run test:all` (repo root) runs, in order:
 *   1. typecheck        — tsc/svelte-check across every workspace
 *   2. unit tests       — vitest for packages/*, apps/cloud and demos, node:test for integrations/
 *   3. svelte-check     — apps/cloud + apps/marketing `check` scripts
 *   4. build            — every workspace (cloud: vite build + DO patch)
 *   5. marketing check  — scripts/check-build.mjs over the fresh build
 *   6. cloud E2E        — full backend journey vs wrangler dev (scripts/e2e.mjs)
 *   7. cloud UI E2E     — SSR dashboard journey vs wrangler dev (scripts/e2e-ui.mjs)
 *   8. cloud graph E2E  — Graph.svelte on the bench harness in headless Chrome
 *                         (scripts/e2e-graph.mjs)
 *
 * Any failing step exits non-zero and prints a summary. Steps run fail-fast:
 * later steps are reported as "skipped".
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
import { AGENT_BROWSER_INSTALL, agentBrowserOnPath } from "./e2e-preflight.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cloudDir = path.join(root, "apps", "cloud");
const scope = process.argv.includes("--scope")
  ? process.argv[process.argv.indexOf("--scope") + 1]
  : "all";

/** Minimum passed-step counts per E2E suite (see the header). */
const BASELINE = JSON.parse(readFileSync(path.join(root, "scripts", "e2e-baseline.json"), "utf8"));

/**
 * @typedef {{key: string, pattern: RegExp}} StepCount  the suite's baseline
 *   key, and a regex whose first group is its passed-step count
 * @type {{name: string, cmd: string, args: string[], cwd?: string, env?: Record<string,string>, count?: StepCount}[]}
 */
const FULL_STEPS = [
  {
    name: "typecheck (all workspaces)",
    cmd: "npm",
    args: ["run", "typecheck", "--workspaces", "--if-present"],
  },
  {
    name: "unit tests (packages/* + apps/cloud + demos)",
    cmd: "npm",
    args: [
      "test",
      // Everything except brainz-marketing, whose `test` is a post-build
      // check — it runs as its own step after the build.
      "-w", "@brainz/engine",
      "-w", "@brainz/contracts",
      "-w", "@brainz/core",
      "-w", "@brainz/mcp-server",
      "-w", "@brainz/cli",
      "-w", "@brainz/web",
      "-w", "@brainz/cloud",
      "-w", "@brainz/demos",
    ],
  },
  {
    name: "integration tests (Claude Code plugin script)",
    cmd: "npm",
    args: ["run", "test:integrations"],
  },
  {
    // apps/cloud's svelte-check already ran in step 1 (its `typecheck` IS
    // `svelte-kit sync && svelte-check`); marketing's check only lives here.
    name: "svelte-check (apps/marketing; cloud's ran in typecheck)",
    cmd: "npm",
    args: ["run", "check", "-w", "brainz-marketing"],
  },
  {
    name: "build (all workspaces)",
    cmd: "npm",
    args: ["run", "build", "--workspaces", "--if-present"],
  },
  {
    name: "marketing check-build (post-build E2E-ish assertions)",
    cmd: "npm",
    args: ["test", "-w", "brainz-marketing"],
  },
  {
    name: "cloud backend E2E (wrangler dev journey)",
    cmd: "npm",
    args: ["run", "e2e", "-w", "@brainz/cloud"],
    count: { key: "cloud-backend-e2e", pattern: /== E2E summary: (\d+) passed, \d+ failed ==/ },
  },
  {
    name: "cloud UI E2E (SSR journey)",
    cmd: "node",
    args: ["scripts/e2e-ui.mjs"],
    cwd: cloudDir,
    // The build step above already produced .svelte-kit/cloudflare/_worker.js.
    env: { E2E_UI_SKIP_BUILD: "1" },
    count: { key: "cloud-ui-e2e", pattern: /== UI E2E: (\d+) passed, \d+ failed ==/ },
  },
  {
    // The real Graph.svelte over synthetic vaults in headless Chrome (bench
    // harness, no wrangler): clusters, LOD, bundling, ?focus= centring on a
    // clustered vault. Fails when no Chrome is found.
    name: "cloud graph E2E (bench harness)",
    cmd: "npm",
    args: ["run", "e2e:graph", "-w", "@brainz/cloud"],
    count: { key: "cloud-graph-e2e", pattern: /e2e-graph: (\d+) passed, \d+ failed/ },
  },
];

const MARKETING_STEPS = [
  {
    name: "marketing svelte-check",
    cmd: "npm",
    args: ["run", "check", "-w", "brainz-marketing"],
  },
  {
    name: "marketing build",
    cmd: "npm",
    args: ["run", "build", "-w", "brainz-marketing"],
  },
  {
    name: "marketing check-build",
    cmd: "npm",
    args: ["test", "-w", "brainz-marketing"],
  },
];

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

const steps = scope === "marketing" ? MARKETING_STEPS : FULL_STEPS;
// Stop now with a clear message on an older Node, rather than minutes in.
requireNode("test:all");
// The gate never skips the browser checks (E2E_UI_ALLOW_SKIP doesn't apply
// here): stop now rather than after the build.
if (scope !== "marketing" && !agentBrowserOnPath()) {
  console.error(
    `test:all needs agent-browser on PATH for the cloud UI E2E; it isn't (node ${process.versions.node}).\n` +
      `Install: ${AGENT_BROWSER_INSTALL}`,
  );
  process.exit(1);
}
console.log(`== Brainz test:all gate (scope: ${scope}) — ${steps.length} steps ==\n`);
if (scope !== "marketing") console.log(`-- ${ensureDevVars()}\n`);

/**
 * Runs one step. A counted step's output is teed (streamed through and kept)
 * so its passed-step count can be read; the rest inherit stdio.
 * @returns {Promise<{code: number | null, output: string}>}
 */
function runStep(step) {
  return new Promise((resolve) => {
    const child = spawn(step.cmd, step.args, {
      cwd: step.cwd ?? root,
      stdio: step.count ? ["inherit", "pipe", "pipe"] : "inherit",
      env: { ...process.env, ...(step.env ?? {}) },
    });
    let output = "";
    if (step.count) {
      child.stdout.on("data", (d) => {
        process.stdout.write(d);
        output += d;
      });
      child.stderr.on("data", (d) => process.stderr.write(d));
    }
    child.on("error", (err) => {
      console.error(`${step.cmd}: ${err.message}`);
      resolve({ code: 1, output });
    });
    child.on("close", (code) => resolve({ code, output }));
  });
}

/**
 * The step-count floor: `null` when the suite ran at least its recorded
 * minimum, else why not. The last matching line wins (the suite's summary).
 */
function checkCount(step, output) {
  const matches = [...output.matchAll(new RegExp(step.count.pattern, "g"))];
  const min = BASELINE[step.count.key]?.min;
  if (typeof min !== "number") return { steps: null, problem: `no minimum for "${step.count.key}" in scripts/e2e-baseline.json` };
  if (matches.length === 0) return { steps: null, problem: `no "N passed" summary line found (minimum ${min})` };
  const steps = Number(matches.at(-1)[1]);
  if (steps < min) {
    return {
      steps,
      problem: `${steps} steps passed, fewer than the recorded minimum ${min} — a section was skipped (scripts/e2e-baseline.json)`,
    };
  }
  return { steps, problem: null };
}

const results = [];
let failedStep = null;

for (const step of steps) {
  if (failedStep) {
    results.push({ name: step.name, status: "skipped", ms: 0 });
    continue;
  }
  console.log(`\n──── ${step.name} ────`);
  const startedAt = Date.now();
  const res = await runStep(step);
  const ms = Date.now() - startedAt;
  let ok = res.code === 0;
  let note = "";
  if (ok && step.count) {
    const { steps: n, problem } = checkCount(step, res.output);
    note = n === null ? "" : `${n} steps, min ${BASELINE[step.count.key].min}`;
    if (problem) {
      ok = false;
      note = problem;
      console.error(`\n✗ ${step.name}: ${problem}`);
    }
  }
  results.push({ name: step.name, status: ok ? "pass" : "FAIL", ms, note });
  if (!ok) failedStep = step.name;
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
console.log("\ntest:all PASSED — safe to deploy.");
