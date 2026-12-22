import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs script, no type declarations
import { buildChecks, parseArgs, parseMcpBody, runCheck, smoke, summaryMarkdown } from "./smoke-prod.mjs";

const INIT_RESULT = {
  jsonrpc: "2.0",
  id: 1,
  result: { protocolVersion: "2025-06-18", serverInfo: { name: "brainz-cloud-public", version: "0.1.0" } },
};

type Route = (init?: RequestInit) => Response;

/** A fetch stub answering by URL; unknown URLs 404. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const impl = async (url: string, init?: RequestInit) => {
    calls.push(url);
    const route = routes[url];
    return route ? route(init) : new Response("nope", { status: 404 });
  };
  return { impl, calls };
}

const sse = (msg: unknown) =>
  new Response(`event: message\ndata: ${JSON.stringify(msg)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

const CHALLENGE =
  'Bearer resource_metadata="https://c.test/.well-known/oauth-protected-resource/mcp", scope="vault"';
const challenge = (header: string | null = CHALLENGE, status = 401) =>
  Response.json({ error: "unauthorized" }, { status, headers: header ? { "www-authenticate": header } : {} });

const healthy = (): Record<string, Route> => ({
  "https://c.test/": () => new Response("ok"),
  "https://c.test/login": () => new Response("ok"),
  "https://m.test/changelog": () => new Response("ok"),
  "https://c.test/mcp": () => challenge(),
  "https://c.test/mcp/agent": () => sse(INIT_RESULT),
});

const opts = { cloud: "https://c.test", marketing: "https://m.test", attempts: 3, delayMs: 0, sleep: async () => {} };

describe("parseMcpBody", () => {
  it("reads the message from an SSE stream", () => {
    const body = `event: message\ndata: ${JSON.stringify(INIT_RESULT)}\n\n`;
    expect(parseMcpBody("text/event-stream", body)).toEqual(INIT_RESULT);
  });

  it("reads a plain JSON response", () => {
    expect(parseMcpBody("application/json", JSON.stringify(INIT_RESULT))).toEqual(INIT_RESULT);
  });

  it("returns null for HTML or junk", () => {
    expect(parseMcpBody("text/html", "<html>")).toBeNull();
    expect(parseMcpBody("text/event-stream", "data: not json\n")).toBeNull();
  });
});

describe("smoke", () => {
  it("passes when every production surface answers", async () => {
    const { impl } = fakeFetch(healthy());
    const results = await smoke({ ...opts, fetchImpl: impl });
    expect(results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, true, true, true]);
    expect(results[3].detail).toBe("HTTP 401 OAuth challenge");
    expect(results[4].detail).toContain("brainz-cloud-public 0.1.0");
  });

  it("checks exactly /, /login, marketing /changelog, the /mcp challenge and the MCP handshake", () => {
    expect(buildChecks(opts).map((c: { url: string }) => c.url)).toEqual([
      "https://c.test/",
      "https://c.test/login",
      "https://m.test/changelog",
      "https://c.test/mcp",
      "https://c.test/mcp/agent",
    ]);
  });

  it("fails a page that is not 200 after every attempt", async () => {
    const routes = healthy();
    delete routes["https://m.test/changelog"];
    const { impl, calls } = fakeFetch(routes);
    const results = await smoke({ ...opts, fetchImpl: impl });
    const changelog = results[2];
    expect(changelog).toMatchObject({ ok: false, attempts: 3, detail: "HTTP 404" });
    expect(calls.filter((u) => u === "https://m.test/changelog")).toHaveLength(3);
  });

  it("retries until a freshly deployed surface comes up", async () => {
    let n = 0;
    const { impl } = fakeFetch({ "https://c.test/": () => new Response("", { status: ++n < 3 ? 503 : 200 }) });
    const [check] = buildChecks(opts);
    const result = await runCheck(check, { ...opts, fetchImpl: impl });
    expect(result).toMatchObject({ ok: true, attempts: 3 });
  });

  it("fails the MCP check on a JSON-RPC error or a foreign server", async () => {
    const routes = healthy();
    routes["https://c.test/mcp/agent"] = () => sse({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } });
    let results = await smoke({ ...opts, fetchImpl: fakeFetch(routes).impl });
    expect(results[4]).toMatchObject({ ok: false, detail: "JSON-RPC error -32603: boom" });

    routes["https://c.test/mcp/agent"] = () => sse({ ...INIT_RESULT, result: { serverInfo: { name: "other" } } });
    results = await smoke({ ...opts, fetchImpl: fakeFetch(routes).impl });
    expect(results[4].ok).toBe(false);
    expect(results[4].detail).toContain("unexpected serverInfo");
  });

  it("fails when /mcp serves callers without credentials, or challenges them without the metadata URL", async () => {
    const run = async (res: () => Response) => {
      const results = await smoke({ ...opts, fetchImpl: fakeFetch({ ...healthy(), "https://c.test/mcp": res }).impl });
      return results[3];
    };
    expect(await run(() => sse(INIT_RESULT))).toMatchObject({ ok: false, detail: "HTTP 200, expected the 401 sign-in challenge" });
    expect(await run(() => challenge(null))).toMatchObject({ ok: false, detail: "unexpected challenge (no www-authenticate header)" });
    expect(await run(() => challenge("Bearer"))).toMatchObject({ ok: false, detail: "unexpected challenge Bearer" });
  });

  it("renders a summary row per check", async () => {
    const results = await smoke({ ...opts, fetchImpl: fakeFetch(healthy()).impl });
    const md = summaryMarkdown(results);
    expect(md).toContain("### Production smoke check");
    expect(md.match(/^\| ✅/gm)).toHaveLength(5);
  });
});

describe("smoke: the new version must be the one answering", () => {
  const versioned = (id: string | null): Record<string, Route> => {
    const h = (res: Response) => {
      if (id) res.headers.set("x-brainz-version", id);
      return res;
    };
    return {
      "https://c.test/": () => h(new Response("ok")),
      "https://c.test/login": () => h(new Response("ok")),
      "https://m.test/changelog": () => new Response("ok"),
      "https://c.test/mcp": () => h(challenge()),
      "https://c.test/mcp/agent": () => h(sse(INIT_RESULT)),
      "https://m.test/version.json": () => Response.json({ sha: "abc123" }),
    };
  };

  it("passes when the deployed cloud version and marketing build answer", async () => {
    const { impl } = fakeFetch(versioned("v-new"));
    const results = await smoke({ ...opts, cloudVersion: "v-new", marketingSha: "abc123", fetchImpl: impl });
    expect(results.map((r: { name: string; ok: boolean }) => [r.name, r.ok])).toEqual([
      ["cloud /", true],
      ["cloud /login", true],
      ["marketing /changelog", true],
      ["cloud /mcp sign-in challenge", true],
      ["cloud /mcp/agent initialize", true],
      ["marketing build", true],
    ]);
    expect(results[0].detail).toBe("HTTP 200, version v-new");
  });

  it("fails every cloud check while the previous version answers", async () => {
    const { impl } = fakeFetch(versioned("v-old"));
    const results = await smoke({ ...opts, only: "cloud", cloudVersion: "v-new", fetchImpl: impl });
    expect(results).toHaveLength(4);
    for (const r of results) {
      expect(r).toMatchObject({ ok: false, attempts: 3, detail: "served by version v-old, expected v-new" });
    }
  });

  it("fails a cloud response without the version header", async () => {
    const { impl } = fakeFetch(versioned(null));
    const [root] = await smoke({ ...opts, only: "cloud", cloudVersion: "v-new", fetchImpl: impl });
    expect(root.detail).toBe("served by version (no header), expected v-new");
  });

  it("passes once propagation reaches the new version", async () => {
    let n = 0;
    const { impl } = fakeFetch({
      "https://c.test/": () => {
        const res = new Response("ok");
        res.headers.set("x-brainz-version", ++n < 3 ? "v-old" : "v-new");
        return res;
      },
    });
    const [check] = buildChecks({ ...opts, cloudVersion: "v-new" });
    expect(await runCheck(check, { ...opts, fetchImpl: impl })).toMatchObject({ ok: true, attempts: 3 });
  });

  it("fails marketing while the previous build is served", async () => {
    const routes = versioned("v-new");
    routes["https://m.test/version.json"] = () => Response.json({ sha: "old999" });
    const results = await smoke({ ...opts, only: "marketing", marketingSha: "abc123", fetchImpl: fakeFetch(routes).impl });
    expect(results.map((r: { name: string }) => r.name)).toEqual(["marketing /changelog", "marketing build"]);
    expect(results[1]).toMatchObject({ ok: false, detail: "serving build old999, expected abc123" });
  });

  it("scopes checks to one app, so only that app is judged", () => {
    expect(buildChecks({ ...opts, only: "marketing" }).map((c: { app: string }) => c.app)).toEqual(["marketing"]);
    expect(new Set(buildChecks({ ...opts, only: "cloud" }).map((c: { app: string }) => c.app))).toEqual(new Set(["cloud"]));
  });
});

describe("parseArgs", () => {
  it("reads the app scope and the versions to expect", () => {
    expect(parseArgs(["--only", "cloud", "--cloud-version", "v1", "--marketing-sha", "abc"])).toEqual({
      only: "cloud",
      cloudVersion: "v1",
      marketingSha: "abc",
    });
    expect(() => parseArgs(["--only", "both"])).toThrow("--only must be cloud or marketing");
  });

  it("reads origins (trailing slashes dropped) and retry settings", () => {
    expect(parseArgs(["--cloud", "https://c.test/", "--marketing", "https://m.test", "--attempts", "2", "--delay-ms", "10"])).toEqual({
      cloud: "https://c.test",
      marketing: "https://m.test",
      attempts: 2,
      delayMs: 10,
    });
  });

  it("refuses a flag without a value or an unknown flag", () => {
    expect(() => parseArgs(["--cloud"])).toThrow("--cloud needs a value");
    expect(() => parseArgs(["--cloud", "--attempts", "2"])).toThrow("--cloud needs a value");
    expect(() => parseArgs(["--nope", "1"])).toThrow("unknown flag --nope");
  });
});
