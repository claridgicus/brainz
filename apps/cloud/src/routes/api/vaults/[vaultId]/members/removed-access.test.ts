/**
 * Access never outlives membership (SPEC-CLOUD.md "Wave M", "Keys follow
 * their minter"): the real route handlers and /mcp over the migrated control
 * plane. A removed or demoted owner loses the `bz_` keys they minted, and
 * their service key loses the vault.
 */
import type { RequestEvent } from "@sveltejs/kit";
import type { D1Database } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";

// auth.ts (pulled in via /mcp's magic-link path) imports $app/server at load.
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

import { approveClaim, claimDbFrom, hashClaimToken, mintClaimToken } from "#lib/server/claim.ts";
import { generateApiKey, hashApiKey } from "#lib/server/api-keys.ts";
import { createDb } from "#lib/server/db.ts";
import { applyMigration, fakeD1, seedMember, seedOwner } from "#lib/server/fake-d1.testutil.ts";
import { handleMcpRequest } from "#lib/server/mcp-endpoint.ts";
import * as accountKeys from "../../../account/service-keys/+server";
import * as keySelf from "../../../keys/self/+server";
import * as serviceVaults from "../../../service/vaults/+server";
import * as serviceVault from "../../../service/vaults/[vaultId]/+server";
import * as serviceArchive from "../../../service/vaults/[vaultId]/archive/+server";
import * as serviceKeys from "../../../service/vaults/[vaultId]/keys/+server";
import * as vaultKeys from "../keys/+server";
import * as member from "./[userId]/+server";

type Handler = (event: RequestEvent) => Promise<Response>;

let d1: ReturnType<typeof fakeD1>;

interface CallOpts {
  user?: string;
  bearer?: string;
  method?: string;
  body?: unknown;
  params?: Record<string, string>;
  path?: string;
}

function event(opts: CallOpts): RequestEvent {
  const url = new URL(`http://localhost${opts.path ?? "/api/test"}`);
  const headers: Record<string, string> = {
    "cf-connecting-ip": "203.0.113.9",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const init: RequestInit = { method: opts.method ?? "GET", headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  return {
    locals: { user: opts.user ? { id: opts.user, name: opts.user } : null },
    platform: { env: { DB: d1 }, context: { waitUntil: () => {} } },
    params: opts.params ?? {},
    request: new Request(url, init),
    url,
  } as unknown as RequestEvent;
}

async function call(h: Handler, opts: CallOpts) {
  const res = await h(event(opts));
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, never> | null };
}

/** A dashboard key on `vaultId` minted by `user`'s session. */
async function mintKey(user: string, vaultId: string): Promise<string> {
  const res = await call(vaultKeys.POST, { user, method: "POST", params: { vaultId }, body: { name: "ci" } });
  expect(res.status).toBe(201);
  return String(res.body!.key);
}

const keyStatus = async (bearer: string) => (await call(keySelf.GET, { bearer })).status;
const remove = (user: string, vaultId: string, userId: string) =>
  call(member.DELETE, { user, method: "DELETE", params: { vaultId, userId } });
const setRole = (user: string, vaultId: string, userId: string, role: string) =>
  call(member.PATCH, { user, method: "PATCH", params: { vaultId, userId }, body: { role } });
const keyCount = (vaultId: string) =>
  (d1.db.prepare(`SELECT COUNT(*) AS n FROM api_key WHERE vault_id = ?`).get(vaultId) as { n: number }).n;

/** Run `fn` once, just before the first statement matching `sql` is prepared. */
function beforeStatement(sql: RegExp, fn: () => void) {
  const prepare = d1.prepare.bind(d1);
  let done = false;
  d1.prepare = (query: string) => {
    if (!done && sql.test(query)) {
      done = true;
      fn();
    }
    return prepare(query);
  };
}

beforeEach(() => {
  d1 = fakeD1();
  seedOwner(d1, "alice", "v1");
  seedMember(d1, "v1", "alice", "owner");
  seedOwner(d1, "bob", "bobs");
  seedMember(d1, "bobs", "bob", "owner");
  seedMember(d1, "v1", "bob", "owner");
});

describe("bz_ keys follow their minter", () => {
  it("a removed co-owner's key is a 401 on REST and /mcp/agent; others' keys keep working", async () => {
    const bobs = await mintKey("bob", "v1");
    const alices = await mintKey("alice", "v1");
    const elsewhere = await mintKey("bob", "bobs");
    expect(await keyStatus(bobs)).toBe(200);

    expect((await remove("alice", "v1", "bob")).status).toBe(204);
    expect(await keyStatus(bobs)).toBe(401);
    expect(await keyStatus(alices)).toBe(200);
    expect(await keyStatus(elsewhere)).toBe(200);
    // So its account tools (create_vault) are gone with it.
    const mcp = await handleMcpRequest(
      event({ bearer: bobs, method: "POST", path: "/mcp/agent", body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } }),
      "agent",
    );
    expect(mcp.status).toBe(401);

    // Re-adding the person never brings an old key back.
    seedMember(d1, "v1", "bob", "owner");
    expect(await keyStatus(bobs)).toBe(401);
  });

  it("demoting an owner revokes the keys they minted, for good", async () => {
    for (const role of ["editor", "viewer"]) {
      const bobs = await mintKey("bob", "v1");
      expect((await setRole("alice", "v1", "bob", role)).status).toBe(200);
      expect(await keyStatus(bobs)).toBe(401);
      expect((await setRole("alice", "v1", "bob", "owner")).status).toBe(200);
      expect(await keyStatus(bobs)).toBe(401);
    }
  });

  it("the check is live: a key whose minter's owner row is gone is refused even if it was not deleted", async () => {
    const bobs = await mintKey("bob", "v1");
    d1.db.prepare(`UPDATE vault_member SET role = 'editor' WHERE vault_id = 'v1' AND user_id = 'bob'`).run();
    expect(await keyStatus(bobs)).toBe(401);
  });

  it("a mint in flight while its minter is removed leaves no key", async () => {
    beforeStatement(/INSERT INTO api_key/i, () => {
      d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = 'v1' AND user_id = 'bob'`).run();
    });
    const res = await call(vaultKeys.POST, { user: "bob", method: "POST", params: { vaultId: "v1" }, body: { name: "ci" } });
    expect(res.status).toBe(404);
    expect(keyCount("v1")).toBe(0);
  });

  it("claiming a workspace into an existing account keeps its agent's key working", async () => {
    seedOwner(d1, "agent", "ws");
    seedMember(d1, "ws", "agent", "owner");
    const key = await mintKey("agent", "ws");
    const token = mintClaimToken();
    const db = claimDbFrom(createDb(d1 as unknown as D1Database));
    const now = new Date();
    await db.insertClaim({
      id: "claim",
      userId: "agent",
      email: "alice@example.com",
      tokenHash: await hashClaimToken(token),
      createdAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      approvedAt: null,
    });
    expect(await approveClaim(db, token, now)).toMatchObject({ ok: true, userId: "alice", reconciled: true });
    expect(await keyStatus(key)).toBe(200);
  });
});

describe("service keys follow their account's membership", () => {
  async function provisioned() {
    const sk = await call(accountKeys.POST, {
      user: "alice",
      method: "POST",
      body: { name: "svc", scopes: ["vaults:create", "keys:mint", "vaults:read-meta"], vaultPrefix: "acme-" },
    });
    const bearer = String(sk.body!.key);
    const made = await call(serviceVaults.POST, { bearer, method: "POST", body: { name: "T1", slug: "acme-t1" } });
    expect(made.status).toBe(201);
    const vaultId = String(made.body!.id);
    seedMember(d1, vaultId, "bob", "owner");
    const mint = () =>
      call(serviceKeys.POST, { bearer, method: "POST", params: { vaultId }, body: { role: "editor", label: "x" } });
    const listed = async () => ((await call(serviceVaults.GET, { bearer })).body!.vaults as { id: string }[]).map((v) => v.id);
    return { bearer, vaultId, mint, listed };
  }

  it.each(["removed", "demoted"])("a %s creator's service key can't reach the vault, and its vault keys stop", async (how) => {
    const { bearer, vaultId, mint, listed } = await provisioned();
    const minted = await mint();
    expect(minted.status).toBe(201);
    expect(await listed()).toEqual([vaultId]);

    if (how === "removed") expect((await remove("bob", vaultId, "alice")).status).toBe(204);
    else expect((await setRole("bob", vaultId, "alice", "editor")).status).toBe(200);

    expect((await mint()).status).toBe(404);
    expect((await call(serviceVault.GET, { bearer, params: { vaultId } })).status).toBe(404);
    expect((await call(serviceArchive.POST, { bearer, method: "POST", params: { vaultId } })).status).toBe(404);
    expect(await listed()).toEqual([]);
    expect(await keyStatus(String(minted.body!.key))).toBe(401);
    expect(keyCount(vaultId)).toBe(0);
  });

  it("a service mint in flight while its account is removed leaves no key", async () => {
    const { vaultId, mint } = await provisioned();
    beforeStatement(/INSERT INTO api_key/i, () => {
      d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = ? AND user_id = 'alice'`).run(vaultId);
    });
    expect((await mint()).status).toBe(404);
    expect(keyCount(vaultId)).toBe(0);
  });
});

describe("migration 0021 backfills created_by only where the minter is certain", () => {
  it("service-minted keys and vaults nobody joined; NULL otherwise, and those keep working", async () => {
    d1 = fakeD1({ through: 20 });
    const now = Date.now();
    for (const v of ["solo", "shared", "left", "svc"]) seedOwner(d1, `${v}-owner`, v);
    for (const v of ["solo", "shared", "left", "svc"]) seedMember(d1, v, `${v}-owner`, "owner");
    seedMember(d1, "shared", "solo-owner", "owner");
    // Someone joined "left" and has gone again: the accepted invite remains.
    d1.db
      .prepare(
        `INSERT INTO vault_invite (id, vault_id, email, role, token_hash, invited_by, created_at, expires_at, accepted_at)
         VALUES ('i', 'left', 'x@example.com', 'owner', 'h', 'left-owner', ?, ?, ?)`,
      )
      .run(now, now, now);
    d1.db
      .prepare(
        `INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, created_at)
         VALUES ('sk', 'svc-owner', 'svc', 'h', 'bzs_', '[]', ?)`,
      )
      .run(now);
    const tokens: Record<string, string> = {};
    for (const v of ["solo", "shared", "left", "svc"]) {
      tokens[v] = generateApiKey();
      d1.db
        .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, minted_by) VALUES (?, ?, 'k', ?, 'bz_', ?, ?)`)
        .run(v, v, await hashApiKey(tokens[v]), now, v === "svc" ? "sk" : null);
    }
    applyMigration(d1, 21);
    expect(d1.db.prepare(`SELECT id, created_by FROM api_key ORDER BY id`).all()).toEqual([
      { id: "left", created_by: null },
      { id: "shared", created_by: null },
      { id: "solo", created_by: "solo-owner" },
      { id: "svc", created_by: "svc-owner" },
    ]);
    for (const v of Object.keys(tokens)) expect(await keyStatus(tokens[v])).toBe(200);
    // Deleting an account takes the keys it minted, never leaving them unattributed.
    d1.db.prepare(`DELETE FROM user WHERE id = 'solo-owner'`).run();
    expect(await keyStatus(tokens.solo)).toBe(401);
  });
});
