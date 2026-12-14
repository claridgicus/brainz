import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs script, no type declarations
import { buildChecks, parseArgs, parseMcpBody, runCheck, smoke, summaryMarkdown } from "./smoke-prod.mjs";

const INIT_RESULT = {
  jsonrpc: "2.0",
  id: 1,
  result: { protocolVersion: "2025-06-18", serverInfo: { name: "brainz-cloud", version: "0.1.0" } },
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

const healthy = (): Record<string, Route> => ({
  "https://c.test/": () => new Response("ok"),
  "https://c.test/login": () => new Response("ok"),
  "https://m.test/changelog": () => new Response("ok"),
  "https://c.test/mcp": () => sse(INIT_RESULT),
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
    expect(results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, true, true]);
    expect(results[3].detail).toContain("brainz-cloud 0.1.0");
  });

  it("checks exactly /, /login, marketing /changelog and the MCP handshake", () => {
    expect(buildChecks(opts).map((c: { url: string }) => c.url)).toEqual([
      "https://c.test/",
      "https://c.test/login",
      "https://m.test/changelog",
      "https://c.test/mcp",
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
    routes["https://c.test/mcp"] = () => sse({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } });
    let results = await smoke({ ...opts, fetchImpl: fakeFetch(routes).impl });
    expect(results[3]).toMatchObject({ ok: false, detail: "JSON-RPC error -32603: boom" });

    routes["https://c.test/mcp"] = () => sse({ ...INIT_RESULT, result: { serverInfo: { name: "other" } } });
    results = await smoke({ ...opts, fetchImpl: fakeFetch(routes).impl });
    expect(results[3].ok).toBe(false);
    expect(results[3].detail).toContain("unexpected serverInfo");
  });

  it("renders a summary row per check", async () => {
    const results = await smoke({ ...opts, fetchImpl: fakeFetch(healthy()).impl });
    const md = summaryMarkdown(results);
    expect(md).toContain("### Production smoke check");
    expect(md.match(/^\| ✅/gm)).toHaveLength(4);
  });
});

describe("parseArgs", () => {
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
