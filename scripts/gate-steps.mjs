/**
 * The steps of the test:all gate (scripts/test-all.mjs), and how CI splits
 * them into groups that run as parallel jobs (.github/workflows/ci.yml).
 *
 * `FULL_STEPS` is the whole gate, in order: what `npm run test:all` runs on a
 * dev box and in every `predeploy` hook. `GROUPS` cuts the same steps into
 * independent slices (`test:all --group <name>`); every step of FULL_STEPS is
 * in exactly one group, and CI's matrix runs every group, so CI still runs
 * the whole gate (scripts/gate.test.mjs holds both to that). A group may add
 * a `prep` step that FULL_STEPS doesn't need because an earlier step there
 * already did the work (the packages' `tsc -b` output, which typecheck emits).
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { COUNTS } from "./gate-count.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cloudDir = path.join(root, "apps", "cloud");

/**
 * @typedef {{key: string, pattern: RegExp}} StepCount  the suite's baseline
 *   key, and a regex whose first group is its passed-step count
 * @typedef {{name: string, cmd: string, args: string[], cwd?: string, env?: Record<string,string>, count?: StepCount, browser?: boolean, parallel?: string}} Step
 *   `browser`: the step drives Chrome (test:all checks for one first)
 *   `parallel`: neighbouring steps with the same key share nothing they write,
 *   and run at the same time (batches())
 */

/** @type {Step} */
const typecheck = {
  name: "typecheck (all workspaces)",
  cmd: "npm",
  args: ["run", "typecheck", "--workspaces", "--if-present"],
};

/** @type {Step} */
const coreUnit = {
  // On its own: core's git tests are half the unit time.
  name: "unit tests (packages/core)",
  cmd: "npm",
  args: ["test", "-w", "@brainz/core"],
  parallel: "unit",
};

/** @type {Step} */
const unit = {
  name: "unit tests (the other packages + apps/cloud + demos)",
  cmd: "npm",
  args: [
    "test",
    // Everything except brainz-marketing, whose `test` is a post-build
    // check — it runs as its own step after the build.
    "-w", "@brainz/engine",
    "-w", "@brainz/contracts",
    "-w", "@brainz/mcp-server",
    "-w", "@brainz/cli",
    "-w", "@brainz/web",
    "-w", "@brainz/cloud",
    "-w", "@brainz/demos",
  ],
  parallel: "unit",
};

/** @type {Step} */
const integrations = {
  name: "integration tests (Claude plugins)",
  cmd: "npm",
  args: ["run", "test:integrations"],
  parallel: "unit",
};

/** @type {Step} */
const gateScripts = {
  name: "gate script tests (scripts/*.test.mjs)",
  cmd: "npm",
  args: ["run", "test:scripts"],
};

/** @type {Step} */
const marketingCheck = {
  // apps/cloud's svelte-check already ran in typecheck (its `typecheck` IS
  // `svelte-kit sync && svelte-check`); marketing's check only lives here.
  name: "svelte-check (apps/marketing; cloud's ran in typecheck)",
  cmd: "npm",
  args: ["run", "check", "-w", "brainz-marketing"],
};

/** @type {Step} */
const build = {
  name: "build (all workspaces)",
  cmd: "npm",
  args: ["run", "build", "--workspaces", "--if-present"],
};

/** @type {Step} */
const marketingCheckBuild = {
  name: "marketing check-build (post-build E2E-ish assertions)",
  cmd: "npm",
  args: ["test", "-w", "brainz-marketing"],
};

/** @type {Step} */
const backendE2e = {
  name: "cloud backend E2E (wrangler dev journey)",
  cmd: "npm",
  args: ["run", "e2e", "-w", "@brainz/cloud"],
  count: COUNTS.backend,
  // Each E2E has its own ports, wrangler dev and state dir; both only read the build.
  parallel: "e2e",
};

/** @type {Step} */
const uiE2e = {
  name: "cloud UI E2E (SSR journey)",
  cmd: "node",
  args: ["scripts/e2e-ui.mjs"],
  cwd: cloudDir,
  // The build step before it already produced .svelte-kit/cloudflare/_worker.js.
  env: { E2E_UI_SKIP_BUILD: "1" },
  count: COUNTS.ui,
  parallel: "e2e",
  browser: true,
};

/** @type {Step} */
const graphE2e = {
  // The real Graph.svelte over synthetic vaults in headless Chrome (bench
  // harness, no wrangler): clusters, LOD, bundling, ?focus= centring on a
  // clustered vault. Fails when no Chrome is found.
  name: "cloud graph E2E (bench harness)",
  cmd: "npm",
  args: ["run", "e2e:graph", "-w", "@brainz/cloud"],
  count: COUNTS.graph,
  browser: true,
};

/**
 * Prep for a group that starts without typecheck: the packages' `tsc -b`
 * output (dist/), which the unit tests and the graph bench import. In the
 * full gate typecheck emits it, so FULL_STEPS has no such step.
 * @type {Step}
 */
const buildPackages = {
  name: "build packages (tsc -b: the dist/ this group imports)",
  cmd: "npm",
  args: ["run", "build", "-w", "@brainz/engine", "-w", "@brainz/contracts", "-w", "@brainz/core", "-w", "@brainz/mcp-server", "-w", "@brainz/cli"],
};

/** The whole gate, in order, fail-fast. */
export const FULL_STEPS = [
  typecheck,
  coreUnit,
  unit,
  integrations,
  gateScripts,
  marketingCheck,
  build,
  marketingCheckBuild,
  backendE2e,
  uiE2e,
  graphE2e,
];

/**
 * The gate cut into independent groups (CI runs one job per group, in
 * parallel). `prep` steps are extra work a group needs on a fresh checkout;
 * `steps` are FULL_STEPS entries, each in exactly one group.
 * @type {Record<string, {prep: Step[], steps: Step[]}>}
 */
export const GROUPS = {
  static: { prep: [], steps: [typecheck, marketingCheck] },
  unit: { prep: [buildPackages], steps: [coreUnit, unit, integrations, gateScripts] },
  e2e: { prep: [], steps: [build, marketingCheckBuild, backendE2e, uiE2e] },
  graph: { prep: [buildPackages], steps: [graphE2e] },
};

/** `test:all --scope marketing`: apps/marketing's predeploy subset. */
export const MARKETING_STEPS = [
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

/**
 * The steps one run executes: `group` null = the whole gate.
 * @param {string} scope  "all" | "marketing"
 * @param {string | null} group  a GROUPS key, or null
 * @returns {Step[]}
 */
export function selectSteps(scope, group) {
  if (scope === "marketing") {
    if (group) throw new Error("--group applies to the full gate, not --scope marketing");
    return MARKETING_STEPS;
  }
  if (!group) return FULL_STEPS;
  const g = GROUPS[group];
  if (!g) throw new Error(`unknown --group "${group}" (one of: ${Object.keys(GROUPS).join(", ")})`);
  return [...g.prep, ...g.steps];
}

/**
 * Cut steps into the batches test:all runs one after another: a batch is one
 * step, or neighbours that share a `parallel` key.
 * @param {Step[]} steps
 * @returns {Step[][]}
 */
export function batches(steps) {
  const out = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (last && step.parallel && last[0].parallel === step.parallel) last.push(step);
    else out.push([step]);
  }
  return out;
}
