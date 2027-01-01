// node --test (npm run test:scripts): the gate logic that decides whether
// test:all goes red: the step-count floor, the E2E port picker, and the
// groups CI splits the gate into.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { claimPort, pickPort, portFree } from "./e2e-preflight.mjs";
import { COUNTS, checkCount } from "./gate-count.mjs";
import { batches, FULL_STEPS, GROUPS, selectSteps } from "./gate-steps.mjs";

const BASELINE = JSON.parse(readFileSync(new URL("./e2e-baseline.json", import.meta.url), "utf8"));

test("checkCount reads each suite's real summary line", () => {
  // The exact lines apps/cloud/scripts/e2e*.mjs print: a drifting regex fails here.
  const lines = {
    backend: "\n== E2E summary: 9999 passed, 0 failed ==",
    ui: "\n== UI E2E: 9999 passed, 0 failed ==",
    graph: "\ne2e-graph: 9999 passed, 0 failed",
  };
  for (const [suite, line] of Object.entries(lines)) {
    const r = checkCount(COUNTS[suite], `noise\n${line}\n`, BASELINE);
    assert.equal(r.problem, null, suite);
    assert.equal(r.steps, 9999, suite);
  }
});

test("checkCount fails a suite that ran fewer steps than its minimum", () => {
  const r = checkCount(COUNTS.graph, "e2e-graph: 3 passed, 0 failed", { "cloud-graph-e2e": { min: 44 } });
  assert.equal(r.steps, 3);
  assert.match(r.problem, /fewer than the recorded minimum 44/);
});

test("checkCount uses the last summary line, not an earlier one", () => {
  const out = "e2e-graph: 100 passed, 0 failed\n...\ne2e-graph: 2 passed, 0 failed";
  assert.equal(checkCount(COUNTS.graph, out, { "cloud-graph-e2e": { min: 44 } }).steps, 2);
});

test("checkCount fails with no summary line or no recorded minimum", () => {
  assert.match(checkCount(COUNTS.ui, "crashed", BASELINE).problem, /no "N passed" summary line/);
  assert.match(checkCount({ key: "nope", pattern: /x (\d+)/ }, "x 9", BASELINE).problem, /no minimum for "nope"/);
});

const listen = (port) =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen({ port, host: "127.0.0.1" }, () => resolve(srv));
  });
const freePort = async () => {
  const srv = await listen(0);
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
};

test("portFree sees a listener", async () => {
  const port = await freePort();
  assert.equal(await portFree(port, "127.0.0.1"), true);
  const srv = await listen(port);
  try {
    assert.equal(await portFree(port, "127.0.0.1"), false);
  } finally {
    srv.close();
  }
});

test("pickPort skips a busy port", async () => {
  const lockDir = mkdtempSync(path.join(tmpdir(), "brainz-port-test-"));
  const port = await freePort();
  const srv = await listen(port);
  try {
    const got = await pickPort(port, { lockDir, quiet: true, span: 20 });
    assert.ok(got > port);
  } finally {
    srv.close();
  }
});

test("pickPort never hands two runs the same port before either binds it", async () => {
  const lockDir = mkdtempSync(path.join(tmpdir(), "brainz-port-test-"));
  const port = await freePort();
  const first = await pickPort(port, { lockDir, quiet: true, span: 20 });
  // Nothing listens on `first` yet (wrangler binds it much later), but it is claimed.
  const second = await pickPort(port, { lockDir, quiet: true, span: 20 });
  assert.equal(first, port);
  assert.notEqual(second, first);
});

test("claimPort refuses a port a live process holds and takes over a dead one's", () => {
  const lockDir = mkdtempSync(path.join(tmpdir(), "brainz-port-test-"));
  const file = path.join(lockDir, "brainz-e2e-port-9.lock");
  writeFileSync(file, String(process.ppid)); // a live process
  assert.equal(claimPort(9, lockDir), null);
  writeFileSync(file, "2147483646"); // no such pid
  assert.equal(claimPort(9, lockDir), file);
  assert.equal(readFileSync(file, "utf8"), String(process.pid));
});

test("the gate's groups cover every step of the full gate exactly once", () => {
  const grouped = Object.values(GROUPS).flatMap((g) => g.steps);
  assert.equal(grouped.length, FULL_STEPS.length, "a step is in two groups, or in none");
  assert.deepEqual(new Set(grouped), new Set(FULL_STEPS));
  for (const g of Object.values(GROUPS)) for (const p of g.prep) assert.ok(!FULL_STEPS.includes(p), `prep "${p.name}" is a gate step`);
});

test("CI's matrix runs every group of the gate", () => {
  // .github/workflows/ci.yml: `group: [static, unit, e2e, graph]`. A group left
  // out of the matrix would drop its steps from CI while the job still passes.
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const m = ci.match(/^\s*group:\s*\[([^\]]*)\]/m);
  assert.ok(m, "ci.yml has no `group: [...]` matrix line");
  const matrix = m[1].split(",").map((s) => s.trim()).filter(Boolean);
  assert.deepEqual([...matrix].sort(), Object.keys(GROUPS).sort());
});

test("batches: every step runs once, in order, and only marked neighbours share a batch", () => {
  for (const group of [null, ...Object.keys(GROUPS)]) {
    const steps = selectSteps("all", group);
    assert.deepEqual(batches(steps).flat(), steps);
  }
  const step = (name, parallel) => ({ name, cmd: "true", args: [], parallel });
  const names = (steps) => batches(steps).map((b) => b.map((s) => s.name).join("+"));
  assert.deepEqual(names([step("a"), step("b"), step("c", "x"), step("d", "x"), step("e", "y"), step("f"), step("g", "x")]), ["a", "b", "c+d", "e", "f", "g"]);
});

test("selectSteps: no group is the whole gate, a group is its prep then its steps", () => {
  assert.equal(selectSteps("all", null), FULL_STEPS);
  assert.deepEqual(selectSteps("all", "graph"), [...GROUPS.graph.prep, ...GROUPS.graph.steps]);
  assert.throws(() => selectSteps("all", "nope"), /unknown --group "nope"/);
  assert.throws(() => selectSteps("marketing", "unit"), /--group applies to the full gate/);
});
