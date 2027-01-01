import type { AnalyticsEngineDataPoint } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "https://brainz.brownmatter.ai";

/** What the hook touched while answering one request. */
const seen = vi.hoisted(() => ({
  points: [] as unknown[],
  database: 0,
  auth: 0,
  sessions: 0,
}));

vi.mock("$app/env", () => ({ building: false }));
vi.mock("cloudflare:workers", () => ({
  env: {
    PAGE_VIEWS: { writeDataPoint: (point: unknown) => seen.points.push(point) },
    CF_VERSION_METADATA: { id: "v-123" },
    // Reading the binding at all counts: the ping has no use for it.
    get DB() {
      seen.database++;
      return {};
    },
  },
  waitUntil: () => {},
}));
vi.mock("#lib/server/auth.ts", () => ({
  isProductionEnv: () => true,
  createAuth: (env: { DB: unknown }) => {
    seen.auth++;
    void env.DB;
    return {
      options: { baseURL: ORIGIN },
      api: {
        getSession: async () => {
          seen.sessions++;
          return null;
        },
      },
    };
  },
}));

const { handle } = await import("./hooks.server");

/** Runs the hook as SvelteKit would; `resolve` stands for the app's routing. */
async function run(path: string, init: RequestInit) {
  const request = new Request(`${ORIGIN}${path}`, init);
  const cookies: string[] = [];
  const get = request.headers.get.bind(request.headers);
  request.headers.get = (name) => {
    if (name.toLowerCase() === "cookie") cookies.push(name);
    return get(name);
  };
  const resolve = vi.fn(async () => new Response("<p>page</p>", { headers: { "content-type": "text/html" } }));
  const event = { request, url: new URL(request.url), route: { id: "/login" }, locals: {} };
  const response = await handle({ event, resolve } as unknown as Parameters<typeof handle>[0]);
  return { response, resolve, cookieReads: cookies.length };
}

const cookie = "better-auth.session_token=abc";

function ping(body: string, headers: Record<string, string> = { origin: ORIGIN }) {
  return run("/_pv", { method: "POST", headers: { cookie, "content-type": "text/plain;charset=UTF-8", ...headers }, body });
}

beforeEach(() => {
  Object.assign(seen, { points: [], database: 0, auth: 0, sessions: 0 });
});

describe("the page-change ping (POST /_pv)", () => {
  it("is counted and answered before sessions and routing: no cookie or database read", async () => {
    const { response, resolve, cookieReads } = await ping(JSON.stringify({ route: "/login" }));
    expect(response.status).toBe(204);
    expect((seen.points as AnalyticsEngineDataPoint[]).map((p) => p.blobs)).toEqual([
      ["/login", "", "", "", "nav"],
    ]);
    expect(resolve).not.toHaveBeenCalled();
    expect({ cookieReads, ...seen, points: 0 }).toEqual({ cookieReads: 0, points: 0, database: 0, auth: 0, sessions: 0 });
  });

  it("is answered the same way when it is dropped", async () => {
    const dropped = [() => ping("{not json"), () => ping(JSON.stringify({ route: "/login" }), { origin: "https://evil.example" })];
    for (const send of dropped) {
      const { response, resolve, cookieReads } = await send();
      expect(response.status).toBe(204);
      expect(resolve).not.toHaveBeenCalled();
      expect({ cookieReads, ...seen }).toEqual({ cookieReads: 0, points: [], database: 0, auth: 0, sessions: 0 });
    }
  });

  it("names the Worker version that answered, like every other response", async () => {
    const { response } = await ping(JSON.stringify({ route: "/login" }));
    expect(response.headers.get("x-brainz-version")).toBe("v-123");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

it("keeps the code in a page's URL out of later requests' Referer header", async () => {
  for (const path of ["/device?code=BCDF-GHJK", "/login?next=%2Fdevice%3Fcode%3DBCDF-GHJK"]) {
    const { response } = await run(path, {});
    expect(response.headers.get("referrer-policy")).toBe("strict-origin");
  }
});

// The control for the tests above: the same fakes do see an ordinary request
// read its cookie, open the database, look up a session and reach routing.
it("resolves the session and routes any other request", async () => {
  const { response, resolve, cookieReads } = await run("/login", { headers: { cookie } });
  expect(response.headers.get("x-brainz-version")).toBe("v-123");
  expect(resolve).toHaveBeenCalledOnce();
  expect(cookieReads).toBeGreaterThan(0);
  expect(seen).toMatchObject({ auth: 1, sessions: 1 });
  expect(seen.database).toBeGreaterThan(0);
  expect((seen.points as AnalyticsEngineDataPoint[]).map((p) => p.blobs?.[4])).toEqual(["load"]);
});
