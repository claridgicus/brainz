/**
 * Route tests for /api/prefs: the real handlers over the migrated control plane
 * (better-sqlite3 via fakeD1). Covers session auth, unknown keys, value shapes,
 * the size cap, the per-account key cap, rate limiting and the round trip.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { beforeEach, describe, expect, it } from "vitest";
import { PREF_MAX_KEYS, PREF_VALUE_MAX_BYTES, prefResponseSchema, prefsResponseSchema } from "@brainz/contracts";
import { fakeD1 } from "#lib/server/fake-d1.testutil.ts";
import { countPrefWrite, deleteUserVaultPrefs, deleteVaultPrefs, PREF_WRITE_LIMIT, PREF_WRITE_WINDOW_MS } from "#lib/server/prefs.ts";
import { GET } from "./+server";
import { DELETE, PUT } from "./[key]/+server";

let d1: ReturnType<typeof fakeD1>;

function addUser(id: string): void {
  d1.db
    .prepare(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0)`)
    .run(id, id, `${id}@example.com`);
}

function event(opts: { user?: string | null; key?: string; method?: string; body?: unknown }): RequestEvent {
  const key = opts.key ?? "";
  const url = new URL(`http://localhost/api/prefs${key ? `/${encodeURIComponent(key)}` : ""}`);
  const init: RequestInit = { method: opts.method ?? "GET" };
  if (opts.body !== undefined) {
    init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    init.headers = { "content-type": "application/json" };
  }
  return {
    locals: { user: opts.user === null ? null : { id: opts.user ?? "u1" } },
    platform: { env: { DB: d1 } },
    params: { key },
    request: new Request(url, init),
    url,
  } as unknown as RequestEvent;
}

const put = (key: string, value: unknown, user?: string) => PUT(event({ key, method: "PUT", body: { value }, user }));
const getAll = async (user?: string) => prefsResponseSchema.parse(await (await GET(event({ user }))).json()).prefs;

beforeEach(() => {
  d1 = fakeD1();
  addUser("u1");
  addUser("u2");
});

describe("/api/prefs", () => {
  it("requires a session", async () => {
    expect((await GET(event({ user: null }))).status).toBe(401);
    expect((await PUT(event({ user: null, key: "theme", method: "PUT", body: { value: "dark" } }))).status).toBe(401);
    expect((await DELETE(event({ user: null, key: "theme", method: "DELETE" }))).status).toBe(401);
  });

  it("stores, lists and deletes the caller's own preferences", async () => {
    expect(await getAll()).toEqual({});
    const res = await put("theme", "dark");
    expect(res.status).toBe(200);
    expect(prefResponseSchema.parse(await res.json())).toMatchObject({ key: "theme", value: "dark" });
    expect((await put("vault:v1:graph.typeFilters", ["domain", "task"])).status).toBe(200);
    expect((await put("theme", "light")).status).toBe(200);
    expect(await getAll()).toEqual({ theme: "light", "vault:v1:graph.typeFilters": ["domain", "task"] });
    // Another account sees none of it.
    expect(await getAll("u2")).toEqual({});

    const del = await DELETE(event({ key: "theme", method: "DELETE" }));
    expect(del.status).toBe(200);
    expect(prefResponseSchema.parse(await del.json())).toMatchObject({ key: "theme", value: null });
    expect(await getAll()).toEqual({ "vault:v1:graph.typeFilters": ["domain", "task"] });
    // Deleting a pref that isn't set is fine.
    expect((await DELETE(event({ key: "theme", method: "DELETE" }))).status).toBe(200);
  });

  it("refuses unknown keys, bad values and oversized values with 400", async () => {
    expect((await put("graph.nope", 1)).status).toBe(400);
    expect((await put("vault:v1:theme", "dark")).status).toBe(400);
    expect((await put("theme", "purple")).status).toBe(400);
    expect((await DELETE(event({ key: "graph.nope", method: "DELETE" }))).status).toBe(400);
    expect((await PUT(event({ key: "theme", method: "PUT", body: "not json" }))).status).toBe(400);
    expect((await PUT(event({ key: "theme", method: "PUT", body: { value: "dark", extra: 1 } }))).status).toBe(400);

    const anchors: Record<string, { x: number; y: number }> = {};
    for (let i = 0; i < PREF_VALUE_MAX_BYTES / 20; i++) anchors[`n${i}`] = { x: i, y: i };
    const big = await put("vault:v1:graph.anchors", anchors);
    expect(big.status).toBe(400);
    expect(((await big.json()) as { error: string }).error).toMatch(/over 8192 bytes/);
    expect(await getAll()).toEqual({});
  });

  it("caps the number of preferences per account", async () => {
    const insert = d1.db.prepare(`INSERT INTO user_prefs (user_id, key, value_json, updated_at) VALUES (?, ?, ?, 0)`);
    for (let i = 0; i < PREF_MAX_KEYS; i++) insert.run("u1", `vault:v${i}:graph.filterMode`, '"auto"');
    expect((await put("theme", "dark")).status).toBe(409);
    // Updating a key the account already has is still allowed.
    expect((await put("vault:v0:graph.filterMode", "manual")).status).toBe(200);
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM user_prefs WHERE user_id = 'u1'`).get()).toEqual({ n: PREF_MAX_KEYS });
  });

  it("admits a new key while the account is one under the cap", async () => {
    const insert = d1.db.prepare(`INSERT INTO user_prefs (user_id, key, value_json, updated_at) VALUES (?, ?, ?, 0)`);
    for (let i = 0; i < PREF_MAX_KEYS - 1; i++) insert.run("u1", `vault:v${i}:graph.filterMode`, '"auto"');
    expect((await put("theme", "dark")).status).toBe(200);
    expect((await put("board.groupBy", "epic")).status).toBe(409);
    // Other accounts are counted on their own.
    expect((await put("board.groupBy", "epic", "u2")).status).toBe(200);
  });

  it("drops stored rows that no longer validate", async () => {
    d1.db
      .prepare(`INSERT INTO user_prefs (user_id, key, value_json, updated_at) VALUES (?, ?, ?, 0), (?, ?, ?, 0), (?, ?, ?, 0)`)
      .run("u1", "graph.retired", "1", "u1", "theme", '"sepia"', "u1", "board.groupBy", '"epic"');
    expect(await getAll()).toEqual({ "board.groupBy": "epic" });
  });

  it("rate-limits writes per account", async () => {
    for (let i = 0; i < PREF_WRITE_LIMIT; i++) expect((await put("theme", i % 2 ? "dark" : "light")).status).toBe(200);
    const limited = await put("theme", "dark");
    expect(limited.status).toBe(429);
    expect((await DELETE(event({ key: "theme", method: "DELETE" }))).status).toBe(429);
    // Other accounts have their own window.
    expect((await put("theme", "dark", "u2")).status).toBe(200);
  });
});

describe("countPrefWrite", () => {
  it("opens a fresh window once the old one has passed", async () => {
    const t0 = new Date("2026-12-13T00:00:00Z");
    for (let i = 0; i < PREF_WRITE_LIMIT; i++) await countPrefWrite(d1, "u1", t0);
    await expect(countPrefWrite(d1, "u1", new Date(t0.getTime() + 1000))).rejects.toMatchObject({ status: 429 });
    await expect(countPrefWrite(d1, "u1", new Date(t0.getTime() + PREF_WRITE_WINDOW_MS))).resolves.toBeUndefined();
  });
});

describe("deleteVaultPrefs", () => {
  it("drops every account's prefs for that vault only", async () => {
    await put("vault:v1:graph.filterMode", "manual");
    await put("vault:v1:graph.filterMode", "manual", "u2");
    await put("vault:v10:graph.filterMode", "manual");
    await put("theme", "dark");
    await deleteVaultPrefs(d1, "v1");
    expect(await getAll()).toEqual({ "vault:v10:graph.filterMode": "manual", theme: "dark" });
    expect(await getAll("u2")).toEqual({});
  });
});

describe("deleteUserVaultPrefs", () => {
  it("drops one account's prefs for that vault only", async () => {
    await put("vault:v1:graph.filterMode", "manual");
    await put("vault:v1:graph.filterMode", "manual", "u2");
    await put("vault:v10:graph.filterMode", "manual");
    await deleteUserVaultPrefs(d1, "u1", "v1");
    expect(await getAll()).toEqual({ "vault:v10:graph.filterMode": "manual" });
    expect(await getAll("u2")).toEqual({ "vault:v1:graph.filterMode": "manual" });
  });
});
