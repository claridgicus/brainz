/**
 * Wrangler (dev, d1 migrations, deploy) refuses to start below Node 22, and
 * says so in a line that is easy to miss in a long gate log. Scripts that
 * boot wrangler call this first so a run on an older Node stops at once and
 * explains itself. The published packages (engine, contracts, core,
 * mcp-server, cli) still support Node 20; only apps/cloud needs 22.
 */
export const WRANGLER_MIN_NODE_MAJOR = 22;

/** Exits with a clear message when this Node is too old for wrangler. */
export function requireWranglerNode(what) {
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= WRANGLER_MIN_NODE_MAJOR) return;
  console.error(
    `${what} needs Node >= ${WRANGLER_MIN_NODE_MAJOR} (wrangler requires it); ` +
      `this is Node ${process.versions.node}. Switch Node (e.g. \`nvm use 22\`) and re-run.`,
  );
  process.exit(1);
}
