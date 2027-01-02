/** Auth and refusals of /api/decisions…, /api/push… and the live socket (SPEC-CLOUD.md "Decision inbox"). */
import type { RequestEvent } from "@sveltejs/kit";
import { inboxCountSchema, inboxResponseSchema, pushDevicesResponseSchema } from "@brainz/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { fakeD1, seedOwner } from "#lib/server/fake-d1.testutil.ts";
import { GET as live } from "../vaults/[vaultId]/decisions/live/+server";
import { GET as listPush, POST as savePush } from "../push/+server";
import { DELETE as deletePush } from "../push/[id]/+server";
import { GET as list } from "./+server";
import { GET as count } from "./count/+server";
import { PUT as later } from "./later/+server";

let d1: ReturnType<typeof fakeD1>;
let upgraded: Request | null;
const VAULT_DO = {
  idFromName: (n: string) => n,
  get: () => ({
    fetch: async (url: string, init: RequestInit) => {
      upgraded = new Request(url, init);
      return new Response("upgraded");
    },
  }),
};

type Handler = (event: RequestEvent) => Promise<Response> | Response;
const run = (handler: Handler, { user = "u1" as string | null, method = "GET", body = undefined as unknown, headers = {}, params = {} } = {}) => {
  const url = new URL("https://brainz.test/api/x");
  return handler({
    url,
    params,
    locals: { user: user ? { id: user, name: user } : null },
    platform: { env: { DB: d1, VAULT_DO }, context: { waitUntil() {} } },
    // A plain object: `Request` drops forbidden headers such as `origin`.
    request: { method, headers: new Map(Object.entries(headers)), json: async () => body },
  } as unknown as RequestEvent);
};

beforeEach(() => {
  d1 = fakeD1();
  seedOwner(d1);
  d1.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES ('m', 'v1', 'u1', 'owner', 0)`).run();
  upgraded = null;
});

describe("inbox routes", () => {
  it("need a session", async () => {
    for (const h of [list, count, later, listPush, savePush, deletePush]) {
      expect((await run(h as Handler, { user: null, params: { id: "x" } })).status).toBe(401);
    }
  });

  it("answer in the contract's shapes", async () => {
    inboxResponseSchema.parse(await (await run(list as Handler)).json());
    inboxCountSchema.parse(await (await run(count as Handler)).json());
    expect(pushDevicesResponseSchema.parse(await (await run(listPush as Handler)).json()).publicKey).toBeNull();
  });

  it("refuse a bad body, and push while it isn't set up", async () => {
    expect((await run(later as Handler, { method: "PUT", body: { vaultId: "v1", decisionId: "d", until: "tomorrow" } })).status).toBe(400);
    const sub = { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "AA", auth: "AA" }, label: "Phone" };
    expect((await run(savePush as Handler, { method: "POST", body: sub })).status).toBe(503);
  });
});

describe("the live socket route", () => {
  const open = (extra: { user?: string | null; origin?: string; upgrade?: string } = {}) =>
    run(live as Handler, {
      user: extra.user === undefined ? "u1" : extra.user,
      params: { vaultId: "v1" },
      headers: { upgrade: extra.upgrade ?? "websocket", origin: extra.origin ?? "https://brainz.test" },
    });

  it("hands an editor's upgrade to the vault, tagged with who it is", async () => {
    expect((await open()).status).toBe(200);
    expect(upgraded?.headers.get("x-brainz-live-actor")).toBe("user:u1");
  });

  it("refuses another origin, a plain GET, no session, a non-member and a viewer", async () => {
    expect((await open({ origin: "https://evil.test" })).status).toBe(403);
    expect((await open({ upgrade: "" })).status).toBe(426);
    expect((await open({ user: null })).status).toBe(401);
    expect((await open({ user: "u2" })).status).toBe(404);
    d1.db.prepare(`UPDATE vault_member SET role = 'viewer'`).run();
    expect((await open()).status).toBe(403);
    expect(upgraded).toBeNull();
  });
});
