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

/** Exits with a clear message when this Node is older than the repo's. */
export function requireNode(what) {
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= MIN_NODE_MAJOR) return;
  console.error(
    `${what} needs Node >= ${MIN_NODE_MAJOR} (the repo's .nvmrc); ` +
      `this is Node ${process.versions.node}. Switch Node (e.g. \`nvm use\`) and re-run.`,
  );
  process.exit(1);
}
