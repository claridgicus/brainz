import { describe, expect, it } from "vitest";
import {
  MIGRATED_KEY,
  MIRROR_KEY,
  MIRROR_OWNER_KEY,
  PREFS_RETRY_MS,
  PrefsStore,
  THEME_KEY,
  pendingKey,
  readLegacyPrefs,
  refusedKey,
  type KeyValueStorage,
  type PrefsTransport,
} from "./prefs";

function memoryStorage(init: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(init));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    key: (i) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  };
}

/** Manual timers: run() fires whatever is due. */
function clock() {
  const timers: { fn: () => void; ms: number }[] = [];
  return {
    timers,
    schedule(fn: () => void, ms: number) {
      const t = { fn, ms };
      timers.push(t);
      return () => {
        const i = timers.indexOf(t);
        if (i >= 0) timers.splice(i, 1);
      };
    },
    async run(): Promise<void> {
      const due = timers.splice(0);
      for (const t of due) t.fn();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

type Call = ["put", string, unknown] | ["remove", string];
function transport(fail?: (call: Call) => unknown) {
  const calls: Call[] = [];
  const t: PrefsTransport = {
    async put(key, value) {
      const c: Call = ["put", key, value];
      calls.push(c);
      const err = fail?.(c);
      if (err) throw err;
    },
    async remove(key) {
      const c: Call = ["remove", key];
      calls.push(c);
      const err = fail?.(c);
      if (err) throw err;
    },
  };
  return { t, calls };
}

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

describe("PrefsStore (signed in)", () => {
  it("reads the account's prefs and writes optimistically, debounced into one flush", async () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    const c = clock();
    const { t, calls } = transport();
    const store = new PrefsStore({
      account: { userId: "u1", prefs: { theme: "dark", "vault:v1:graph.filterMode": "manual" }, transport: t },
      storage,
      schedule: c.schedule,
    });
    expect(store.get("theme")).toBe("dark");
    expect(store.get("graph.filterMode", "v1")).toBe("manual");
    expect(store.get("graph.filterMode", "v2")).toBeUndefined();

    const seen: (string | undefined)[] = [];
    store.subscribe((s) => seen.push(s.get("theme")));
    expect(store.set("theme", "light")).toBe(true);
    store.set("graph.typeFilters", ["domain"], "v1");
    store.remove("graph.filterMode", "v1");
    expect(store.get("theme")).toBe("light");
    expect(seen).toEqual(["dark", "light", "light", "light"]);
    expect(calls).toEqual([]);
    expect(store.pendingCount).toBe(3);
    // The theme is mirrored for app.html's pre-paint script.
    expect(storage.getItem(THEME_KEY)).toBe("light");

    expect(c.timers).toHaveLength(1);
    await c.run();
    expect(calls).toEqual([
      ["put", "theme", "light"],
      ["put", "vault:v1:graph.typeFilters", ["domain"]],
      ["remove", "vault:v1:graph.filterMode"],
    ]);
    expect(store.pendingCount).toBe(0);
    expect(storage.getItem(pendingKey("u1"))).toBeNull();
  });

  it("ignores no-op writes and refuses invalid values", () => {
    const c = clock();
    const { t } = transport();
    const store = new PrefsStore({
      account: { userId: "u1", prefs: { theme: "dark" }, transport: t },
      storage: memoryStorage({ [MIGRATED_KEY]: "1" }),
      schedule: c.schedule,
    });
    expect(store.set("theme", "dark")).toBe(true);
    store.remove("board.groupBy");
    expect(store.pendingCount).toBe(0);
    expect(store.set("theme", "sepia" as never)).toBe(false);
    const huge: Record<string, { x: number; y: number }> = {};
    for (let i = 0; i < 1000; i++) huge[`node-${i}`] = { x: i, y: i };
    expect(store.set("graph.anchors", huge, "v1")).toBe(false);
    expect(store.get("graph.anchors", "v1")).toBeUndefined();
    expect(store.pendingCount).toBe(0);
  });

  it("keeps failed writes, retries with backoff, and survives a reload while offline", async () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    const c = clock();
    let offline = true;
    const { t, calls } = transport(() => (offline ? new TypeError("fetch failed") : null));
    const store = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: t }, storage, schedule: c.schedule });
    store.set("board.groupBy", "epic");
    await c.run();
    expect(calls).toHaveLength(1);
    expect(store.pendingCount).toBe(1);
    expect(c.timers.map((x) => x.ms)).toEqual([PREFS_RETRY_MS[0]]);
    expect(JSON.parse(storage.getItem(pendingKey("u1"))!)).toEqual({ "board.groupBy": { v: "epic" } });

    // Reload: the server still has nothing, the unsent write is replayed.
    const c2 = clock();
    const again = transport();
    const reloaded = new PrefsStore({
      account: { userId: "u1", prefs: {}, transport: again.t },
      storage,
      schedule: c2.schedule,
    });
    expect(reloaded.get("board.groupBy")).toBe("epic");
    await c2.run();
    expect(again.calls).toEqual([["put", "board.groupBy", "epic"]]);
    expect(storage.getItem(pendingKey("u1"))).toBeNull();

    // Back online, the first store's retry also lands.
    offline = false;
    await c.run();
    expect(store.pendingCount).toBe(0);
  });

  it("keeps a write refused with 401 (session expired) for the next sign-in", async () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    const c = clock();
    const { t } = transport(() => httpError(401));
    const store = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: t }, storage, schedule: c.schedule });
    store.set("board.groupBy", "epic");
    await c.run();
    expect(store.pendingCount).toBe(1);
    expect(c.timers.map((x) => x.ms)).toEqual([PREFS_RETRY_MS[0]]);
    // Signed in again: the server never got it, the queued write goes out.
    const again = transport();
    const c2 = clock();
    new PrefsStore({ account: { userId: "u1", prefs: {}, transport: again.t }, storage, schedule: c2.schedule });
    await c2.run();
    expect(again.calls).toEqual([["put", "board.groupBy", "epic"]]);
  });

  it("treats 429 as retryable and other 4xx as final", async () => {
    const c = clock();
    const { t, calls } = transport((call) => (call[1] === "theme" ? httpError(429) : httpError(409)));
    const store = new PrefsStore({
      account: { userId: "u1", prefs: {}, transport: t },
      storage: memoryStorage({ [MIGRATED_KEY]: "1" }),
      schedule: c.schedule,
    });
    store.set("theme", "dark");
    store.set("board.groupBy", "epic");
    await c.run();
    expect(calls).toHaveLength(2);
    expect(store.pendingCount).toBe(1); // theme, to retry; groupBy refused for good
    expect(store.get("board.groupBy")).toBe("epic"); // still applies locally
  });

  it("keeps a write made while the previous one was in flight", async () => {
    const c = clock();
    let release: () => void = () => {};
    const calls: unknown[] = [];
    const t: PrefsTransport = {
      put: (key, value) => {
        calls.push(value);
        return calls.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
      },
      remove: async () => {},
    };
    const store = new PrefsStore({
      account: { userId: "u1", prefs: {}, transport: t },
      storage: memoryStorage({ [MIGRATED_KEY]: "1" }),
      schedule: c.schedule,
    });
    store.set("theme", "dark");
    const first = store.flush();
    store.set("theme", "light");
    release();
    await first;
    expect(store.pendingCount).toBe(1);
    await c.run();
    expect(calls).toEqual(["dark", "light"]);
    expect(store.pendingCount).toBe(0);
  });

  it("migrates the old per-browser keys into the account once, without overwriting", async () => {
    const storage = memoryStorage({
      [THEME_KEY]: "dark",
      "brainz:graph-types:v1": JSON.stringify(["domain", "task"]),
      "brainz:graph:filter-mode:v1": "manual",
      "brainz:graph-expand:v1": "all",
      "brainz:graph:anchors:v1": JSON.stringify({ a: { x: 1, y: 2 } }),
      "brainz:board:epic-collapsed:v1": JSON.stringify(["e1"]),
      "brainz:graph:anchors:public:tok": JSON.stringify({ a: { x: 1, y: 2 } }),
      "brainz:graph-layout:v1": "{}",
    });
    const c = clock();
    const { t, calls } = transport();
    const store = new PrefsStore({
      account: { userId: "u1", prefs: { "vault:v1:graph.filterMode": "auto" }, transport: t },
      storage,
      schedule: c.schedule,
    });
    expect(store.get("theme")).toBe("dark");
    expect(store.get("graph.filterMode", "v1")).toBe("auto"); // the account's value wins
    expect(store.get("graph.typeFilters", "v1")).toEqual(["domain", "task"]);
    await c.run();
    expect(calls.map((x) => x[1]).sort()).toEqual([
      "theme",
      "vault:v1:board.epicCollapsed",
      "vault:v1:graph.anchors",
      "vault:v1:graph.expandPolicy",
      "vault:v1:graph.typeFilters",
    ]);
    expect(storage.getItem(MIGRATED_KEY)).toBe("1");
    expect(storage.getItem("brainz:graph-types:v1")).toBeNull();
    expect(storage.getItem("brainz:graph:anchors:public:tok")).not.toBeNull(); // the public viewer's, kept
    expect(storage.getItem("brainz:graph-layout:v1")).toBe("{}"); // a cache, not a pref
    expect(storage.getItem(THEME_KEY)).toBe("dark");

    // A second account signing in on this browser is not seeded again.
    const other = transport();
    const c2 = clock();
    storage.setItem("brainz:graph-types:v9", JSON.stringify(["task"]));
    new PrefsStore({ account: { userId: "u2", prefs: {}, transport: other.t }, storage, schedule: c2.schedule });
    await c2.run();
    expect(other.calls).toEqual([]);
  });

  it("does not migrate when the account's prefs could not be loaded", () => {
    const storage = memoryStorage({ [THEME_KEY]: "dark" });
    const c = clock();
    const store = new PrefsStore({
      account: { userId: "u1", prefs: null, transport: transport().t },
      storage,
      schedule: c.schedule,
    });
    expect(store.pendingCount).toBe(0);
    expect(storage.getItem(MIGRATED_KEY)).toBeNull();
    expect(c.timers).toHaveLength(0);
  });

  it("applies the account's theme to the pre-paint mirror, clearing a stale one", () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1", [THEME_KEY]: "dark" });
    new PrefsStore({ account: { userId: "u1", prefs: {}, transport: transport().t }, storage, schedule: clock().schedule });
    expect(storage.getItem(THEME_KEY)).toBeNull();
    expect(JSON.parse(storage.getItem(MIRROR_KEY)!)).toEqual({});
  });
});

describe("a failed prefs load on a shared browser", () => {
  const signIn = (storage: KeyValueStorage, userId: string, prefs: Record<string, unknown> | null) =>
    new PrefsStore({ account: { userId, prefs, transport: transport().t }, storage, schedule: clock().schedule });

  it("never shows another account's prefs, and stops painting its theme", () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    signIn(storage, "alice", { theme: "dark", "vault:v1:graph.filterMode": "all" });
    expect(storage.getItem(MIRROR_OWNER_KEY)).toBe("alice");
    // Alice signs out; Bob signs in while D1 is down.
    const bob = signIn(storage, "bob", null);
    expect(bob.snapshot()).toEqual({});
    expect(storage.getItem(THEME_KEY)).toBeNull();
    expect(JSON.parse(storage.getItem(MIRROR_KEY)!)).toEqual({});
    expect(storage.getItem(MIRROR_OWNER_KEY)).toBe("bob");
  });

  it("falls back to the account's own copy", () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    signIn(storage, "alice", { theme: "dark" });
    const again = signIn(storage, "alice", null);
    expect(again.get("theme")).toBe("dark");
    expect(storage.getItem(THEME_KEY)).toBe("dark");
  });

  it("does not trust a copy a signed-out page wrote", () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    signIn(storage, "alice", { theme: "dark" });
    new PrefsStore({ storage, schedule: clock().schedule }).set("theme", "light");
    expect(storage.getItem(MIRROR_OWNER_KEY)).toBeNull();
    expect(signIn(storage, "alice", null).get("theme")).toBeUndefined();
  });

  it("ignores the copy when the browser predates the owner tag", () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1", [MIRROR_KEY]: JSON.stringify({ theme: "dark" }) });
    expect(signIn(storage, "bob", null).get("theme")).toBeUndefined();
  });
});

describe("prefs refused at the key cap", () => {
  it("keep applying in this browser after a reload, until the account stores that key", async () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1" });
    const c = clock();
    const { t } = transport(() => httpError(409));
    const store = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: t }, storage, schedule: c.schedule });
    store.set("board.groupBy", "epic");
    await c.run();
    expect(store.pendingCount).toBe(0);
    expect(JSON.parse(storage.getItem(refusedKey("u1"))!)).toEqual({ "board.groupBy": "epic" });
    // Reload: the server still doesn't hold it, the browser does.
    const reload = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: transport().t }, storage, schedule: clock().schedule });
    expect(reload.get("board.groupBy")).toBe("epic");
    expect(reload.pendingCount).toBe(0); // not re-sent on every load
    // The account later stores the key elsewhere: the server's value wins.
    const later = new PrefsStore({
      account: { userId: "u1", prefs: { "board.groupBy": "status" }, transport: transport().t },
      storage,
      schedule: clock().schedule,
    });
    expect(later.get("board.groupBy")).toBe("status");
    expect(storage.getItem(refusedKey("u1"))).toBeNull();
  });

  it("are dropped once a later write of the key is accepted", async () => {
    const storage = memoryStorage({ [MIGRATED_KEY]: "1", [refusedKey("u1")]: JSON.stringify({ "board.groupBy": "epic" }) });
    const c = clock();
    const store = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: transport().t }, storage, schedule: c.schedule });
    store.set("board.groupBy", "status");
    await c.run();
    expect(storage.getItem(refusedKey("u1"))).toBeNull();
  });

  it("keep a migrated per-browser value whose old key was already removed", async () => {
    const storage = memoryStorage({ "brainz:board:epic-collapsed:v1": JSON.stringify(["e1"]) });
    const c = clock();
    const { t } = transport(() => httpError(409));
    new PrefsStore({ account: { userId: "u1", prefs: {}, transport: t }, storage, schedule: c.schedule });
    await c.run();
    expect(storage.getItem("brainz:board:epic-collapsed:v1")).toBeNull();
    const reload = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: transport().t }, storage, schedule: clock().schedule });
    expect(reload.get("board.epicCollapsed", "v1")).toEqual(["e1"]);
  });
});

describe("public viewer prefs across sign-in", () => {
  it("keeps the public viewer's local prefs when an account loads in the same browser", async () => {
    const storage = memoryStorage({ "brainz:graph:anchors:public:tok": JSON.stringify({ a: { x: 1, y: 2 } }) });
    // Signed out on /public/<token>: the viewer drags a node and sets a policy.
    const viewer = new PrefsStore({ storage, schedule: clock().schedule });
    viewer.set("graph.expandPolicy", "none", "public:tok");
    // Then the same browser signs in (first load: migration runs, mirror is rewritten).
    const c = clock();
    const { t, calls } = transport();
    const account = new PrefsStore({
      account: { userId: "u1", prefs: { theme: "dark" }, transport: t },
      storage,
      schedule: c.schedule,
    });
    account.set("board.groupBy", "epic");
    await c.run();
    expect(calls.map((x) => x[1])).toEqual(["board.groupBy"]); // nothing public reaches the account
    expect(storage.getItem("brainz:graph:anchors:public:tok")).not.toBeNull();
    expect(JSON.parse(storage.getItem(MIRROR_KEY)!)).toEqual({
      "vault:public:tok:graph.expandPolicy": "none",
      // The viewer adopted its old-format anchors as this browser's own pref.
      "vault:public:tok:graph.anchors": { a: { x: 1, y: 2 } },
      theme: "dark",
      "board.groupBy": "epic",
    });
    // Back on the public link, signed out: both are still there.
    const back = new PrefsStore({ storage, schedule: clock().schedule });
    expect(back.get("graph.expandPolicy", "public:tok")).toBe("none");
    // (Its old-format anchors stay where Graph.svelte reads them as the fallback.)
    expect(storage.getItem("brainz:graph:anchors:public:tok")).toBe(JSON.stringify({ a: { x: 1, y: 2 } }));
  });
});

describe("PrefsStore (signed out)", () => {
  it("reads and writes localStorage only", async () => {
    const storage = memoryStorage({
      [MIRROR_KEY]: JSON.stringify({ "vault:public:tok:graph.expandPolicy": "none", "graph.bogus": 1 }),
      "brainz:graph-expand:v1": "all",
    });
    const c = clock();
    const store = new PrefsStore({ storage, schedule: c.schedule });
    expect(store.signedIn).toBe(false);
    expect(store.get("graph.expandPolicy", "public:tok")).toBe("none");
    expect(store.get("graph.expandPolicy", "v1")).toBe("all"); // not yet migrated
    store.set("graph.anchors", { a: { x: 1, y: 1 } }, "public:tok");
    expect(c.timers).toHaveLength(0);
    await store.flush();
    expect(JSON.parse(storage.getItem(MIRROR_KEY)!)).toMatchObject({
      "vault:public:tok:graph.anchors": { a: { x: 1, y: 1 } },
    });
    expect(storage.getItem(MIGRATED_KEY)).toBeNull();
    expect(storage.getItem("brainz:graph-expand:v1")).toBe("all");
  });

  it("works with no storage at all (SSR)", () => {
    const store = new PrefsStore();
    expect(store.set("theme", "dark")).toBe(true);
    expect(store.get("theme")).toBe("dark");
  });
});

describe("readLegacyPrefs", () => {
  it("lists only the keys whose values it read, so malformed ones stay put", () => {
    const storage = memoryStorage({
      "brainz:graph-types:v1": "{nope",
      "brainz:graph-expand:v1": "sideways",
      "brainz:graph:filter-mode:v2": "manual",
      unrelated: "x",
    });
    const { prefs, sources } = readLegacyPrefs(storage);
    expect(prefs).toEqual({ "vault:v2:graph.filterMode": "manual" });
    expect(sources).toEqual({ "vault:v2:graph.filterMode": "brainz:graph:filter-mode:v2" });
  });

  it("has no layout-kind migration (that per-browser key never shipped on main)", () => {
    expect(readLegacyPrefs(memoryStorage({ "brainz:graph-layout-kind": "force" })).prefs).toEqual({});
  });

  it("reads the public viewer's old keys only for the signed-out store", () => {
    const storage = memoryStorage({ "brainz:graph-expand:public:tok": "none", "brainz:graph-expand:v1": "all" });
    // An account never lists them (they aren't vaults)…
    expect(readLegacyPrefs(storage).prefs).toEqual({ "vault:v1:graph.expandPolicy": "all" });
    // …but the signed-out viewer keeps its old expand setting on the first load.
    expect(readLegacyPrefs(storage, { browserOnly: true }).prefs).toMatchObject({ "vault:public:tok:graph.expandPolicy": "none" });
    const viewer = new PrefsStore({ storage, schedule: clock().schedule });
    expect(viewer.get("graph.expandPolicy", "public:tok")).toBe("none");
  });

  it("rounds old anchors, which can bring a map under the size cap", () => {
    const anchors: Record<string, { x: number; y: number }> = {};
    for (let i = 0; i < 200; i++) anchors[`n${i}`] = { x: i + 0.123456789, y: -i - 0.987654321 };
    expect(JSON.stringify(anchors).length).toBeGreaterThan(8192);
    const { prefs } = readLegacyPrefs(memoryStorage({ "brainz:graph:anchors:v1": JSON.stringify(anchors) }));
    expect((prefs["vault:v1:graph.anchors"] as Record<string, unknown>)["n5"]).toEqual({ x: 5, y: -6 });
  });
});

describe("oversized legacy anchors", () => {
  it("are left in localStorage, not deleted, when they can't become a pref", async () => {
    const anchors: Record<string, { x: number; y: number }> = {};
    for (let i = 0; i < 600; i++) anchors[`node-${i}`] = { x: 1000 + i, y: -1000 - i };
    const raw = JSON.stringify(anchors);
    const storage = memoryStorage({
      "brainz:graph:anchors:v1": raw,
      "brainz:graph:filter-mode:v1": "manual",
    });
    const c = clock();
    const { t, calls } = transport();
    const store = new PrefsStore({ account: { userId: "u1", prefs: {}, transport: t }, storage, schedule: c.schedule });
    await c.run();
    expect(calls.map((x) => x[1])).toEqual(["vault:v1:graph.filterMode"]);
    expect(store.get("graph.anchors", "v1")).toBeUndefined();
    // Graph.svelte's fallback still finds the layout; the migrated key is gone.
    expect(storage.getItem("brainz:graph:anchors:v1")).toBe(raw);
    expect(storage.getItem("brainz:graph:filter-mode:v1")).toBeNull();
    expect(storage.getItem(MIGRATED_KEY)).toBe("1");
  });
});
