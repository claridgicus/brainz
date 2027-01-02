/**
 * Terminal device login (SPEC-CLOUD.md "Terminal device login"): the real
 * route handlers and the /device page's load and actions over the migrated
 * control plane (better-sqlite3 via fakeD1).
 */
import type { D1Database } from "@cloudflare/workers-types";
import type { RequestEvent } from "@sveltejs/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiKeyCreateResponseSchema,
  deviceCodeRequestSchema,
  deviceCodeResponseSchema,
  deviceTokenErrorSchema,
  deviceTokenListResponseSchema,
  deviceTokenResponseSchema,
  serviceKeyCreateResponseSchema,
} from "@brainz/contracts";
import {
  DEVICE_ENTER_LIMIT,
  DEVICE_START_GLOBAL_LIMIT,
  DEVICE_START_LIMIT,
  generateUserCode,
  MAX_DEVICE_TOKENS_PER_USER,
  normalizeUserCode,
  purgeDeviceLogins,
} from "#lib/server/device-login.ts";
import { fakeD1, seedMember, seedOwner } from "#lib/server/fake-d1.testutil.ts";
import * as page from "../../device/+page.server";
import * as deviceTokens from "../account/device-tokens/+server";
import * as deviceToken from "../account/device-tokens/[tokenId]/+server";
import * as serviceKeys from "../account/service-keys/+server";
import * as serviceKey from "../account/service-keys/[keyId]/+server";
import * as serviceKeyRotate from "../account/service-keys/[keyId]/rotate/+server";
import * as vaultKey from "../keys/[keyId]/+server";
import * as keySelf from "../keys/self/+server";
import * as vaults from "../vaults/+server";
import * as vault from "../vaults/[vaultId]/+server";
import * as concepts from "../vaults/[vaultId]/concepts/+server";
import * as vaultKeys from "../vaults/[vaultId]/keys/+server";
import * as members from "../vaults/[vaultId]/members/+server";
import * as member from "../vaults/[vaultId]/members/[userId]/+server";
import * as code from "./code/+server";
import * as token from "./token/+server";

// auth.ts imports $app/server, which exists only in the SvelteKit runtime.
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

type Handler = (event: RequestEvent) => Promise<Response>;
interface Opts {
  user?: string;
  bearer?: string;
  method?: string;
  body?: unknown;
  form?: Record<string, string>;
  params?: Record<string, string>;
  path?: string;
  ip?: string | null;
}

const T0 = Date.UTC(2027, 0, 1, 12);
let d1: ReturnType<typeof fakeD1>;

function event(o: Opts): RequestEvent {
  const url = new URL(o.path ?? "/api/test", "http://localhost");
  const headers: Record<string, string> = {};
  if (o.ip !== null) headers["cf-connecting-ip"] = o.ip ?? "203.0.113.9";
  if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
  let body: BodyInit | undefined;
  if (o.form) body = new URLSearchParams(o.form);
  else if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
  }
  return {
    locals: { user: o.user ? { id: o.user, name: o.user, email: `${o.user}@example.com` } : null },
    platform: {
      env: { DB: d1, BETTER_AUTH_SECRET: "test-secret", BETTER_AUTH_URL: "https://brainz.example" },
      context: { waitUntil: () => {} },
    },
    params: o.params ?? {},
    request: new Request(url, { method: o.method ?? (body === undefined ? "GET" : "POST"), headers, body }),
    url,
  } as unknown as RequestEvent;
}

async function call(h: Handler, o: Opts) {
  const res = await h(event(o));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const start = async (clientName = "brainz CLI on box", ip?: string) =>
  deviceCodeResponseSchema.parse((await call(code.POST, { body: { clientName }, ip })).json);
const poll = (device_code: string) => call(token.POST, { body: { device_code } });
const pollError = async (device_code: string) => {
  const res = await poll(device_code);
  expect(res.status).toBe(400);
  return deviceTokenErrorSchema.parse(res.json).error;
};
const act = (name: "approve" | "deny", user: string | undefined, userCode: string, account = user ?? "") =>
  (page.actions[name] as (e: unknown) => Promise<unknown>)(event({ user, form: { code: userCode, account }, path: "/device" }));
const review = (user: string | undefined, userCode?: string) =>
  (page.load as (e: unknown) => Promise<unknown>)(
    event({ user, path: userCode === undefined ? "/device" : `/device?code=${encodeURIComponent(userCode)}` }),
  );
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

async function signIn(user = "u1", name?: string) {
  const c = await start(name);
  expect(await act("approve", user, c.user_code)).toMatchObject({ decided: "approved" });
  const res = await poll(c.device_code);
  expect(res.status).toBe(200);
  return deviceTokenResponseSchema.parse(res.json);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  d1 = fakeD1();
  for (const [user, id] of [["u1", "v1"], ["u2", "v2"]] as const) {
    seedOwner(d1, user, id);
    d1.db
      .prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES (?, ?, ?, 'owner', ?)`)
      .run(`m-${id}`, id, user, T0);
  }
});
afterEach(() => vi.useRealTimers());

describe("the flow", () => {
  it("issues codes, waits, and hands the approved client one token", async () => {
    const c = await start();
    expect(c).toMatchObject({
      verification_uri: "https://brainz.example/device",
      verification_uri_complete: `https://brainz.example/device?code=${c.user_code}`,
      expires_in: 600,
      interval: 5,
    });
    expect(await pollError(c.device_code)).toBe("authorization_pending");

    expect(await review("u1", c.user_code.toLowerCase().replace("-", " "))).toMatchObject({
      status: "review",
      userCode: c.user_code,
      request: { clientName: "brainz CLI on box", ip: "203.0.113.9", createdAt: new Date(T0).toISOString() },
    });
    // Looking at a request approves nothing.
    later(5);
    expect(await pollError(c.device_code)).toBe("authorization_pending");

    expect(await act("approve", "u1", c.user_code)).toEqual({ decided: "approved", clientName: "brainz CLI on box" });
    const first = await poll(c.device_code);
    expect(first.status).toBe(200);
    expect(deviceTokenResponseSchema.parse(first.json).account_email).toBe("u1@example.com");
    expect(await pollError(c.device_code)).toBe("invalid_grant");
  });

  it("gives concurrent polls a single token", async () => {
    const c = await start();
    await act("approve", "u1", c.user_code);
    const results = await Promise.all([poll(c.device_code), poll(c.device_code), poll(c.device_code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    expect(d1.db.prepare(`SELECT count(*) AS n FROM device_token`).get()).toEqual({ n: 1 });
  });

  it("tells a denied client so, and a decision can't be changed", async () => {
    const c = await start();
    expect(await act("deny", "u1", c.user_code)).toMatchObject({ decided: "denied" });
    expect(await pollError(c.device_code)).toBe("access_denied");
    expect(await act("approve", "u1", c.user_code)).toMatchObject({ status: 404 });
  });

  it("expires after ten minutes, even once approved", async () => {
    const pending = await start();
    const approved = await start();
    await act("approve", "u1", approved.user_code);
    later(600);
    expect(await pollError(pending.device_code)).toBe("expired_token");
    expect(await pollError(approved.device_code)).toBe("expired_token");
    expect(await act("approve", "u1", pending.user_code)).toMatchObject({ status: 404 });
    expect(await review("u1", pending.user_code)).toMatchObject({ status: "enter", error: expect.stringContaining("expired") });
  });

  it("slows a fast client down, five seconds at a time", async () => {
    const c = await start();
    expect(await pollError(c.device_code)).toBe("authorization_pending");
    later(1);
    expect(await pollError(c.device_code)).toBe("slow_down");
    later(5); // the interval is 10 s now
    expect(await pollError(c.device_code)).toBe("slow_down");
    later(15);
    expect(await pollError(c.device_code)).toBe("authorization_pending");
  });

  it("refuses an unknown device code", async () => {
    expect(await pollError("bzdc_nope")).toBe("invalid_grant");
  });
});

describe("approval", () => {
  it("needs a session: the page sends you to /login and back, the actions refuse", async () => {
    const c = await start();
    await expect(review(undefined, c.user_code)).rejects.toMatchObject({
      status: 303,
      location: `/login?next=${encodeURIComponent(`/device?code=${c.user_code}`)}`,
    });
    expect(await act("approve", undefined, c.user_code)).toMatchObject({ status: 401 });
    expect(await pollError(c.device_code)).toBe("authorization_pending");
  });

  it("limits how many codes an account can try, right or wrong", async () => {
    const c = await start();
    for (let i = 0; i < DEVICE_ENTER_LIMIT; i++) await act("approve", "u1", generateUserCode());
    expect(await act("approve", "u1", c.user_code)).toMatchObject({ status: 429 });
    expect(await review("u1", c.user_code)).toMatchObject({ status: "enter", error: expect.stringContaining("Too many") });
    // Someone else isn't held up by it.
    expect(await act("approve", "u2", c.user_code)).toMatchObject({ decided: "approved" });
  });

  it("caps signed-in devices, counting codes approved but not collected yet", async () => {
    const insert = d1.db.prepare(
      `INSERT INTO device_token (id, user_id, name, token_hash, token_prefix, created_at) VALUES (?, 'u1', 'x', ?, 'bzd_x…', 0)`,
    );
    for (let i = 1; i < MAX_DEVICE_TOKENS_PER_USER; i++) insert.run(`t${i}`, `h${i}`);
    const [a, b] = [await start(), await start()];
    expect(await act("approve", "u1", a.user_code)).toMatchObject({ decided: "approved" });
    expect(await act("approve", "u1", b.user_code)).toMatchObject({
      status: 403,
      data: { error: expect.stringContaining("Revoke one") },
    });
    expect(await act("deny", "u1", b.user_code)).toMatchObject({ decided: "denied" });
  });
});

describe("requesting codes", () => {
  it("is limited per IP, and an IPv6 /48 is one", async () => {
    for (let i = 0; i < DEVICE_START_LIMIT; i++) await start("x", `2001:db8:1:${i.toString(16)}::1`);
    expect((await call(code.POST, { body: { clientName: "x" }, ip: "2001:db8:1:ffff::1" })).status).toBe(429);
    expect((await call(code.POST, { body: { clientName: "x" }, ip: "2001:db8:2::1" })).status).toBe(200);
    later(3601);
    expect((await call(code.POST, { body: { clientName: "x" }, ip: "2001:db8:1::1" })).status).toBe(200);
  });

  it("is limited overall, whoever asks", async () => {
    const insert = d1.db.prepare(`INSERT INTO device_login_event (id, bucket, created_at) VALUES (?, ?, ?)`);
    d1.db.transaction(() => {
      for (let i = 1; i < DEVICE_START_GLOBAL_LIMIT; i++) insert.run(`e${i}`, `start:${i}`, T0);
    })();
    const ask = (ip: string) => call(code.POST, { body: { clientName: "x" }, ip });
    const both = await Promise.all([ask("198.51.100.1"), ask("198.51.100.2")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
  });

  it("refuses names that could disguise the approval screen", () => {
    for (const clientName of ["", "  ", "a\nb", "a\u202eb", "a\u200bb", "a\u2028b", "\ufe0f", "\u3164", "x".repeat(81)]) {
      expect(deviceCodeRequestSchema.safeParse({ clientName }).success, JSON.stringify(clientName)).toBe(false);
    }
    expect(deviceCodeRequestSchema.safeParse({ clientName: "brainz CLI on Zoë's box" }).success).toBe(true);
  });

  it("makes codes people can type, and reads them however they are typed", () => {
    const c = generateUserCode();
    expect(c).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(normalizeUserCode(` ${c.toLowerCase().replace("-", "")} `)).toBe(c);
    for (const bad of ["", "BCDF", "BCDF-GHJA", "BCDF-GHJKL"]) expect(normalizeUserCode(bad)).toBeNull();
  });
});

describe("at rest", () => {
  it("stores no code or token in the clear, nor a plain hash of the short user code", async () => {
    const c = await start();
    await act("approve", "u1", c.user_code);
    const issued = deviceTokenResponseSchema.parse((await poll(c.device_code)).json);
    const dump = JSON.stringify([
      d1.db.prepare(`SELECT * FROM device_code`).all(),
      d1.db.prepare(`SELECT * FROM device_token`).all(),
    ]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(c.user_code));
    for (const secret of [c.device_code, c.user_code, issued.access_token, Buffer.from(digest).toString("hex")]) {
      expect(dump).not.toContain(secret);
    }
  });

  it("purges expired codes and old rate-limit rows, and keeps tokens", async () => {
    await signIn();
    await start();
    later(3601);
    await purgeDeviceLogins(d1 as unknown as D1Database, new Date());
    const n = (table: string) => (d1.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect([n("device_code"), n("device_login_event"), n("device_token")]).toEqual([0, 0, 1]);
  });
});

describe("what a token can do", () => {
  it("lists and creates vaults, and manages keys, as its account", async () => {
    const { access_token: bearer } = await signIn();
    expect((await call(vaults.GET, { bearer })).json.vaults.map((v: { id: string }) => v.id)).toEqual(["v1"]);
    expect((await call(vaults.POST, { bearer, body: { name: "new", slug: "new" } })).status).toBe(201);

    const params = { vaultId: "v1" };
    const key = apiKeyCreateResponseSchema.parse((await call(vaultKeys.POST, { bearer, params, body: { name: "k" } })).json);
    expect((await call(vaultKeys.GET, { bearer, params })).json.keys).toHaveLength(1);
    expect((await call(vaultKey.DELETE, { bearer, method: "DELETE", params: { keyId: key.id } })).status).toBe(204);

    const sk = serviceKeyCreateResponseSchema.parse(
      (await call(serviceKeys.POST, { bearer, body: { name: "s", scopes: ["vaults:create"], vaultPrefix: "nf-" } })).json,
    );
    expect((await call(serviceKeys.GET, { bearer })).json.keys).toHaveLength(1);
    const rotated = await call(serviceKeyRotate.POST, { bearer, params: { keyId: sk.id }, body: { keyPrefix: sk.keyPrefix } });
    expect(rotated.status).toBeLessThan(300);
  });

  it("doesn't reach another account", async () => {
    const { access_token: bearer } = await signIn();
    expect((await call(vaultKeys.GET, { bearer, params: { vaultId: "v2" } })).status).toBe(404);
    expect((await call(vaultKeys.POST, { bearer, params: { vaultId: "v2" }, body: { name: "k" } })).status).toBe(404);
  });

  it("needs the owner role to manage keys", async () => {
    d1.db
      .prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES ('e', 'v2', 'u1', 'editor', 0)`)
      .run();
    const { access_token: bearer } = await signIn();
    expect((await call(vaultKeys.POST, { bearer, params: { vaultId: "v2" }, body: { name: "k" } })).status).toBe(403);
  });

  it("is a 401 for vault content, vault settings, members, other tokens and service-key revokes", async () => {
    const { access_token: bearer, token_id } = await signIn();
    const params = { vaultId: "v1" };
    const refused: [Handler, Opts][] = [
      [concepts.GET, { params }],
      [vault.GET, { params }],
      [vault.DELETE, { params, method: "DELETE" }],
      [members.GET, { params }],
      [keySelf.GET, {}],
      [deviceTokens.GET, {}],
      [deviceToken.DELETE, { method: "DELETE", params: { tokenId: token_id } }],
      [serviceKey.DELETE, { method: "DELETE", params: { keyId: "x" } }],
    ];
    for (const [handler, o] of refused) expect((await call(handler, { ...o, bearer })).status).toBe(401);
  });

  it("stops with an expired workspace", async () => {
    const { access_token: bearer } = await signIn();
    d1.db.prepare(`UPDATE user SET expires_at = ? WHERE id = 'u1'`).run(T0 - 1);
    expect((await call(vaults.GET, { bearer })).status).toBe(401);
  });
});

describe("vault keys a token makes follow its account", () => {
  const v1 = { vaultId: "v1" };
  const mint = (bearer: string) => call(vaultKeys.POST, { bearer, params: v1, body: { name: "k" } });
  const keyWorks = async (bearer: string) => (await call(keySelf.GET, { bearer })).status;
  const makers = () => d1.db.prepare(`SELECT created_by FROM api_key WHERE vault_id = 'v1'`).pluck().all();
  const end = {
    removed: () => call(member.DELETE, { user: "u1", method: "DELETE", params: { ...v1, userId: "u2" } }),
    demoted: () => call(member.PATCH, { user: "u1", method: "PATCH", params: { ...v1, userId: "u2" }, body: { role: "editor" } }),
  };

  it.each([["removed", 204, 404], ["demoted", 200, 403]] as const)(
    "a co-owner who is %s loses the key and can't make another",
    async (how, changed, refused) => {
      seedMember(d1, "v1", "u2", "owner");
      const bearer = (await signIn("u2")).access_token;
      const key = apiKeyCreateResponseSchema.parse((await mint(bearer)).json).key;
      expect(makers()).toEqual(["u2"]);
      expect(await keyWorks(key)).toBe(200);

      expect((await end[how]()).status).toBe(changed);
      expect(makers()).toEqual([]);
      expect(await keyWorks(key)).toBe(401);
      expect((await mint(bearer)).status).toBe(refused);
      expect((await call(vaultKeys.GET, { bearer, params: v1 })).status).toBe(refused);

      // Ownership given back revives no key, but a new one can be made.
      if (how === "removed") seedMember(d1, "v1", "u2", "owner");
      else d1.db.prepare(`UPDATE vault_member SET role = 'owner' WHERE vault_id = 'v1' AND user_id = 'u2'`).run();
      expect(await keyWorks(key)).toBe(401);
      expect((await mint(bearer)).status).toBe(201);
    },
  );

  it("one removed while the key is being made gets none", async () => {
    seedMember(d1, "v1", "u2", "owner");
    const bearer = (await signIn("u2")).access_token;
    const prepare = d1.prepare.bind(d1);
    const spy = vi.spyOn(d1, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("INSERT INTO api_key")) d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = 'v1' AND user_id = 'u2'`).run();
      return prepare(sql);
    });
    expect((await mint(bearer)).status).toBe(404);
    spy.mockRestore();
    expect(makers()).toEqual([]);
  });

  it("an archived vault takes no new key", async () => {
    const bearer = (await signIn()).access_token;
    d1.db.prepare(`UPDATE vault SET archived_at = 1 WHERE id = 'v1'`).run();
    expect((await mint(bearer)).status).toBe(409);
    expect(makers()).toEqual([]);
  });
});

describe("revoking", () => {
  it("logs out with the token itself, once", async () => {
    const { access_token: bearer } = await signIn();
    expect((await call(token.DELETE, { bearer, method: "DELETE" })).status).toBe(204);
    expect((await call(vaults.GET, { bearer })).status).toBe(401);
    expect((await call(token.DELETE, { bearer, method: "DELETE" })).status).toBe(401);
  });

  it("decides only for the account the page named", async () => {
    const c = await start();
    expect(await review("u1", c.user_code)).toMatchObject({ status: "review", userId: "u1", userEmail: "u1@example.com" });
    // Another tab signed in as u2 meanwhile.
    for (const name of ["approve", "deny"] as const) {
      expect(await act(name, "u2", c.user_code, "u1")).toMatchObject({ status: 409 });
      expect(await act(name, "u2", c.user_code, "")).toMatchObject({ status: 409 });
    }
    later(5);
    expect(await pollError(c.device_code)).toBe("authorization_pending");
  });

  it("slows down polls that arrive together", async () => {
    const c = await start();
    later(5);
    const both = await Promise.all([pollError(c.device_code), pollError(c.device_code)]);
    expect(both.sort()).toEqual(["authorization_pending", "slow_down"]);
  });

  it("lists an approval before the device collects it, and revoking it stops the device", async () => {
    const c = await start("wrong terminal");
    await act("approve", "u1", c.user_code);
    const list = async (user: string) =>
      deviceTokenListResponseSchema.parse((await call(deviceTokens.GET, { user })).json).tokens;
    const [approved] = await list("u1");
    expect(approved).toMatchObject({ name: "wrong terminal", pending: true });
    expect(await list("u2")).toEqual([]);

    const del = (user: string) =>
      call(deviceToken.DELETE, { user, method: "DELETE", params: { tokenId: approved!.id } });
    expect((await del("u2")).status).toBe(404);
    expect((await del("u1")).status).toBe(204);
    expect(await list("u1")).toEqual([]);
    expect(await pollError(c.device_code)).toBe("access_denied");
  });

  it("revokes with the id it was approved under once the device has collected its token", async () => {
    const c = await start();
    await act("approve", "u1", c.user_code);
    const before = deviceTokenListResponseSchema.parse((await call(deviceTokens.GET, { user: "u1" })).json).tokens;
    const { access_token: bearer } = deviceTokenResponseSchema.parse((await poll(c.device_code)).json);
    const after = deviceTokenListResponseSchema.parse((await call(deviceTokens.GET, { user: "u1" })).json).tokens;
    expect(after.map((t) => [t.id, t.pending])).toEqual([[before[0]!.id, false]]);
    await call(deviceToken.DELETE, { user: "u1", method: "DELETE", params: { tokenId: before[0]!.id } });
    expect((await call(vaults.GET, { bearer })).status).toBe(401);
    expect(await pollError(c.device_code)).toBe("invalid_grant");
  });

  it("lists devices to their owner's session and revokes one at once", async () => {
    const one = await signIn("u1", "laptop");
    later(60);
    const two = await signIn("u1", "server");
    await call(vaults.GET, { bearer: one.access_token });
    const { tokens } = deviceTokenListResponseSchema.parse((await call(deviceTokens.GET, { user: "u1" })).json);
    expect(tokens.map((t) => [t.name, t.lastUsedAt !== null])).toEqual([["server", false], ["laptop", true]]);
    expect(JSON.stringify(tokens)).not.toContain(one.access_token);

    const del = (user: string) =>
      call(deviceToken.DELETE, { user, method: "DELETE", params: { tokenId: one.token_id } });
    expect((await del("u2")).status).toBe(404);
    expect((await del("u1")).status).toBe(204);
    expect((await call(vaults.GET, { bearer: one.access_token })).status).toBe(401);
    expect((await call(vaults.GET, { bearer: two.access_token })).status).toBe(200);
  });
});
