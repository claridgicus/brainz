import { describe, expect, it } from "vitest";
import { actorsOf, densestWindow, hubCandidates, takeSnapshot, vaultReader, type SnapshotNode } from "../src/film/snapshot.js";

const KEY = "bz_secret_never_printed";

/** A fetch that records every call and answers from `routes` (path+query → body). */
const fakeFetch = (routes: Record<string, unknown>) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), init: init ?? {} });
    const key = `${url.pathname}${url.search}`;
    if (!(key in routes)) return new Response("nope", { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
  return { fetcher, calls };
};

describe("the vault reader", () => {
  it("only ever sends GET, with the key, and never follows a redirect", async () => {
    const { fetcher, calls } = fakeFetch({ "/api/vaults/v1/graph": { nodes: [] } });
    const get = vaultReader("https://brainz.example/somewhere", "v1", KEY, fetcher);
    expect(await get("/graph")).toEqual({ nodes: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://brainz.example/api/vaults/v1/graph");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("refuses any path outside the vault's API", async () => {
    const { fetcher, calls } = fakeFetch({});
    const get = vaultReader("https://brainz.example", "v1", KEY, fetcher);
    for (const path of ["/../v2/graph", "/../../keys", "x/../../../api/vaults", "//evil.example/api/vaults/v1"]) {
      await expect(get(path)).rejects.toThrow(/outside the vault|refusing/);
    }
    await expect(get("2/graph")).rejects.toThrow(/outside the vault/);
    expect(calls).toHaveLength(0);
    expect(() => vaultReader("https://brainz.example", "v1/../v2", KEY, fetcher)).toThrow();
  });

  it("names the path and status on a failure, never the key", async () => {
    const { fetcher } = fakeFetch({});
    const get = vaultReader("https://brainz.example", "v1", KEY, fetcher);
    const error = (await get("/graph").catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("GET /api/vaults/v1/graph → 404");
    expect(error.message).not.toContain(KEY);
  });
});

describe("taking a snapshot", () => {
  it("reads the graph, metadata, types, every event page and each iteration's burndown", async () => {
    const paths: string[] = [];
    const routes: Record<string, unknown> = {
      "": { id: "v1", name: "Manifold", slug: "manifold" },
      "/graph?includeDone=true": { nodes: [{ id: "a", title: "A", type: "feature", degree: 2 }], edges: [] },
      "/concepts?includeDone=true": { concepts: [{ id: "sprint-x", type: "iteration" }, { id: "a", type: "feature" }] },
      "/types": { types: [] },
      "/task-events?limit=500": { events: [{ at: "2026-12-01T00:00:00Z", task: "t", kind: "created" }], cursor: "c1", hasMore: true },
      "/task-events?limit=500&since=c1": { events: [{ at: "2026-12-02T00:00:00Z", task: "t", kind: "taken", by: "herdr:x" }], cursor: "c2", hasMore: false },
      "/burndown": { vault: true },
      "/burndown?scope=sprint-x": { sprint: true },
    };
    const get = async <T>(path: string): Promise<T> => {
      paths.push(path);
      if (!(path in routes)) throw new Error(`unexpected ${path}`);
      return routes[path] as T;
    };
    const snap = await takeSnapshot(get, "v1", () => new Date("2026-12-17T00:00:00Z"));
    expect(snap.vault).toEqual({ id: "v1", name: "Manifold", slug: "manifold" });
    expect(snap.events.map((e) => e.kind)).toEqual(["created", "taken"]);
    expect(snap.concepts).toHaveLength(2);
    expect(snap.burndowns).toEqual({ "": { vault: true }, "sprint-x": { sprint: true } });
    expect(snap.takenAt).toBe("2026-12-17T00:00:00.000Z");
    // No per-concept read: those record "last accessed" on the real vault.
    expect(paths.some((p) => p.startsWith("/concepts/"))).toBe(false);
  });
});

describe("the picks", () => {
  it("finds the densest window, latest on a tie", () => {
    const at = (d: string) => ({ at: `2026-${d}T12:00:00Z` });
    const events = [at("10-01"), at("10-20"), at("10-21"), at("10-22"), at("11-30"), at("12-01"), at("12-02")];
    const window = densestWindow(events, 7)!;
    expect(window.count).toBe(3);
    expect(window.to).toBe("2026-12-02T12:00:00.000Z");
    expect(densestWindow([], 7)).toBeNull();
  });

  it("ranks hubs by links among features, decisions, epics and specs", () => {
    const node = (id: string, type: string, degree: number): SnapshotNode => ({ id, title: id, type, degree });
    const hubs = hubCandidates([node("t", "task", 99), node("f", "feature", 10), node("d", "decision", 12), node("e", "epic", 10)], 2);
    expect(hubs.map((n) => n.id)).toEqual(["d", "e"]);
  });

  it("lists each actor once", () => {
    expect(actorsOf([{ at: "", task: "", kind: "taken", by: "b" }, { at: "", task: "", kind: "done", by: "a" }, { at: "", task: "", kind: "taken", by: "b" }])).toEqual(["a", "b"]);
  });
});
