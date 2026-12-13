/**
 * E2E preflight helpers, shared by the cloud E2E scripts and test-all.
 *
 * - `requireTool()`: a missing browser tool FAILS the run with an actionable
 *   message. Only `E2E_UI_ALLOW_SKIP=1` turns that into a loud skip, for a
 *   local run that knowingly can't drive a browser. CI never sets it, and
 *   test-all's step-count floor (scripts/e2e-baseline.json) fails a skipped
 *   run anyway.
 * - `pickPort()`: the default port when it is free, else the next free one,
 *   so an unrelated process holding :8788 or :8791 doesn't need a manual
 *   override.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";

/** The pinned agent-browser release the UI E2E is tested with (TESTING.md). */
export const AGENT_BROWSER_VERSION = "0.38.1";

export const AGENT_BROWSER_INSTALL =
  `npm install -g agent-browser@${AGENT_BROWSER_VERSION} && agent-browser install` +
  " (run under the repo's Node: `nvm use` first; see TESTING.md)";

export const allowSkip = () => process.env.E2E_UI_ALLOW_SKIP === "1";

/** True when `agent-browser` runs from PATH under this Node. */
export function agentBrowserOnPath() {
  return spawnSync("agent-browser", ["--version"], { encoding: "utf8" }).status === 0;
}

/**
 * Checks a tool a suite needs. Returns true when it's there. When it's
 * missing: returns false after a loud warning if E2E_UI_ALLOW_SKIP=1, else
 * prints why and how to fix it and exits 1.
 */
export function requireTool({ what, found, missing, fix }) {
  if (found) return true;
  const why = `${what}: ${missing} (node ${process.versions.node}).`;
  if (allowSkip()) {
    console.warn(`!! ${why} E2E_UI_ALLOW_SKIP=1 is set, so its browser checks are SKIPPED — this run proves less than the gate.`);
    return false;
  }
  console.error(`${why}\nInstall: ${fix}\nTo skip the browser checks knowingly on a local run, set E2E_UI_ALLOW_SKIP=1 (never in CI).`);
  process.exit(1);
}

/** Exits 1 (or warns, under E2E_UI_ALLOW_SKIP=1) when agent-browser is missing. */
export function requireAgentBrowser(what) {
  return requireTool({
    what,
    found: agentBrowserOnPath(),
    missing: "agent-browser not found on PATH",
    fix: AGENT_BROWSER_INSTALL,
  });
}

/** Resolves true when nothing listens on host:port. */
function portFree(port, host) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", (err) => {
      // No IPv6 loopback on this box: that host can't clash.
      resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT");
    });
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * The first port from `preferred` up (at most `span` tries) that is free on
 * both loopbacks. Prints the choice. Throws when none is.
 */
export async function pickPort(preferred, { label = "E2E", span = 50 } = {}) {
  for (let port = preferred; port < preferred + span; port++) {
    if ((await portFree(port, "127.0.0.1")) && (await portFree(port, "::1"))) {
      console.log(
        port === preferred ? `-- ${label}: using port ${port}` : `-- ${label}: port ${preferred} is busy, using ${port}`,
      );
      return port;
    }
  }
  throw new Error(`${label}: no free port in ${preferred}-${preferred + span - 1}`);
}
