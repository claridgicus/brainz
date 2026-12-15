// node --test (npm run test:scripts): the Node-version guard the gate and E2E
// scripts call first.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MIN_NODE_MAJOR, requireNode } from "./require-node.mjs";

/** Runs requireNode on `version` and records what it did. */
function run(version) {
  const calls = { exit: [], log: [] };
  requireNode("the gate", { version, exit: (code) => calls.exit.push(code), log: (msg) => calls.log.push(msg) });
  return calls;
}

test("the floor is the major in the root .nvmrc", () => {
  const nvmrc = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim().replace(/^v/, "");
  assert.equal(MIN_NODE_MAJOR, Number(nvmrc.split(".")[0]));
});

test("a Node older than .nvmrc exits 1 and says why and how to fix it", () => {
  const calls = run(`${MIN_NODE_MAJOR - 4}.11.0`);
  assert.deepEqual(calls.exit, [1]);
  assert.equal(calls.log.length, 1);
  assert.match(calls.log[0], new RegExp(`the gate needs Node >= ${MIN_NODE_MAJOR}`));
  assert.match(calls.log[0], new RegExp(`this is Node ${MIN_NODE_MAJOR - 4}\\.11\\.0`));
  assert.match(calls.log[0], /nvm use/);
});

test("the .nvmrc major and anything newer pass silently", () => {
  for (const version of [`${MIN_NODE_MAJOR}.0.0`, `${MIN_NODE_MAJOR}.3.1`, `${MIN_NODE_MAJOR + 1}.0.0`]) {
    assert.deepEqual(run(version), { exit: [], log: [] }, version);
  }
});
