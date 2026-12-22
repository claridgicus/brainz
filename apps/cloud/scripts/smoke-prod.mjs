#!/usr/bin/env node
/**
 * Production smoke check: run by .github/workflows/deploy.yml after every
 * deploy, and by hand with `node apps/cloud/scripts/smoke-prod.mjs`.
 *
 * Checks (each retried, because a fresh Worker version takes a few seconds to
 * reach every edge):
 *   - cloud `/` and `/login` answer 200
 *   - marketing `/changelog` answers 200
 *   - cloud `/mcp` answers an `initialize` without credentials with the 401
 *     OAuth challenge (what makes clients sign in, see mcp-endpoint.ts)
 *   - cloud `/mcp/agent` completes an MCP `initialize` handshake (public) and
 *     names itself `brainz-cloud-public`
 *   - with --cloud-version: every cloud check also requires the response's
 *     `x-brainz-version` header (src/lib/server/version-header.ts) to be that
 *     version, so a previous version still answering at an edge never passes
 *   - with --marketing-sha: marketing `/version.json` (written by its build)
 *     must name that commit
 *
 * Exits 0 when every check passes, 1 otherwise. On GitHub Actions each failure
 * becomes an `::error::` annotation and the results table goes to the step
 * summary.
 *
 * Flags: --cloud <origin> --marketing <origin> (defaults: production),
 * --only cloud|marketing (one app's checks, so deploy.yml rolls back only the
 * app that failed), --cloud-version <id>, --marketing-sha <sha>,
 * --attempts <n> (default 6), --delay-ms <ms> (default 5000).
 */
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULTS = {
  cloud: "https://brainz.brownmatter.ai",
  marketing: "https://brownmatter.ai",
  attempts: 6,
  delayMs: 5000,
};

const MCP_INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "brainz-deploy-smoke", version: "1" },
  },
};

/**
 * Pull the JSON-RPC message out of an MCP Streamable HTTP response body, which
 * is either plain JSON or an SSE stream (`event: message` / `data: {…}`).
 * Returns null when no JSON-RPC message can be found.
 */
export function parseMcpBody(contentType, body) {
  if ((contentType ?? "").includes("text/event-stream")) {
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const msg = JSON.parse(line.slice(5).trim());
        if (msg && msg.jsonrpc === "2.0") return msg;
      } catch {
        // not JSON: keep looking
      }
    }
    return null;
  }
  try {
    const msg = JSON.parse(body);
    return msg && msg.jsonrpc === "2.0" ? msg : null;
  } catch {
    return null;
  }
}

/** The header the cloud Worker names its version in (src/lib/server/version-header.ts). */
export const VERSION_HEADER = "x-brainz-version";

/**
 * Throws unless the cloud response came from `expected` (no expectation: passes).
 * Returns a note for the result's detail.
 */
function checkVersion(res, expected) {
  if (!expected) return "";
  const got = res.headers.get(VERSION_HEADER);
  if (got !== expected) throw new Error(`served by version ${got ?? "(no header)"}, expected ${expected}`);
  return `, version ${got}`;
}

/** The checks to run against a cloud and a marketing origin; each names its `app`. */
export function buildChecks({ cloud, marketing, only, cloudVersion, marketingSha }) {
  const status200 = (app, name, url) => ({
    app,
    name,
    url,
    async run(fetchImpl) {
      const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel();
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      return `HTTP ${res.status}${app === "cloud" ? checkVersion(res, cloudVersion) : ""}`;
    },
  });
  const initialize = (fetchImpl, url) =>
    fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(MCP_INITIALIZE),
      signal: AbortSignal.timeout(15_000),
    });
  const checks = [
    status200("cloud", "cloud /", `${cloud}/`),
    status200("cloud", "cloud /login", `${cloud}/login`),
    status200("marketing", "marketing /changelog", `${marketing}/changelog`),
    {
      app: "cloud",
      name: "cloud /mcp sign-in challenge",
      url: `${cloud}/mcp`,
      async run(fetchImpl) {
        const res = await initialize(fetchImpl, `${cloud}/mcp`);
        await res.body?.cancel();
        if (res.status !== 401) throw new Error(`HTTP ${res.status}, expected the 401 sign-in challenge`);
        const challenge = res.headers.get("www-authenticate") ?? "";
        const metadata = `resource_metadata="${cloud}/.well-known/oauth-protected-resource/mcp"`;
        if (!challenge.startsWith("Bearer ") || !challenge.includes(metadata)) {
          throw new Error(`unexpected challenge ${challenge || "(no www-authenticate header)"}`);
        }
        return `HTTP 401 OAuth challenge${checkVersion(res, cloudVersion)}`;
      },
    },
    {
      app: "cloud",
      name: "cloud /mcp/agent initialize",
      url: `${cloud}/mcp/agent`,
      async run(fetchImpl) {
        const res = await initialize(fetchImpl, `${cloud}/mcp/agent`);
        const body = await res.text();
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const msg = parseMcpBody(res.headers.get("content-type"), body);
        if (!msg) throw new Error("no JSON-RPC message in the response");
        if (msg.error) throw new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
        const info = msg.result?.serverInfo;
        if (info?.name !== "brainz-cloud-public") {
          throw new Error(`unexpected serverInfo ${JSON.stringify(info)}`);
        }
        const version = checkVersion(res, cloudVersion);
        return `${info.name} ${info.version}, protocol ${msg.result.protocolVersion}${version}`;
      },
    },
  ];
  if (marketingSha) {
    checks.push({
      app: "marketing",
      name: "marketing build",
      url: `${marketing}/version.json`,
      async run(fetchImpl) {
        const url = `${marketing}/version.json`;
        const res = await fetchImpl(url, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) {
          await res.body?.cancel();
          throw new Error(`HTTP ${res.status}`);
        }
        const sha = (await res.json().catch(() => null))?.sha;
        if (sha !== marketingSha) throw new Error(`serving build ${sha ?? "(unknown)"}, expected ${marketingSha}`);
        return `build ${sha.slice(0, 12)}`;
      },
    });
  }
  return only ? checks.filter((c) => c.app === only) : checks;
}

/** Run one check, retrying until it passes or attempts run out. */
export async function runCheck(check, { fetchImpl = fetch, attempts, delayMs, sleep = defaultSleep }) {
  let lastError = "not run";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const detail = await check.run(fetchImpl);
      return { name: check.name, url: check.url, ok: true, attempts: attempt, detail };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < attempts) await sleep(delayMs);
    }
  }
  return { name: check.name, url: check.url, ok: false, attempts, detail: lastError };
}

/** Run every check (in parallel) and return the results in check order. */
export async function smoke(options) {
  const opts = { ...DEFAULTS, ...options };
  return Promise.all(buildChecks(opts).map((c) => runCheck(c, opts)));
}

/** Markdown table for the GitHub step summary. */
export function summaryMarkdown(results) {
  const rows = results.map(
    (r) => `| ${r.ok ? "✅" : "❌"} | ${r.name} | ${r.url} | ${r.detail.replaceAll("|", "\\|")} | ${r.attempts} |`,
  );
  return ["### Production smoke check", "", "| | Check | URL | Result | Attempts |", "|---|---|---|---|---|", ...rows, ""].join(
    "\n",
  );
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    if (flag === "--cloud") opts.cloud = value.replace(/\/+$/, "");
    else if (flag === "--marketing") opts.marketing = value.replace(/\/+$/, "");
    else if (flag === "--only") {
      if (value !== "cloud" && value !== "marketing") throw new Error("--only must be cloud or marketing");
      opts.only = value;
    } else if (flag === "--cloud-version") opts.cloudVersion = value;
    else if (flag === "--marketing-sha") opts.marketingSha = value;
    else if (flag === "--attempts") opts.attempts = Number(value);
    else if (flag === "--delay-ms") opts.delayMs = Number(value);
    else throw new Error(`unknown flag ${flag}`);
    i++;
  }
  return opts;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const results = await smoke(parseArgs(process.argv.slice(2)));
  if (results.length === 0) {
    console.error("smoke-prod: no checks selected");
    process.exit(2);
  }
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name} (${r.url}): ${r.detail} [${r.attempts} attempt(s)]`);
    if (!r.ok && process.env.GITHUB_ACTIONS) console.log(`::error title=Smoke check failed::${r.name}: ${r.detail}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(results));
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
