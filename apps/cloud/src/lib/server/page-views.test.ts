import type { AnalyticsEngineDataPoint, AnalyticsEngineDataset } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import {
  countedRouteIds,
  navPingPoint,
  PAGE_ROUTE_IDS,
  pageViewPoint,
  recordNavPing,
  recordPageView,
  referrerHost,
  type PageViewInput,
} from "./page-views";

const html = (status = 200) => new Response("<p>hi</p>", { status, headers: { "content-type": "text/html" } });
const json = () => new Response("{}", { headers: { "content-type": "application/json" } });

function req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Request {
  return new Request(`https://brainz.brownmatter.ai${path}`, init);
}

function sink() {
  const points: AnalyticsEngineDataPoint[] = [];
  const dataset = { writeDataPoint: (p?: AnalyticsEngineDataPoint) => p && points.push(p) } as AnalyticsEngineDataset;
  return { points, dataset };
}

const cf = { country: "AU", colo: "MEL", clientTcpRtt: 12, asn: 1221, city: "Melbourne", latitude: "-37.8" };

describe("pageViewPoint", () => {
  it("counts an HTML page as its route id, status, country, colo and referrer host", () => {
    const point = pageViewPoint({
      request: req("/v/acme-secret-vault/board?focus=x", {
        headers: { referer: "https://news.example.com/item?id=9#c", cookie: "better-auth.session_token=abc" },
      }),
      response: html(),
      routeId: "/(app)/v/[slug]/board",
      cf,
    });
    expect(point).toEqual({
      blobs: ["/(app)/v/[slug]/board", "AU", "MEL", "news.example.com", "load"],
      doubles: [200],
      indexes: ["/(app)/v/[slug]/board"],
    });
  });

  it("writes no personal data: no path params, query, cookie, IP, user agent or city", () => {
    const input: PageViewInput = {
      request: req("/claim/tok_123456?email=a@b.example", {
        headers: {
          cookie: "better-auth.session_token=secret",
          "cf-connecting-ip": "203.0.113.7",
          "user-agent": "Mozilla/5.0 UniqueAgent",
          referer: "https://user:pass@mail.example.com/inbox/a@b.example",
        },
      }),
      response: html(),
      routeId: "/claim/[token]",
      cf,
    };
    const written = JSON.stringify(pageViewPoint(input));
    for (const secret of ["tok_123456", "a@b.example", "secret", "203.0.113.7", "UniqueAgent", "user", "pass", "inbox", "Melbourne", "1221"]) {
      expect(written).not.toContain(secret);
    }
  });

  it("records an unmatched path as 404, never the path itself", () => {
    const point = pageViewPoint({ request: req("/some/typo-with-a@b.example"), response: html(404), routeId: null });
    expect(point?.blobs).toEqual(["404", "", "", "", "load"]);
    expect(point?.doubles).toEqual([404]);
  });

  it("does not count API, MCP, OAuth, discovery or non-HTML responses", () => {
    const cases: [string, Response][] = [
      ["/api/vaults", html()],
      ["/mcp", html()],
      ["/mcp/agent", html()],
      ["/oauth/authorize", html()],
      ["/.well-known/oauth-authorization-server", html()],
      ["/dashboard/__data.json", json()],
      ["/fonts/archivo.woff2", new Response("", { headers: { "content-type": "font/woff2" } })],
      ["/login", new Response(null, { status: 302, headers: { location: "/dashboard" } })],
    ];
    for (const [path, response] of cases) {
      expect(pageViewPoint({ request: req(path), response, routeId: "/x" }), path).toBeNull();
    }
  });

  it("does not count non-GET requests or prefetches", () => {
    expect(pageViewPoint({ request: req("/login", { method: "POST" }), response: html(), routeId: "/login" })).toBeNull();
    const prefetches: Record<string, string>[] = [
      { "sec-purpose": "prefetch" },
      { purpose: "prefetch" },
      { "sec-purpose": "prefetch;prerender" },
    ];
    for (const headers of prefetches) {
      expect(pageViewPoint({ request: req("/login", { headers }), response: html(), routeId: "/login" })).toBeNull();
    }
  });

  it("caps long values", () => {
    const point = pageViewPoint({ request: req("/x"), response: html(), routeId: `/${"a".repeat(500)}` });
    expect((point?.blobs?.[0] as string).length).toBe(96);
  });
});

describe("referrerHost", () => {
  it("keeps only an http(s) host name", () => {
    expect(referrerHost("https://www.google.com/search?q=brainz")).toBe("www.google.com");
    expect(referrerHost("android-app://com.slack/")).toBe("");
    expect(referrerHost("not a url")).toBe("");
    expect(referrerHost(null)).toBe("");
  });
});

describe("recordPageView", () => {
  it("writes one data point per page view", () => {
    const { points, dataset } = sink();
    recordPageView(dataset, { request: req("/dashboard"), response: html(), routeId: "/(app)/dashboard" });
    recordPageView(dataset, { request: req("/api/vaults"), response: json(), routeId: "/api/vaults" });
    expect(points).toHaveLength(1);
  });

  it("is a no-op without the binding (local dev, tests)", () => {
    expect(() => recordPageView(undefined, { request: req("/"), response: html(), routeId: "/" })).not.toThrow();
  });

  it("never throws when the binding fails", () => {
    const broken = {
      writeDataPoint: () => {
        throw new Error("analytics engine down");
      },
    } as AnalyticsEngineDataset;
    expect(() => recordPageView(broken, { request: req("/"), response: html(), routeId: "/" })).not.toThrow();
  });
});

const ORIGIN = "https://brainz.brownmatter.ai";

function ping(body: unknown, headers: Record<string, string> = { origin: ORIGIN }, path = "/_pv"): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("PAGE_ROUTE_IDS", () => {
  it("lists the app's page routes as SvelteKit route ids", () => {
    for (const id of ["/", "/login", "/(app)/dashboard", "/(app)/v/[slug]/board"]) expect(PAGE_ROUTE_IDS.has(id), id).toBe(true);
    for (const id of ["/api/vaults", "/mcp", "", "/v/acme/board"]) expect(PAGE_ROUTE_IDS.has(id), id).toBe(false);
  });

  it("leaves out pages in never-counted areas, in a layout group or not", () => {
    expect(PAGE_ROUTE_IDS.has("/oauth/authorize")).toBe(false);
    const file = (id: string) => `/src/routes${id}/+page.svelte`;
    const never = ["/oauth/authorize", "/(app)/oauth/authorize", "/oauth", "/api/docs", "/mcp", "/.well-known/x"];
    const counted = ["/oauth-help", "/(app)/dashboard"];
    expect(countedRouteIds([...never, ...counted, ""].map(file))).toEqual([...counted, "/"]);
  });
});

describe("navPingPoint", () => {
  it("counts a page change as its route id, status, country, colo, referrer host and kind nav", async () => {
    const point = await navPingPoint({
      request: ping({ route: "/(app)/v/[slug]/board", status: 200 }, { origin: ORIGIN, referer: `${ORIGIN}/v/acme-secret/board`, cookie: "s=secret" }),
      cf,
    });
    expect(point).toEqual({
      blobs: ["/(app)/v/[slug]/board", "AU", "MEL", "brainz.brownmatter.ai", "nav"],
      doubles: [200],
      indexes: ["/(app)/v/[slug]/board"],
    });
    expect(JSON.stringify(point)).not.toContain("secret");
  });

  it("defaults the status to 200 and keeps an error status", async () => {
    expect((await navPingPoint({ request: ping({ route: "/login" }) }))?.doubles).toEqual([200]);
    expect((await navPingPoint({ request: ping({ route: "/login", status: 404 }) }))?.doubles).toEqual([404]);
  });

  it("drops a ping naming anything but a known page route", async () => {
    for (const route of ["/v/acme-secret/board", "/api/vaults", "a@b.example", "", null, 7]) {
      expect(await navPingPoint({ request: ping({ route }) }), String(route)).toBeNull();
    }
  });

  it("drops a ping for the OAuth consent page, which full loads do not count either", async () => {
    expect(await navPingPoint({ request: ping({ route: "/oauth/authorize", status: 200 }) })).toBeNull();
  });

  it("drops a cross-origin, origin-less, malformed, oversized or non-POST ping", async () => {
    const route = "/login";
    expect(await navPingPoint({ request: ping({ route }, { origin: "https://evil.example" }) })).toBeNull();
    expect(await navPingPoint({ request: ping({ route }, {}) })).toBeNull();
    expect(await navPingPoint({ request: ping("{not json") })).toBeNull();
    expect(await navPingPoint({ request: ping("null") })).toBeNull();
    expect(await navPingPoint({ request: ping({ route, pad: "x".repeat(600) }) })).toBeNull();
    expect(await navPingPoint({ request: ping({ route, status: 99 }) })).toBeNull();
    expect(await navPingPoint({ request: ping({ route, status: "200" }) })).toBeNull();
    expect(await navPingPoint({ request: ping({ route }, { origin: ORIGIN }, "/_pv/x") })).toBeNull();
    expect(await navPingPoint({ request: new Request(`${ORIGIN}/_pv`, { headers: { origin: ORIGIN } }) })).toBeNull();
  });

  /** An endless body, and what was read of it. */
  function endlessPing(headers: Record<string, string> = {}) {
    const seen = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(ctrl) {
          seen.pulled++;
          ctrl.enqueue(new Uint8Array(256).fill(32));
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const init = { method: "POST", headers: { origin: ORIGIN, ...headers }, body, duplex: "half" };
    return { seen, request: new Request(`${ORIGIN}/_pv`, init as RequestInit) };
  }

  it("refuses a body declared over 512 bytes without reading it", async () => {
    const { seen, request } = endlessPing({ "content-length": "513" });
    expect(await navPingPoint({ request })).toBeNull();
    expect(seen.pulled).toBe(0);
  });

  it("stops reading past 512 bytes when the size is undeclared, understated or not a number", async () => {
    for (const headers of [{}, { "content-length": "20" }, { "content-length": "abc" }] as Record<string, string>[]) {
      const { seen, request } = endlessPing(headers);
      expect(await navPingPoint({ request })).toBeNull();
      expect(seen).toEqual({ pulled: 3, cancelled: true });
    }
  });

  it("counts a ping whose declared size is not a number", async () => {
    const request = ping({ route: "/login" }, { origin: ORIGIN, "content-length": "abc" });
    expect(request.headers.get("content-length")).toBe("abc");
    expect(await navPingPoint({ request })).not.toBeNull();
  });

  it("limits bytes, not characters: 512 bytes pass, 513 do not", async () => {
    const sized = (bytes: number) => {
      const empty = JSON.stringify({ route: "/login", pad: "" }).length;
      const room = bytes - empty;
      return JSON.stringify({ route: "/login", pad: "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2) });
    };
    for (const n of [512, 513]) expect(new TextEncoder().encode(sized(n)).length).toBe(n);
    expect(await navPingPoint({ request: ping(sized(512)) })).not.toBeNull();
    expect(await navPingPoint({ request: ping(sized(513)) })).toBeNull();
  });

  it("accepts the route set it is given", async () => {
    const routes = new Set(["/only"]);
    expect(await navPingPoint({ request: ping({ route: "/only" }), routes })).not.toBeNull();
    expect(await navPingPoint({ request: ping({ route: "/login" }), routes })).toBeNull();
  });
});

describe("recordNavPing", () => {
  it("writes valid pings only and always answers 204", async () => {
    const { points, dataset } = sink();
    const good = await recordNavPing(dataset, { request: ping({ route: "/login" }) });
    const bad = await recordNavPing(dataset, { request: ping({ route: "/v/acme" }) });
    expect([good.status, bad.status]).toEqual([204, 204]);
    expect(points).toHaveLength(1);
  });

  it("answers 204 without the binding or when it fails", async () => {
    expect((await recordNavPing(undefined, { request: ping({ route: "/login" }) })).status).toBe(204);
    const broken = {
      writeDataPoint: () => {
        throw new Error("analytics engine down");
      },
    } as AnalyticsEngineDataset;
    expect((await recordNavPing(broken, { request: ping({ route: "/login" }) })).status).toBe(204);
  });
});
