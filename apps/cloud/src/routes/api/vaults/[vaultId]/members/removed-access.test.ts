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

import { approveClaim, claimDbFrom, hashClaimToken, mintClaimToken, placeholderEmail } from "#lib/server/claim.ts";
import { generateApiKey, hashApiKey } from "#lib/server/api-keys.ts";
import { createDb } from "#lib/server/db.ts";
import { applyMigration, fakeD1, seedMember, seedOwner } from "#lib/server/fake-d1.testutil.ts";
import { handleMcpRequest } from "#lib/server/mcp-endpoint.ts";
import * as accountKeys from "../../../account/service-keys/+server.js";
import * as keySelf from "../../../keys/self/+server.js";
import * as serviceVaults from "../../../service/vaults/+server.js";
import * as serviceVault from "../../../service/vaults/[vaultId]/+server.js";
import * as serviceArchive from "../../../service/vaults/[vaultId]/archive/+server.js";
import * as serviceKeys from "../../../service/vaults/[vaultId]/keys/+server.js";
import * as vaultKeys from "../keys/+server.js";
import * as member from "./[userId]/+server.js";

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

  it("a refused removal or demotion of the last owner keeps their keys", async () => {
    const key = await mintKey("bob", "bobs");
    expect((await remove("bob", "bobs", "bob")).status).toBe(409);
    expect((await setRole("bob", "bobs", "bob", "viewer")).status).toBe(409);
    expect(await keyStatus(key)).toBe(200);
  });

  it("two owners leaving at once: only the one who left loses their key", async () => {
    const keys = { alice: await mintKey("alice", "v1"), bob: await mintKey("bob", "v1") };
    const [a, b] = await Promise.all([remove("alice", "v1", "alice"), remove("bob", "v1", "bob")]);
    expect([a.status, b.status].sort()).toEqual([204, 409]);
    expect(await keyStatus(keys.alice)).toBe(a.status === 204 ? 401 : 200);
    expect(await keyStatus(keys.bob)).toBe(b.status === 204 ? 401 : 200);
  });

  it("any write that ends the ownership revokes the keys, not just the member routes", async () => {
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

  it("claiming a workspace into an existing account keeps its agent's keys working, even a vault made meanwhile", async () => {
    seedOwner(d1, "agent", "ws");
    seedMember(d1, "ws", "agent", "owner");
    const key = await mintKey("agent", "ws");
    const token = mintClaimToken();
    const db = claimDbFrom(createDb(d1 as unknown as D1Database));
    const now = new Date();
    d1.db
      .prepare(`UPDATE user SET email = ?, expires_at = ? WHERE id = 'agent'`)
      .run(placeholderEmail("agent"), now.getTime() + 60_000);
    await db.replacePendingClaims({
      id: "claim",
      userId: "agent",
      email: "alice@example.com",
      tokenHash: await hashClaimToken(token),
      createdAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      approvedAt: null,
    });
    // The agent creates one more vault after approval read the list, before its batch.
    let late = "";
    const batch = d1.batch.bind(d1);
    d1.batch = async (statements) => {
      d1.batch = batch;
      d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES ('late', 'agent', 'late', 'late', 1)`).run();
      seedMember(d1, "late", "agent", "owner");
      late = await mintKey("agent", "late");
      return batch(statements);
    };
    expect(await approveClaim(db, token, now, { maxVaultsPerUser: 20 })).toMatchObject({ ok: true, userId: "alice", reconciled: true });
    for (const k of [key, late]) expect(await keyStatus(k)).toBe(200);
    expect(d1.db.prepare(`SELECT vault_id, role FROM vault_member WHERE user_id = 'alice' AND vault_id IN ('ws', 'late') ORDER BY vault_id`).all()).toEqual([
      { vault_id: "late", role: "owner" },
      { vault_id: "ws", role: "owner" },
    ]);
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

  it.each(["removed", "demoted"])("an archive ends when the account that set it is %s, so no owner is stranded", async (how) => {
    const { bearer, vaultId } = await provisioned();
    const bobs = await mintKey("bob", vaultId);
    expect((await call(serviceArchive.POST, { bearer, method: "POST", params: { vaultId } })).status).toBe(200);
    expect(await keyStatus(bobs)).toBe(401);
    if (how === "removed") await remove("bob", vaultId, "alice");
    else await setRole("bob", vaultId, "alice", "editor");
    expect(await keyStatus(bobs)).toBe(200);
  });

  it.each(["removed", "demoted"])("the archive of a %s account ends without reviving a key whose minter is unknown", async (how) => {
    const { bearer, vaultId } = await provisioned();
    const bobs = await mintKey("bob", vaultId);
    const legacy = await mintKey("alice", vaultId);
    // As migration 0023 leaves a dashboard key on a vault others had joined.
    d1.db.prepare(`UPDATE api_key SET created_by = NULL WHERE key_hash = ?`).run(await hashApiKey(legacy));
    expect((await call(serviceArchive.POST, { bearer, method: "POST", params: { vaultId } })).status).toBe(200);
    if (how === "removed") await remove("bob", vaultId, "alice");
    else await setRole("bob", vaultId, "alice", "editor");
    expect(await keyStatus(legacy)).toBe(401);
    expect(await keyStatus(bobs)).toBe(200);
  });

  it("a mint in flight while its key is revoked and the vault archived is a 401", async () => {
    const { vaultId, mint } = await provisioned();
    beforeStatement(/INSERT INTO api_key/i, () => {
      d1.db.prepare(`UPDATE service_key SET revoked_at = 1`).run();
      d1.db.prepare(`UPDATE vault SET archived_at = 1 WHERE id = ?`).run(vaultId);
    });
    expect((await mint()).status).toBe(401);
    expect(keyCount(vaultId)).toBe(0);
  });

  it("an archive in flight while its account is removed changes nothing", async () => {
    const { bearer, vaultId } = await provisioned();
    const bobs = await mintKey("bob", vaultId);
    beforeStatement(/update "vault" set/i, () => {
      d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = ? AND user_id = 'alice'`).run(vaultId);
    });
    expect((await call(serviceArchive.POST, { bearer, method: "POST", params: { vaultId } })).status).toBe(404);
    expect(await keyStatus(bobs)).toBe(200);
  });

  it("a mint in flight while the vault is archived is a 409 and leaves no key", async () => {
    const { vaultId, mint } = await provisioned();
    beforeStatement(/INSERT INTO api_key/i, () => {
      d1.db.prepare(`UPDATE vault SET archived_at = 1 WHERE id = ?`).run(vaultId);
    });
    expect((await mint()).status).toBe(409);
    expect(keyCount(vaultId)).toBe(0);
  });

  it("an owner can't mint on an archived vault either, also not in flight", async () => {
    const { bearer, vaultId } = await provisioned();
    const mint = () => call(vaultKeys.POST, { user: "bob", method: "POST", params: { vaultId }, body: { name: "ci" } });
    beforeStatement(/INSERT INTO api_key/i, () => {
      d1.db.prepare(`UPDATE vault SET archived_at = 1 WHERE id = ?`).run(vaultId);
    });
    expect((await mint()).status).toBe(409);
    expect((await mint()).status).toBe(409);
    expect(keyCount(vaultId)).toBe(0);
    expect((await call(serviceArchive.DELETE, { bearer, method: "DELETE", params: { vaultId } })).status).toBe(200);
    expect((await mint()).status).toBe(201);
  });

  it.each([
    ["out of the key's prefix", "internal-t1", 404],
    ["inside it", "acme-t2", 409],
  ])("a mint or archive in flight while the vault is renamed %s changes nothing", async (_where, slug, status) => {
    const { bearer, vaultId, mint } = await provisioned();
    const rename = (to: string) => () => {
      d1.db.prepare(`UPDATE vault SET slug = ? WHERE id = ?`).run(to, vaultId);
    };
    beforeStatement(/INSERT INTO api_key/i, rename(slug));
    expect((await mint()).status).toBe(status);
    rename("acme-t1")();
    beforeStatement(/update "vault" set/i, rename(slug));
    expect((await call(serviceArchive.POST, { bearer, method: "POST", params: { vaultId } })).status).toBe(status);
    expect(keyCount(vaultId)).toBe(0);
    expect(d1.db.prepare(`SELECT archived_at FROM vault WHERE id = ?`).get(vaultId)).toEqual({ archived_at: null });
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

describe("migration 0023", () => {
  it("fills created_by only where certain, drops keys of removed service accounts, and outlives an old Worker's claim", async () => {
    d1 = fakeD1({ through: 22 });
    const now = Date.now() + 60_000; // after the vaults: no key here was made with its vault
    const vaults = ["solo", "shared", "left", "svc", "gone"];
    for (const v of vaults) seedOwner(d1, `${v}-owner`, v);
    for (const v of vaults) if (v !== "gone") seedMember(d1, v, `${v}-owner`, "owner");
    seedMember(d1, "shared", "solo-owner", "owner");
    seedMember(d1, "gone", "solo-owner", "owner"); // its creator was removed
    // Someone joined "left" and has gone again: the accepted invite remains.
    d1.db
      .prepare(
        `INSERT INTO vault_invite (id, vault_id, email, role, token_hash, invited_by, created_at, expires_at, accepted_at)
         VALUES ('i', 'left', 'x@example.com', 'owner', 'h', 'left-owner', ?, ?, ?)`,
      )
      .run(now, now, now);
    const serviceKey = d1.db.prepare(
      `INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, created_at, vault_prefix) VALUES (?, ?, 'svc', ?, 'bzs_', '[]', ?, ?)`,
    );
    for (const v of ["svc", "gone"]) serviceKey.run(`sk-${v}`, `${v}-owner`, v, now, v);
    const tokens: Record<string, string> = {};
    const addKey = async (id: string, vaultId: string) => {
      tokens[id] = generateApiKey();
      d1.db
        .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, minted_by) VALUES (?, ?, 'k', ?, 'bz_', ?, ?)`)
        .run(id, vaultId, await hashApiKey(tokens[id]), now, vaultId === "svc" || vaultId === "gone" ? `sk-${vaultId}` : null);
    };
    for (const v of vaults) await addKey(v, v);
    // The removed creator's own dashboard key, off only because of their archive.
    tokens.legacy = generateApiKey();
    d1.db
      .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at) VALUES ('legacy', 'gone', 'k', ?, 'bz_', ?)`)
      .run(await hashApiKey(tokens.legacy), now);
    d1.db.prepare(`UPDATE vault SET archived_at = ? WHERE id IN ('gone', 'svc')`).run(now);
    applyMigration(d1, 23);
    // An archive nobody could lift any more is lifted; the other stands.
    expect(d1.db.prepare(`SELECT id FROM vault WHERE archived_at IS NOT NULL`).all()).toEqual([{ id: "svc" }]);
    d1.db.prepare(`UPDATE vault SET archived_at = NULL`).run();
    expect(await keyStatus(tokens.legacy)).toBe(401);
    // The old Worker mints between the migration and the deploy: no created_by.
    await addKey("svc-late", "svc");
    expect(d1.db.prepare(`SELECT id, created_by FROM api_key ORDER BY id`).all()).toEqual([
      { id: "left", created_by: null },
      { id: "shared", created_by: null },
      { id: "solo", created_by: "solo-owner" },
      { id: "svc", created_by: null },
      { id: "svc-late", created_by: null },
    ]);
    for (const id of ["left", "shared", "solo", "svc", "svc-late"]) expect(await keyStatus(tokens[id])).toBe(200);
    // Inviting the removed service account back revives nothing.
    seedMember(d1, "gone", "gone-owner", "owner");
    expect(await keyStatus(tokens.gone)).toBe(401);
    // The old Worker demotes without any cleanup of its own: still for good.
    await addKey("gone-late", "gone");
    d1.db.prepare(`UPDATE vault_member SET role = 'editor' WHERE vault_id = 'gone' AND user_id = 'gone-owner'`).run();
    d1.db.prepare(`UPDATE vault_member SET role = 'owner' WHERE vault_id = 'gone' AND user_id = 'gone-owner'`).run();
    expect(await keyStatus(tokens["gone-late"])).toBe(401);
    // A key a service key minted follows its account, whoever wrote the row.
    seedMember(d1, "svc", "left-owner", "owner");
    expect((await remove("left-owner", "svc", "svc-owner")).status).toBe(204);
    for (const id of ["svc", "svc-late"]) expect(await keyStatus(tokens[id])).toBe(401);
    expect(keyCount("svc")).toBe(0);
    // An old Worker's claim moves the vault and deletes the user: the key lives
    // on as the claimant's, and still goes when they do.
    seedMember(d1, "solo", "left-owner", "owner");
    d1.db.prepare(`UPDATE vault SET owner_id = 'left-owner' WHERE owner_id = 'solo-owner'`).run();
    d1.db.prepare(`DELETE FROM user WHERE id = 'solo-owner'`).run();
    expect(await keyStatus(tokens.solo)).toBe(200);
    seedMember(d1, "solo", "shared-owner", "owner");
    expect((await remove("shared-owner", "solo", "left-owner")).status).toBe(204);
    expect(await keyStatus(tokens.solo)).toBe(401);
  });

  it("credits a key made with its vault to the vault's account, shared or not, and drops it where that account is no longer an owner", async () => {
    d1 = fakeD1({ through: 22 });
    const vaults = ["shared", "claimed", "removed", "demoted"];
    for (const v of vaults) seedOwner(d1, `${v}-owner`, v);
    for (const u of ["co", "claimer"]) seedOwner(d1, u, `${u}-own`);
    for (const v of ["shared", "claimed"]) seedMember(d1, v, `${v}-owner`, "owner");
    seedMember(d1, "demoted", "demoted-owner", "editor");
    for (const v of vaults) seedMember(d1, v, "co", "owner");
    const madeAt = d1.db.prepare(`SELECT created_at FROM vault WHERE id = ?`).pluck();
    const tokens: Record<string, string> = {};
    for (const v of vaults) {
      // The signup key, and one any owner could have made on the dashboard.
      for (const [id, later] of [[v, 0], [`${v}-dashboard`, 1000]] as const) {
        tokens[id] = generateApiKey();
        d1.db
          .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at) VALUES (?, ?, 'k', ?, 'bz_', ?)`)
          .run(id, v, await hashApiKey(tokens[id]), (madeAt.get(v) as number) + later);
      }
    }
    // Claimed into an existing account before the migration.
    d1.db.prepare(`UPDATE vault SET owner_id = 'claimer' WHERE id = 'claimed'`).run();
    d1.db.prepare(`UPDATE vault_member SET user_id = 'claimer' WHERE user_id = 'claimed-owner'`).run();
    applyMigration(d1, 23);
    expect(d1.db.prepare(`SELECT id, created_by FROM api_key ORDER BY id`).all()).toEqual([
      { id: "claimed", created_by: "claimer" },
      { id: "claimed-dashboard", created_by: null },
      { id: "demoted-dashboard", created_by: null },
      { id: "removed-dashboard", created_by: null },
      { id: "shared", created_by: "shared-owner" },
      { id: "shared-dashboard", created_by: null },
    ]);
    for (const id of ["removed", "demoted"]) expect(await keyStatus(tokens[id])).toBe(401);
    for (const v of vaults) expect(await keyStatus(tokens[`${v}-dashboard`])).toBe(200);
    for (const [v, owner] of [["shared", "shared-owner"], ["claimed", "claimer"]] as const) {
      expect(await keyStatus(tokens[v])).toBe(200);
      expect((await remove("co", v, owner)).status).toBe(204);
      expect(await keyStatus(tokens[v])).toBe(401);
      expect(await keyStatus(tokens[`${v}-dashboard`])).toBe(200);
    }
  });
});

/** Raw SQL as the Worker from before migration 0023 writes it, mid-deploy or after a rollback. */
describe("writes from an older Worker follow the same rules", () => {
  const insert = (id: string, vaultId: string, hash: string, createdAt: number) =>
    d1.db
      .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at) VALUES (?, ?, 'k', ?, 'bz_', ?)`)
      .run(id, vaultId, hash, createdAt);
  const madeAt = (vaultId: string) => (d1.db.prepare(`SELECT created_at FROM vault WHERE id = ?`).get(vaultId) as { created_at: number }).created_at;

  it("a key made with its vault (signup, create_vault) is the creator's, and goes when they do", async () => {
    const token = generateApiKey();
    insert("k", "bobs", await hashApiKey(token), madeAt("bobs"));
    expect(d1.db.prepare(`SELECT created_by FROM api_key`).all()).toEqual([{ created_by: "bob" }]);
    expect(await keyStatus(token)).toBe(200);
    seedMember(d1, "bobs", "alice", "owner");
    expect((await remove("alice", "bobs", "bob")).status).toBe(204);
    expect(await keyStatus(token)).toBe(401);
  });

  it("any other key with no minter is refused, on a vault nobody joined too", () => {
    for (const v of ["bobs", "v1"]) expect(() => insert(v, v, v, madeAt(v) + 1)).toThrow("must name its minter");
    // The creator was removed with their mint in flight: not even a matching time makes it bob's.
    d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = 'v1' AND user_id = 'alice'`).run();
    expect(() => insert("left", "v1", "h", madeAt("v1"))).toThrow("must name its minter");
    expect(keyCount("v1") + keyCount("bobs")).toBe(0);
  });

  it("a co-owner whose invite was cancelled as they accepted it, removed while minting, gets no key", async () => {
    // As a Worker from before #84 did it: the cancellation read the invite as
    // pending, the accept committed, then the cancellation deleted the row.
    d1.db
      .prepare(
        `INSERT INTO vault_invite (id, vault_id, email, role, token_hash, invited_by, created_at, expires_at)
         VALUES ('i', 'bobs', 'alice@example.com', 'owner', 'h', 'bob', 1, 2)`,
      )
      .run();
    seedMember(d1, "bobs", "alice", "owner");
    d1.db.prepare(`UPDATE vault_invite SET accepted_at = 2 WHERE id = 'i'`).run();
    d1.db.prepare(`DELETE FROM vault_invite WHERE id = 'i'`).run();
    expect(d1.db.prepare(`SELECT count(*) AS n FROM vault_invite`).get()).toEqual({ n: 0 }); // no trace of alice joining
    expect((await remove("bob", "bobs", "alice")).status).toBe(204);
    expect(() => insert("k", "bobs", "h", Date.now() + 1)).toThrow("must name its minter");
    expect(keyCount("bobs")).toBe(0);
  });

  it("no key lands on an archived vault; making, archiving and unarchiving one still work", () => {
    const at = madeAt("bobs");
    const archive = (value: number | null) => d1.db.prepare(`UPDATE vault SET archived_at = ? WHERE id = 'bobs'`).run(value).changes;
    d1.db
      .prepare(
        `INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, created_at, vault_prefix)
         VALUES ('sk', 'bob', 'svc', 'h', 'bzs_', '[]', 1, 'bobs')`,
      )
      .run();
    const mint = (id: string, createdBy: string | null, mintedBy: string | null) =>
      d1.db
        .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, created_by, minted_by) VALUES (?, 'bobs', 'k', ?, 'bz_', ?, ?, ?)`)
        .run(id, id, at, createdBy, mintedBy);
    expect(archive(1)).toBe(1);
    for (const [by, sk] of [["bob", null], [null, "sk"], [null, null]] as const) {
      expect(() => mint("no", by, sk)).toThrow("archived");
    }
    expect(archive(null)).toBe(1);
    mint("dashboard", "bob", null);
    mint("service", null, "sk");
    expect(keyCount("bobs")).toBe(2);
  });

  it("a removed account's service key can neither mint nor archive", () => {
    d1.db
      .prepare(
        `INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, created_at, vault_prefix)
         VALUES ('sk', 'alice', 'svc', 'h', 'bzs_', '[]', 1, 'v')`,
      )
      .run();
    const mint = d1.db.prepare(
      `INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, minted_by) VALUES (?, 'v1', 'k', ?, 'bz_', 1, 'sk') RETURNING id`,
    );
    const archive = d1.db.prepare(`UPDATE vault SET archived_at = 1 WHERE id = 'v1'`);
    expect(mint.all("before", "h1")).toHaveLength(1);
    d1.db.prepare(`UPDATE vault SET slug = 'internal' WHERE id = 'v1'`).run();
    expect(() => mint.all("renamed", "h3")).toThrow("may not mint on this vault");
    d1.db.prepare(`UPDATE vault SET slug = 'v1' WHERE id = 'v1'`).run();
    expect(archive.run().changes).toBe(1);
    d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = 'v1' AND user_id = 'alice'`).run();
    expect(() => mint.all("after", "h2")).toThrow("may not mint on this vault");
    expect(() => archive.run()).toThrow("does not own this vault");
    expect(keyCount("v1")).toBe(0);
    expect(d1.db.prepare(`SELECT archived_at FROM vault WHERE id = 'v1'`).get()).toEqual({ archived_at: null });
  });
});
