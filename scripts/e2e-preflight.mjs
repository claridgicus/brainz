/**
 * E2E preflight helpers, shared by the cloud E2E scripts and test-all.
 *
 * - `requireAgentBrowser()`: agent-browser comes from the repo (an apps/cloud
 *   devDependency, so `npm ci` provides it under any Node, on any box), with
 *   PATH as the fallback. Its Chrome is probed with a real headless launch;
 *   when there is none, `agent-browser install` fetches one into
 *   ~/.agent-browser/browsers, once per box.
 * - `requireTool()`: a missing browser tool FAILS the run with an actionable
 *   message. Only `E2E_UI_ALLOW_SKIP=1` turns that into a loud skip, for a
 *   local run that knowingly can't drive a browser. CI never sets it, and
 *   test-all's step-count floor (scripts/e2e-baseline.json) fails a skipped
 *   run anyway.
 * - `pickPort()`: the default port when it is free, else the next free one,
 *   so an unrelated process holding :8788 or :8791 doesn't need a manual
 *   override. The port is also claimed with a lock file (released when the
 *   process exits), so two runs on one box that start together never pick
 *   the same port in the gap before their wrangler binds it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

export const AGENT_BROWSER_INSTALL =
  "`npm install` at the repo root (agent-browser is an apps/cloud devDependency), " +
  "then `npx agent-browser install` for its Chrome; see TESTING.md";

/**
 * Chrome's shared libraries on Amazon Linux 2023 / RHEL-likes (Debian/Ubuntu:
 * `npx agent-browser install --with-deps` installs them).
 */
const CHROME_LIBS_DNF =
  "sudo dnf install -y nss nspr atk at-spi2-atk at-spi2-core cups-libs libdrm libxkbcommon " +
  "libXcomposite libXdamage libXfixes libXrandr mesa-libgbm pango cairo alsa-lib libxshmfence";

export const allowSkip = () => process.env.E2E_UI_ALLOW_SKIP === "1";

/**
 * The agent-browser binary to run: the repo's own (apps/cloud or the hoisted
 * root node_modules/.bin), else whatever PATH has. Null when neither runs.
 */
export function agentBrowserBin() {
  const local = ["apps/cloud/node_modules/.bin/agent-browser", "node_modules/.bin/agent-browser"]
    .map((rel) => path.join(root, rel))
    .filter((p) => existsSync(p));
  for (const bin of [...local, "agent-browser"]) {
    if (spawnSync(bin, ["--version"], { encoding: "utf8" }).status === 0) return bin;
  }
  return null;
}

/** A real headless launch: "" when Chrome starts, else why it didn't. */
function launchProbe(bin) {
  const session = ["--session", "brainz-e2e-preflight"];
  const res = spawnSync(bin, [...session, "open", "about:blank"], { encoding: "utf8", timeout: 120_000 });
  spawnSync(bin, [...session, "close"], { encoding: "utf8", timeout: 30_000 });
  if (res.status === 0) return "";
  return (res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim().slice(0, 800);
}

/**
 * agent-browser plus a Chrome it can launch. Fetches Chrome with
 * `agent-browser install` when the first launch fails (one-time per box: it
 * lands in ~/.agent-browser/browsers). Returns { bin } or { problem, fix }.
 */
/** `agent-browser install`: fetch its Chrome into ~/.agent-browser/browsers. "" on success, else why not. */
export function installAgentBrowserChrome(bin) {
  console.log("-- running `agent-browser install` for a Chrome (one-time per box)…");
  const inst = spawnSync(bin, ["install"], { stdio: "inherit", timeout: 600_000 });
  return inst.status === 0 ? "" : `agent-browser install exited ${inst.status ?? inst.signal}`;
}

export function ensureAgentBrowser() {
  const bin = agentBrowserBin();
  if (!bin) return { problem: "agent-browser not found (repo node_modules or PATH)", fix: AGENT_BROWSER_INSTALL };
  if (!launchProbe(bin)) return { bin };
  console.log("-- agent-browser can't launch a browser yet");
  const why = installAgentBrowserChrome(bin) || launchProbe(bin);
  if (!why) return { bin };
  return {
    problem: `agent-browser (${bin}) can't launch Chrome: ${why}`,
    fix:
      "if Chrome is missing system libraries — Debian/Ubuntu: `npx agent-browser install --with-deps`; " +
      `Amazon Linux 2023 / RHEL: ${CHROME_LIBS_DNF}`,
  };
}

/**
 * Checks a tool a suite needs. Returns true when it's there. When it's
 * missing: returns false after a loud warning if E2E_UI_ALLOW_SKIP=1, else
 * prints why and how to fix it and exits 1.
 */
export function requireTool({ what, found, missing, fix, skippable = true }) {
  if (found) return true;
  const why = `${what}: ${missing} (node ${process.versions.node}).`;
  if (skippable && allowSkip()) {
    console.warn(`!! ${why} E2E_UI_ALLOW_SKIP=1 is set, so its browser checks are SKIPPED — this run proves less than the gate.`);
    return false;
  }
  console.error(
    `${why}\nFix: ${fix}` +
      (skippable ? "\nTo skip the browser checks knowingly on a local run, set E2E_UI_ALLOW_SKIP=1 (never in CI)." : ""),
  );
  process.exit(1);
}

/**
 * The agent-browser binary, with a Chrome it can launch. When there isn't
 * one: exits 1, or returns null under E2E_UI_ALLOW_SKIP=1 (unless
 * `{ skippable: false }`, as in the test:all gate).
 */
export function requireAgentBrowser(what, { skippable = true } = {}) {
  const res = ensureAgentBrowser();
  if (res.bin) return res.bin;
  requireTool({ what, found: false, missing: res.problem, fix: res.fix, skippable });
  return null;
}

/** Resolves true when nothing listens on host:port. */
export function portFree(port, host) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", (err) => {
      // No IPv6 loopback on this box: that host can't clash.
      resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT");
    });
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** True while `pid` is a live process (EPERM: alive, someone else's). */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Claim `port` for this process with a lock file in `lockDir`: the lock path,
 * or null when a live process already holds it. A lock left by a dead process
 * (killed before its exit handler ran) is taken over.
 */
export function claimPort(port, lockDir = tmpdir()) {
  const file = path.join(lockDir, `brainz-e2e-port-${port}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return file;
    } catch (err) {
      if (err.code !== "EEXIST") return null;
      let owner = NaN;
      try {
        owner = Number(readFileSync(file, "utf8"));
      } catch {
        /* removed meanwhile: try again */
      }
      if (owner === process.pid || (Number.isInteger(owner) && owner > 0 && alive(owner))) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/**
 * The first port from `preferred` up (at most `span` tries) that no other run
 * on this box has claimed and that is free on both loopbacks. The claim is
 * held until this process exits. Prints the choice. Throws when none is.
 */
export async function pickPort(preferred, { label = "E2E", span = 50, lockDir = tmpdir(), quiet = false } = {}) {
  for (let port = preferred; port < preferred + span; port++) {
    const lock = claimPort(port, lockDir);
    if (!lock) continue;
    if ((await portFree(port, "127.0.0.1")) && (await portFree(port, "::1"))) {
      process.once("exit", () => rmSync(lock, { force: true }));
      if (!quiet) {
        console.log(
          port === preferred ? `-- ${label}: using port ${port}` : `-- ${label}: port ${preferred} is busy, using ${port}`,
        );
      }
      return port;
    }
    rmSync(lock, { force: true });
  }
  throw new Error(`${label}: no free port in ${preferred}-${preferred + span - 1}`);
}
