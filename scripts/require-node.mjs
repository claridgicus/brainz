/**
 * The repo runs on the Node major in the root `.nvmrc` (the current LTS;
 * every package's `engines` says the same, and CI's setup-node reads the
 * file). Gate and E2E scripts call this first so a run on an older Node stops
 * at once and explains itself, instead of failing deep inside wrangler or a
 * build step.
 */
import { readFileSync } from "node:fs";

const nvmrc = new URL("../.nvmrc", import.meta.url);

/** The required Node major, from the root .nvmrc. */
export const MIN_NODE_MAJOR = Number(readFileSync(nvmrc, "utf8").trim().replace(/^v/, "").split(".")[0]);

/**
 * Exits with a clear message when this Node is older than the repo's.
 * `version`, `exit` and `log` are seams for the test (scripts/require-node.test.mjs).
 */
export function requireNode(what, { version = process.versions.node, exit = process.exit, log = console.error } = {}) {
  const major = Number(version.split(".")[0]);
  if (major >= MIN_NODE_MAJOR) return;
  log(
    `${what} needs Node >= ${MIN_NODE_MAJOR} (the repo's .nvmrc); ` +
      `this is Node ${version}. Switch Node (e.g. \`nvm use\`) and re-run.`,
  );
  exit(1);
}
