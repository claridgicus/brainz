/**
 * The harness both cloud E2E journeys run on (`e2e.mjs`, `e2e-ui.mjs`): step
 * counting, HTTP helpers, MCP clients, wrangler dev on a scratch state dir,
 * and capture of the emails it "sends".
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

export const appDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const MAGIC_RE = /\/api\/auth\/magic-link\/verify\?[^\s"'<>)]+/;
const CLAIM_RE = /https?:\/\/[^\s"'<>)]*\/claim\/[0-9a-f]{64}|\/claim\/[0-9a-f]{64}/;
const INVITE_RE = /https?:\/\/[^\s"'<>)]*\/invite\/[0-9a-f]{64}|\/invite\/[0-9a-f]{64}/;

/**
 * `inspectorPort` must differ between journeys run at the same time;
 * `stateDir` is the scratch `--persist-to` dir (wiped by resetState);
 * `vars` are extra `wrangler dev --var` values.
 */
export function createHarness({ port, inspectorPort, stateDir, vars = [] }) {
  const BASE = `http://127.0.0.1:${port}`;
  const counts = { passed: 0, failed: 0 };

  function step(name, ok, detail = "") {
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
    if (ok) counts.passed++;
    else {
      counts.failed++;
      process.exitCode = 1;
    }
  }

  // ------------------------------------------------------------- http utils

  /** The primary user's cookies; pass `jar: <Map>` to act as another browser. */
  const jar = new Map();

  function storeCookies(res, target = jar) {
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) target.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  const cookieHeader = (target = jar) => [...target.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

  async function api(method, pathName, { body, cookie = true, bearer, jar: cookieJar = jar, headers: extra = {} } = {}) {
    // Node's fetch (undici) would otherwise send `Origin: null`, which Better
    // Auth rejects; send a real browser-like Origin instead.
    const headers = { origin: BASE, ...extra };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (cookie && cookieJar.size > 0) headers.cookie = cookieHeader(cookieJar);
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const res = await fetch(`${BASE}${pathName}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    storeCookies(res, cookieJar);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON */
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  /** GET a page (no redirect following) and return { status, location, html }. */
  async function page(pathName, { cookie = true } = {}) {
    const headers = {};
    if (cookie && jar.size > 0) headers.cookie = cookieHeader();
    const res = await fetch(`${BASE}${pathName}`, { headers, redirect: "manual" });
    storeCookies(res);
    return { status: res.status, location: res.headers.get("location"), html: await res.text() };
  }

  /**
   * Submit a page's form action the way a plain browser does. `accept:
   * text/html` gets real 303s and 400s; without it SvelteKit answers with the
   * JSON ActionResult envelope instead. No cookies unless a `jar` is given.
   */
  function postForm(pathName, { form = "", jar: cookieJar, origin = BASE } = {}) {
    const headers = { origin, accept: "text/html", "content-type": "application/x-www-form-urlencoded" };
    if (cookieJar) headers.cookie = cookieHeader(cookieJar);
    return fetch(`${BASE}${pathName}`, { method: "POST", redirect: "manual", headers, body: form.toString() });
  }

  // -------------------------------------------------------------------- mcp

  /** One raw JSON-RPC POST to /mcp. */
  const rpc = (body, headers = {}) =>
    fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });

  /** A raw `initialize` on /mcp with `bearer`, for the checks on its status. */
  const mcpInit = (bearer, headers = {}) =>
    rpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } },
      { authorization: `Bearer ${bearer}`, ...headers },
    );

  /** A connected MCP client; no `bearer` connects without credentials. */
  async function connectMcp(name, { bearer, path: mcpPath = "/mcp", onListChanged } = {}) {
    const client = new Client({ name, version: "0.0.0" });
    if (onListChanged) client.setNotificationHandler(ToolListChangedNotificationSchema, onListChanged);
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`${BASE}${mcpPath}`),
        bearer ? { requestInit: { headers: { authorization: `Bearer ${bearer}` } } } : undefined,
      ),
    );
    return client;
  }

  // --------------------------------------------------------------- wrangler

  function run(cmd, args) {
    const res = spawnSync(cmd, args, { cwd: appDir, encoding: "utf8" });
    if (res.status !== 0) {
      console.error(res.stdout, res.stderr);
      throw new Error(`${cmd} ${args.join(" ")} failed (${res.status})`);
    }
    return res;
  }

  /** Wipe the scratch state dir and apply the D1 migrations to it. */
  function resetState() {
    rmSync(stateDir, { recursive: true, force: true });
    console.log("-- applying D1 migrations to scratch state…");
    run("npx", ["wrangler", "d1", "migrations", "apply", "brainz", "--local", "--persist-to", stateDir]);
  }

  let output = "";
  let running = null;

  function killGroup(proc, signal) {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      proc.kill(signal);
    }
  }

  function startDev() {
    console.log(`-- starting wrangler dev on :${port}…`);
    // --local: remote bindings (Workers AI) disabled so no Cloudflare login is
    // needed; the vault degrades to keyword-only search.
    // detached → own process group, so stopDev can kill wrangler AND its
    // workerd child (a SIGKILLed wrangler otherwise orphans workerd on the
    // port, and the next instance silently loses the race for it).
    const proc = spawn(
      "npx",
      [
        "wrangler", "dev", "--local", "--port", String(port), "--inspector-port", String(inspectorPort), "--persist-to", stateDir, "--show-interactive-dev-session=false",
        ...vars.flatMap((v) => ["--var", v]),
      ],
      { cwd: appDir, stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    proc.stdout.on("data", (d) => (output += d));
    proc.stderr.on("data", (d) => (output += d));
    running = proc;
    return proc;
  }

  // Its own process group means Ctrl-C no longer reaches wrangler by itself.
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    process.once(signal, () => {
      if (running) killGroup(running, "SIGTERM");
      process.exit(code);
    });
  }

  // Stop wrangler dev and WAIT until the port actually closes (graceful
  // SIGTERM first — wrangler tears workerd down itself — then a group
  // SIGKILL as a last resort).
  async function stopDev(proc) {
    running = null;
    killGroup(proc, "SIGTERM");
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        await fetch(`${BASE}/`, { redirect: "manual" });
      } catch {
        return; // connection refused — port is free
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    killGroup(proc, "SIGKILL");
    await new Promise((r) => setTimeout(r, 1000));
  }

  async function waitForReady(proc) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`wrangler dev exited early (${proc.exitCode})`);
      try {
        const res = await fetch(`${BASE}/`, { redirect: "manual" });
        if (res.status < 500) return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("wrangler dev did not become ready within 60s");
  }

  // ------------------------------------------------------------------ email

  /** Everything wrangler dev has printed so far; its length marks a moment. */
  const devLog = () => output;

  // The URL matching `urlRe` in the email to `email` sent after `marker`, or
  // null after 8s. Two mailer paths appear in `wrangler dev`:
  //   - DevMailer (no binding): logs "[DevMailer] <subject> <email>…: <url>"
  //   - MailChannelsMailer (miniflare stubs the send_email binding): miniflare
  //     logs "send_email binding called with the following message:" and then
  //     the path of a .eml file holding the full raw MIME. We read that file,
  //     match it to THIS recipient, and pull the URL out of the body (soft QP
  //     line breaks unfolded).
  // `want` (optional) skips a captured URL that doesn't contain it: wrangler
  // can log an earlier send to the same address after `marker`, so a resend
  // check waits for the email carrying the new token, not the first one seen.
  async function captureEmailed(email, marker, { subject, urlRe, want = "" }) {
    const escEmail = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const devRe = new RegExp(`\\[DevMailer\\] ${subject} ${escEmail}(?: to .*)?: (\\S+)`, "g");
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const slice = output.slice(marker);
      const dev = [...slice.matchAll(devRe)].map((m) => m[1]).find((url) => url.includes(want));
      if (dev) return dev;
      for (const block of slice.split("send_email binding called")) {
        const fileMatch = block.match(/(\S+\.eml)/);
        if (!fileMatch) continue;
        try {
          const contents = readFileSync(fileMatch[1], "utf8").replace(/=\r?\n/g, "");
          if (!contents.includes(email)) continue;
          const url = contents.match(urlRe)?.[0];
          if (url?.includes(want)) return url.startsWith("http") ? url : `${BASE}${url}`;
        } catch {
          /* file not flushed yet — retry */
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }

  const captureLink = (email, marker) => captureEmailed(email, marker, { subject: "magic link for", urlRe: MAGIC_RE });
  const captureClaimLink = (email, marker) => captureEmailed(email, marker, { subject: "claim approval for", urlRe: CLAIM_RE });
  const captureInviteLink = (email, marker, want) => captureEmailed(email, marker, { subject: "invite for", urlRe: INVITE_RE, want });

  /** Request a magic link for `email`: the response + a devLog marker. */
  async function requestMagicLink(email, headers = {}) {
    const marker = output.length;
    const res = await fetch(`${BASE}/api/auth/sign-in/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, ...headers },
      body: JSON.stringify({ email, callbackURL: "/dashboard" }),
    });
    return { res, marker };
  }

  /** Open an emailed (or redirected-to) sign-in URL on this server as `targetJar`. */
  async function followLink(url, targetJar = jar) {
    const u = new URL(url, BASE);
    const res = await fetch(`${BASE}${u.pathname}${u.search}`, { redirect: "manual", headers: { origin: BASE } });
    storeCookies(res, targetJar);
    return res;
  }

  // Establish a fresh session for `email` in `targetJar`: request a magic link,
  // capture it from the mailer, follow it. The only way to create a user now
  // that email+password sign-up is gone.
  async function signInViaMagicLink(email, targetJar, headers = {}) {
    const { res, marker } = await requestMagicLink(email, headers);
    if (res.status !== 200) return { ok: false, status: res.status, reason: "request", url: null };
    const url = await captureLink(email, marker);
    if (!url) return { ok: false, status: res.status, reason: "capture", url: null };
    await followLink(url, targetJar);
    return { ok: targetJar.size > 0, status: res.status, reason: "", url };
  }

  return {
    BASE, counts, step,
    jar, cookieHeader, api, page, postForm,
    rpc, mcpInit, connectMcp,
    run, resetState, startDev, stopDev, waitForReady, devLog,
    requestMagicLink, captureLink, captureClaimLink, captureInviteLink, followLink, signInViaMagicLink,
  };
}
