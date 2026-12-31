/**
 * Service provisioning (SPEC-CLOUD.md "Service provisioning"): the real route
 * handlers over the migrated control plane (better-sqlite3 via fakeD1).
 *
 * Covers minting `bzs_` keys in settings, creating vaults and minting
 * vault-scoped `bz_` keys with them, the audit log and rate limit, and the
 * required isolation guarantees:
 * - a vault-scoped key can't touch another vault;
 * - a service key can't read vault content (every vault route refuses it);
 * - a prefix-restricted key can't create or reach vaults outside its prefix;
 * - a service key never reaches the account's personal vaults, nor another
 *   account's service vaults.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  serviceKeyCreateResponseSchema,
  serviceKeyEventListResponseSchema,
  serviceKeyListResponseSchema,
  serviceSelfResponseSchema,
  serviceVaultKeyCreateResponseSchema,
  serviceVaultKeyListResponseSchema,
  serviceVaultListResponseSchema,
  serviceVaultSchema,
} from "@brainz/contracts";
import { slugify } from "@brainz/engine";
import type { D1Database } from "@cloudflare/workers-types";
import { approveClaim, claimDbFrom, hashClaimToken, mintClaimToken, placeholderEmail } from "#lib/server/claim.ts";
import { createDb } from "#lib/server/db.ts";
import { fakeD1, seedOwner } from "#lib/server/fake-d1.testutil.ts";
import * as personalVaults from "../vaults/+server";
import * as personalVault from "../vaults/[vaultId]/+server";
import * as accountKeys from "../account/service-keys/+server";
import * as accountKey from "../account/service-keys/[keyId]/+server";
import * as accountKeyRotate from "../account/service-keys/[keyId]/rotate/+server";
import * as accountKeyEvents from "../account/service-keys/[keyId]/events/+server";
import * as sessionKey from "../keys/[keyId]/+server";
import * as keySelf from "../keys/self/+server";
import * as vaultConcepts from "../vaults/[vaultId]/concepts/+server";
import * as vaultKeysSession from "../vaults/[vaultId]/keys/+server";
import * as self from "./self/+server";
import * as vaults from "./vaults/+server";
import * as vault from "./vaults/[vaultId]/+server";
import * as archive from "./vaults/[vaultId]/archive/+server";
import * as keys from "./vaults/[vaultId]/keys/+server";
import * as key from "./vaults/[vaultId]/keys/[keyId]/+server";

type Handler = (event: RequestEvent) => Promise<Response>;

let d1: ReturnType<typeof fakeD1>;
let env: Record<string, unknown>;

/** The VaultDO is never reached by these tests: any call fails loudly. */
const VAULT_DO = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async () => {
      throw new Error("VaultDO must not be reached");
    },
  }),
};

function event(opts: {
  user?: string;
  bearer?: string;
  method?: string;
  body?: unknown;
  params?: Record<string, string>;
  query?: string;
}): RequestEvent {
  const url = new URL(`http://localhost/api/test${opts.query ?? ""}`);
  const headers: Record<string, string> = { "cf-connecting-ip": "203.0.113.9" };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const init: RequestInit = { method: opts.method ?? "GET", headers };
  if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  return {
    locals: { user: opts.user ? { id: opts.user, name: opts.user } : null },
    platform: { env: { DB: d1, VAULT_DO, ...env }, context: { waitUntil: () => {} } },
    params: opts.params ?? {},
    request: new Request(url, init),
    url,
  } as unknown as RequestEvent;
}

async function call(h: Handler, opts: Parameters<typeof event>[0]) {
  const res = await h(event(opts));
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

const ALL = ["vaults:create", "keys:mint", "vaults:read-meta"];

let keySeq = 0;

/** Mint a service key; unless the body names one, it gets its own fresh prefix (`k<n>-`). */
async function mintServiceKey(user: string, body: Record<string, unknown> = {}) {
  const res = await call(accountKeys.POST, {
    user,
    method: "POST",
    body: { name: "new-funneled", scopes: ALL, vaultPrefix: `k${++keySeq}-`, ...body },
  });
  expect(res.status).toBe(201);
  return serviceKeyCreateResponseSchema.parse(res.body);
}

/** Create a service vault; without a slug, the name's slug is put inside the key's prefix. */
async function createServiceVault(sk: { key: string; vaultPrefix: string | null }, body: Record<string, unknown>) {
  const withSlug = body.slug === undefined && typeof body.name === "string" ? { ...body, slug: `${sk.vaultPrefix ?? ""}${slugify(body.name)}` } : body;
  return call(vaults.POST, { bearer: sk.key, method: "POST", body: withSlug });
}

async function mintVaultKey(bearer: string, vaultId: string, role: "viewer" | "editor") {
  const res = await call(keys.POST, { bearer, method: "POST", params: { vaultId }, body: { role, label: `${role} key` } });
  expect(res.status).toBe(201);
  return serviceVaultKeyCreateResponseSchema.parse(res.body);
}

const rows = (sql: string, ...args: unknown[]) => d1.db.prepare(sql).all(...args) as Record<string, unknown>[];

beforeEach(() => {
  d1 = fakeD1();
  env = {};
  seedOwner(d1, "u1", "personal"); // u1's personal (dashboard) vault
  seedOwner(d1, "u2", "other-personal");
});

describe("service keys in settings (session only)", () => {
  it("mints, lists and revokes; only the hash is stored and the plaintext is shown once", async () => {
    expect((await call(accountKeys.POST, { method: "POST", body: { name: "x", scopes: ALL } })).status).toBe(401);
    const created = await mintServiceKey("u1", { vaultPrefix: "nf-store-*" });
    expect(created.key).toMatch(/^bzs_[A-Za-z0-9]{32}$/);
    expect(created.vaultPrefix).toBe("nf-store-");
    expect(created.scopes).toEqual([...ALL].sort());
    const [row] = rows(`SELECT * FROM service_key WHERE id = ?`, created.id);
    expect(row.key_hash).not.toContain(created.key);
    expect(JSON.stringify(row)).not.toContain(created.key);

    const listed = serviceKeyListResponseSchema.parse((await call(accountKeys.GET, { user: "u1" })).body);
    expect(listed.keys.map((k) => k.id)).toEqual([created.id]);
    expect(JSON.stringify(listed)).not.toContain(created.key);
    // Another account sees none of it and can't revoke it.
    expect(serviceKeyListResponseSchema.parse((await call(accountKeys.GET, { user: "u2" })).body).keys).toEqual([]);
    expect((await call(accountKey.DELETE, { user: "u2", method: "DELETE", params: { keyId: created.id } })).status).toBe(404);

    expect((await call(accountKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: created.id } })).status).toBe(204);
    expect((await call(self.GET, { bearer: created.key })).status).toBe(401);
    const after = serviceKeyListResponseSchema.parse((await call(accountKeys.GET, { user: "u1" })).body);
    expect(after.keys[0].revokedAt).not.toBeNull();
  });

  it("refuses bad scopes and prefixes", async () => {
    expect((await call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: [] } })).status).toBe(400);
    expect(
      (await call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: ALL, vaultPrefix: "NF_*" } }))
        .status,
    ).toBe(400);
    // The prefix is required: it reserves the slug range the key's vaults live in.
    expect((await call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: ALL } })).status).toBe(400);
    expect(
      (await call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: ALL, vaultPrefix: null } })).status,
    ).toBe(400);
  });

  it("refuses a prefix that overlaps another active key's, until that key is revoked", async () => {
    const nf = await mintServiceKey("u1", { vaultPrefix: "nf-" });
    for (const vaultPrefix of ["nf-", "nf-store-", "n"]) {
      const res = await call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: ALL, vaultPrefix } });
      expect(res.status).toBe(409);
      expect(String(res.body?.error)).toContain("overlaps");
    }
    // Disjoint ranges are fine, and another account's prefixes don't count.
    await mintServiceKey("u1", { vaultPrefix: "nfx-" });
    await mintServiceKey("u2", { vaultPrefix: "nf-" });
    expect((await call(accountKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: nf.id } })).status).toBe(204);
    await mintServiceKey("u1", { vaultPrefix: "nf-store-" });
    expect(rows(`SELECT COUNT(*) AS n FROM service_key WHERE user_id = 'u1' AND revoked_at IS NULL`)).toEqual([{ n: 2 }]);
  });

  it("refuses a prefix a personal vault already uses, naming it to the owner", async () => {
    // u1's personal vault is "personal".
    const res = await call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: ALL, vaultPrefix: "pers" } });
    expect(res.status).toBe(409);
    expect(String(res.body?.error)).toContain(`"personal"`);
    expect(rows(`SELECT id FROM service_key`)).toEqual([]);
  });
});

describe("rotating a service key", () => {
  const HOUR = 60 * 60_000;
  const t0 = new Date("2026-12-22T00:00:00.000Z").getTime();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const rotate = (keyId: string, keyPrefix: string, user = "u1") =>
    call(accountKeyRotate.POST, { user, method: "POST", params: { keyId }, body: { keyPrefix } });
  async function rotated(k: { id: string; keyPrefix: string }) {
    const res = await rotate(k.id, k.keyPrefix);
    expect(res.status).toBe(200);
    return serviceKeyCreateResponseSchema.parse(res.body);
  }
  const works = async (bearer: string) => (await call(self.GET, { bearer })).status;
  const listed = async (id: string) =>
    serviceKeyListResponseSchema
      .parse((await call(accountKeys.GET, { user: "u1" })).body)
      .keys.find((k) => k.id === id)!;

  it("keeps the key and swaps its secret; the previous one works for 24 hours, then is refused", async () => {
    const first = await mintServiceKey("u1", { vaultPrefix: "nf-" });
    expect(first.previousKeyValidUntil).toBeNull();
    const v = serviceVaultSchema.parse((await createServiceVault(first, { name: "Store" })).body);
    const minted = await mintVaultKey(first.key, v.id, "editor");

    const second = await rotated(first);
    const until = new Date(t0 + 24 * HOUR).toISOString();
    expect(second).toMatchObject({ id: first.id, vaultPrefix: "nf-", scopes: first.scopes, mintedKeyCount: 1, previousKeyValidUntil: until });
    expect(second.key).not.toBe(first.key);
    expect(JSON.stringify(rows(`SELECT * FROM service_key`))).not.toContain(second.key);
    expect(await listed(first.id)).toMatchObject({ keyPrefix: second.keyPrefix, previousKeyValidUntil: until });

    vi.setSystemTime(t0 + 24 * HOUR - 1);
    expect([await works(first.key), await works(second.key)]).toEqual([200, 200]);
    vi.setSystemTime(t0 + 24 * HOUR);
    expect([await works(first.key), await works(second.key)]).toEqual([401, 200]);
    expect((await listed(first.id)).previousKeyValidUntil).toBeNull();
    // The new secret still manages what the old one made.
    expect(
      (await call(key.DELETE, { bearer: second.key, method: "DELETE", params: { vaultId: v.id, keyId: minted.id } })).status,
    ).toBe(204);
  });

  it("rotating again ends the earlier overlap at once", async () => {
    const first = await mintServiceKey("u1");
    const second = await rotated(first);
    vi.setSystemTime(t0 + HOUR);
    const third = await rotated(second);
    expect([await works(first.key), await works(second.key), await works(third.key)]).toEqual([401, 200, 200]);
    expect(third.previousKeyValidUntil).toBe(new Date(t0 + 25 * HOUR).toISOString());
  });

  it("revoking refuses both secrets at once, and a revoked key can't be rotated", async () => {
    const first = await mintServiceKey("u1");
    const second = await rotated(first);
    expect((await call(accountKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: first.id } })).status).toBe(204);
    expect([await works(first.key), await works(second.key)]).toEqual([401, 401]);
    expect((await listed(first.id)).previousKeyValidUntil).toBeNull();
    const res = await rotate(first.id, second.keyPrefix);
    expect(res.status).toBe(409);
    expect(String(res.body?.error)).toContain("revoked");
    expect([await works(first.key), await works(second.key)]).toEqual([401, 401]);
  });

  it("of two concurrent rotates one wins, and the secret in use keeps working", async () => {
    const first = await mintServiceKey("u1");
    const results = await Promise.all([rotate(first.id, first.keyPrefix), rotate(first.id, first.keyPrefix)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = serviceKeyCreateResponseSchema.parse(results.find((r) => r.status === 200)?.body);
    expect([await works(first.key), await works(winner.key)]).toEqual([200, 200]);
    // Nor does a late double click push it out.
    expect((await rotate(first.id, first.keyPrefix)).status).toBe(409);
    expect(await works(first.key)).toBe(200);
    expect(rows(`SELECT id FROM service_key_event WHERE action = 'rotate'`)).toHaveLength(1);
  });

  it("is the owner's alone, and needs the prefix of the secret it replaces", async () => {
    const k = await mintServiceKey("u1");
    expect((await rotate(k.id, k.keyPrefix, "u2")).status).toBe(404);
    expect((await call(accountKeyRotate.POST, { bearer: k.key, method: "POST", params: { keyId: k.id }, body: { keyPrefix: k.keyPrefix } })).status).toBe(401);
    expect((await call(accountKeyRotate.POST, { user: "u1", method: "POST", params: { keyId: k.id }, body: {} })).status).toBe(400);
    expect(await works(k.key)).toBe(200);
    expect(rows(`SELECT previous_key_hash FROM service_key`)).toEqual([{ previous_key_hash: null }]);
    expect(rows(`SELECT id FROM service_key_event WHERE action = 'rotate'`)).toEqual([]);
  });

  it("is in the key's activity, with no IP, and doesn't use up its rate limit", async () => {
    env.SERVICE_KEY_RATE_LIMIT = "2";
    const first = await mintServiceKey("u1");
    const second = await rotated(first);
    // The budget belongs to the key: both secrets share it, the rotate costs nothing.
    expect([await works(first.key), await works(second.key), await works(second.key)]).toEqual([200, 200, 429]);
    const { events } = serviceKeyEventListResponseSchema.parse(
      (await call(accountKeyEvents.GET, { user: "u1", params: { keyId: first.id } })).body,
    );
    expect(events.filter((e) => e.action === "rotate")).toMatchObject([{ outcome: "ok", status: 200, ip: null, vaultId: null }]);
  });
});

describe("reserved prefixes: a service key never learns a personal vault's slug", () => {
  it("personal creates inside an active key's range are a 409 that names no vault", async () => {
    const sk = await mintServiceKey("u1", { vaultPrefix: "nf-" });
    const refused = await call(personalVaults.POST, { user: "u1", method: "POST", body: { name: "Diary", slug: "nf-diary" } });
    expect(refused.status).toBe(409);
    expect(String(refused.body?.error)).toContain("reserved");
    expect(String(refused.body?.error)).not.toContain(sk.name);
    // Outside the range, and for another account, personal creates work as before.
    expect((await call(personalVaults.POST, { user: "u1", method: "POST", body: { name: "Diary", slug: "diary" } })).status).toBe(201);
    expect((await call(personalVaults.POST, { user: "u2", method: "POST", body: { name: "Diary", slug: "nf-diary" } })).status).toBe(201);
    // Revoking the key frees the range.
    expect((await call(accountKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: sk.id } })).status).toBe(204);
    expect((await call(personalVaults.POST, { user: "u1", method: "POST", body: { name: "Diary", slug: "nf-diary" } })).status).toBe(201);
  });

  it("renaming a personal vault into an active key's range is a 409 that names no vault", async () => {
    const sk = await mintServiceKey("u1", { vaultPrefix: "nf-store-" });
    const diary = await call(personalVaults.POST, { user: "u1", method: "POST", body: { name: "Diary", slug: "diary" } });
    expect(diary.status).toBe(201);
    const id = String(diary.body?.id);
    const rename = (slug: string) => call(personalVault.PATCH, { user: "u1", method: "PATCH", params: { vaultId: id }, body: { slug } });

    const refused = await rename("nf-store-hidden");
    expect(refused.status).toBe(409);
    expect(String(refused.body?.error)).toContain("reserved");
    expect(rows(`SELECT slug FROM vault WHERE id = ?`, id)).toEqual([{ slug: "diary" }]);
    // The tester's probe: the service key sees only its plain 201, never a 409 for a hidden vault.
    expect((await createServiceVault(sk, { name: "x", slug: "nf-store-hidden" })).status).toBe(201);

    // Name and website edits with the slug unchanged still work; outside the range renames work.
    expect((await call(personalVault.PATCH, { user: "u1", method: "PATCH", params: { vaultId: id }, body: { name: "Journal" } })).status).toBe(200);
    expect((await rename("journal")).status).toBe(200);
    // A revoked key's range is free again.
    expect((await call(accountKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: sk.id } })).status).toBe(204);
    expect((await rename("nf-store-journal")).status).toBe(200);
    expect(rows(`SELECT slug FROM vault WHERE id = ?`, id)).toEqual([{ slug: "nf-store-journal" }]);
  });

  it("the owner may still rename a service vault within or into a key's range", async () => {
    const sk = await mintServiceKey("u1", { vaultPrefix: "nf-" });
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    const res = await call(personalVault.PATCH, { user: "u1", method: "PATCH", params: { vaultId: v.id }, body: { slug: "nf-shop" } });
    expect(res.status).toBe(200);
    expect(rows(`SELECT slug FROM vault WHERE id = ?`, v.id)).toEqual([{ slug: "nf-shop" }]);
  });

  it("a service key's slug clashes are only ever with service vaults it can list", async () => {
    const sk = await mintServiceKey("u1", { vaultPrefix: "nf-" });
    // The personal vault "personal" is outside the range: a probe is the plain prefix 403.
    const probe = await createServiceVault(sk, { name: "x", slug: "personal" });
    expect(probe.status).toBe(403);
    expect(String(probe.body?.error)).not.toContain("exists");
    // Inside the range, a clash is with a service vault the key lists.
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store", slug: "nf-store" })).body);
    expect((await createServiceVault(sk, { name: "Store", slug: "nf-store" })).status).toBe(409);
    const listed = serviceVaultListResponseSchema.parse((await call(vaults.GET, { bearer: sk.key })).body);
    expect(listed.vaults.map((x) => x.slug)).toEqual([v.slug]);
  });

  it("a key minted before prefixes were required creates and reaches nothing", async () => {
    const sk = await mintServiceKey("u1", { vaultPrefix: "old-" });
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    d1.db.prepare(`UPDATE service_key SET vault_prefix = NULL WHERE id = ?`).run(sk.id);
    expect(serviceSelfResponseSchema.parse((await call(self.GET, { bearer: sk.key })).body).vaultPrefix).toBeNull();
    const refused = await call(vaults.POST, { bearer: sk.key, method: "POST", body: { name: "Store 2" } });
    expect(refused.status).toBe(403);
    expect(String(refused.body?.error)).toContain("no vault prefix");
    expect(serviceVaultListResponseSchema.parse((await call(vaults.GET, { bearer: sk.key })).body).vaults).toEqual([]);
    expect((await call(vault.GET, { bearer: sk.key, params: { vaultId: v.id } })).status).toBe(404);
    const listed = serviceKeyListResponseSchema.parse((await call(accountKeys.GET, { user: "u1" })).body);
    expect(listed.keys[0].vaultPrefix).toBeNull();
  });
});

describe("races", () => {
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

  /** u1's account has a pending claim on a provisional workspace owning `slugs`. */
  async function pendingClaim(slugs: string[]) {
    seedOwner(d1, "agent", slugs[0]);
    for (const slug of slugs.slice(1)) {
      d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES (?, 'agent', ?, ?, 1)`).run(slug, slug, slug);
    }
    const token = mintClaimToken();
    const db = claimDbFrom(createDb(d1 as unknown as D1Database));
    const now = new Date();
    d1.db
      .prepare(`UPDATE user SET email = ?, expires_at = ? WHERE id = 'agent'`)
      .run(placeholderEmail("agent"), now.getTime() + 60_000);
    await db.replacePendingClaims({
      id: "claim",
      userId: "agent",
      email: "u1@example.com",
      tokenHash: await hashClaimToken(token),
      createdAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      approvedAt: null,
    });
    return { db, token, now };
  }

  /** Run `fn` before each D1 batch, i.e. after approveClaim picked its slugs. */
  function beforeBatches(fn: (n: number) => Promise<void>) {
    const batch = d1.batch.bind(d1);
    let n = 0;
    d1.batch = async (statements) => {
      await fn(++n);
      return batch(statements);
    };
    return () => n;
  }

  it("a claim racing a mint over its slug is moved out of the new key's range", async () => {
    const { db, token, now } = await pendingClaim(["nf-notes", "claimed-nf-notes"]);
    const batches = beforeBatches(async (n) => {
      if (n === 1) await mintServiceKey("u1", { vaultPrefix: "nf-" });
    });
    expect(await approveClaim(db, token, now, { maxVaultsPerUser: 20 })).toMatchObject({ ok: true, userId: "u1", reconciled: true });
    expect(batches()).toBe(2);
    expect(rows(`SELECT id, slug, owner_id FROM vault WHERE id LIKE '%nf-notes' ORDER BY id`)).toEqual([
      { id: "claimed-nf-notes", slug: "claimed-nf-notes", owner_id: "u1" },
      { id: "nf-notes", slug: "claimed-nf-notes-2", owner_id: "u1" },
    ]);
    expect(rows(`SELECT id FROM user WHERE id = 'agent'`)).toEqual([]);
  });

  it("a claim that keeps losing the race changes nothing and can be approved again", async () => {
    const { db, token, now } = await pendingClaim(["notes"]);
    // Something takes whatever slug was picked, every time.
    beforeBatches(async (n) => {
      const slug = n === 1 ? "notes" : `notes-${n}`;
      d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES (?, 'u1', ?, 'x', 1)`).run(`t${n}`, slug);
    });
    expect(await approveClaim(db, token, now, { maxVaultsPerUser: 20 })).toMatchObject({ ok: false, reason: "busy" });
    expect(rows(`SELECT slug, owner_id FROM vault WHERE id = 'notes'`)).toEqual([{ slug: "notes", owner_id: "agent" }]);
    expect(rows(`SELECT approved_at FROM account_claims`)).toEqual([{ approved_at: null }]);
  });

  /** PATCH u1's own vault "notes", running `race` just before the UPDATE is prepared. */
  async function patchRacing(body: Record<string, unknown>, race: (id: string) => void) {
    const made = await call(personalVaults.POST, { user: "u1", method: "POST", body: { name: "Notes", slug: "notes" } });
    expect(made.status).toBe(201);
    const id = String(made.body?.id);
    const raced = vi.fn(() => race(id));
    beforeStatement(/UPDATE vault SET/, raced);
    const res = await call(personalVault.PATCH, { user: "u1", method: "PATCH", params: { vaultId: id }, body });
    expect(raced).toHaveBeenCalledOnce();
    return res;
  }

  it("a rename or an edit racing a delete is a 404, not a reserved-slug 409", async () => {
    for (const body of [{ slug: "diary" }, { name: "Mine" }]) {
      const res = await patchRacing(body, (id) => d1.db.prepare(`DELETE FROM vault WHERE id = ?`).run(id));
      expect(res.status).toBe(404);
      expect(res.body?.error).toBe("vault not found");
    }
  });

  it("a name edit never restores a slug that was renamed meanwhile", async () => {
    const res = await patchRacing({ name: "Mine" }, (id) =>
      d1.db.prepare(`UPDATE vault SET slug = 'diary' WHERE id = ?`).run(id),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "Mine", slug: "diary" });
  });

  it("a rename losing its slug to a concurrent create is a 409 that says it exists", async () => {
    const res = await patchRacing({ slug: "diary" }, () =>
      d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES ('v2', 'u1', 'diary', 'x', 1)`).run(),
    );
    expect(res.status).toBe(409);
    expect(String(res.body?.error)).toContain("already exists");
  });

  it("concurrent mints can't exceed the 20-active-key cap", async () => {
    for (let i = 0; i < 19; i++) await mintServiceKey("u1");
    const mint = (vaultPrefix: string) =>
      call(accountKeys.POST, { user: "u1", method: "POST", body: { name: "x", scopes: ALL, vaultPrefix } });
    const results = await Promise.all([mint("aa-"), mint("bb-"), mint("cc-")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403]);
    expect(String(results.find((r) => r.status === 403)?.body?.error)).toContain("at most 20 active");
    expect(rows(`SELECT COUNT(*) AS n FROM service_key WHERE revoked_at IS NULL`)).toEqual([{ n: 20 }]);
  });
});

describe("service vaults", () => {
  it("creates a vault owned by the account, with metadata, counted as a service vault", async () => {
    const sk = await mintServiceKey("u1");
    expect(serviceSelfResponseSchema.parse((await call(self.GET, { bearer: sk.key })).body)).toMatchObject({
      keyId: sk.id,
      vaultPrefix: sk.vaultPrefix,
    });
    const res = await createServiceVault(sk, { name: "Store 42", metadata: { storeId: "42" } });
    expect(res.status).toBe(201);
    const v = serviceVaultSchema.parse(res.body);
    expect(v).toMatchObject({ slug: `${sk.vaultPrefix}store-42`, name: "Store 42", metadata: { storeId: "42" }, provisionedBy: sk.id, archivedAt: null });
    expect(rows(`SELECT owner_id, provisioned_by FROM vault WHERE id = ?`, v.id)).toEqual([
      { owner_id: "u1", provisioned_by: sk.id },
    ]);
    expect(rows(`SELECT role FROM vault_member WHERE vault_id = ? AND user_id = 'u1'`, v.id)).toEqual([{ role: "owner" }]);

    const listed = serviceVaultListResponseSchema.parse((await call(vaults.GET, { bearer: sk.key })).body);
    // The personal vault is never listed.
    expect(listed.vaults.map((x) => x.id)).toEqual([v.id]);
    expect((await call(vault.GET, { bearer: sk.key, params: { vaultId: v.id } })).status).toBe(200);
  });

  it("a prefix-restricted key can't create, list or reach vaults outside its prefix", async () => {
    const internal = await mintServiceKey("u1", { vaultPrefix: "int-" });
    const outside = serviceVaultSchema.parse((await createServiceVault(internal, { name: "Internal" })).body);
    const nf = await mintServiceKey("u1", { vaultPrefix: "nf-store-" });

    const refused = await call(vaults.POST, { bearer: nf.key, method: "POST", body: { name: "Store 1" } });
    expect(refused.status).toBe(403);
    expect(String(refused.body?.error)).toContain("nf-store-");
    expect((await createServiceVault(nf, { name: "x", slug: "other-1" })).status).toBe(403);
    expect(rows(`SELECT slug FROM vault WHERE owner_id = 'u1' ORDER BY slug`).map((r) => r.slug)).toEqual([
      "int-internal",
      "personal",
    ]);

    const inside = serviceVaultSchema.parse((await createServiceVault(nf, { name: "Store 1", slug: "nf-store-1" })).body);
    const listed = serviceVaultListResponseSchema.parse((await call(vaults.GET, { bearer: nf.key })).body);
    expect(listed.vaults.map((x) => x.id)).toEqual([inside.id]);
    expect((await call(vault.GET, { bearer: nf.key, params: { vaultId: outside.id } })).status).toBe(404);
    expect((await call(keys.POST, { bearer: nf.key, method: "POST", params: { vaultId: outside.id }, body: { role: "viewer", label: "x" } })).status).toBe(404);
    expect((await call(archive.POST, { bearer: nf.key, method: "POST", params: { vaultId: outside.id } })).status).toBe(404);
  });

  it("never reaches a personal vault or another account's service vault", async () => {
    const sk1 = await mintServiceKey("u1");
    const sk2 = await mintServiceKey("u2");
    const theirs = serviceVaultSchema.parse((await createServiceVault(sk2, { name: "Theirs" })).body);
    for (const vaultId of ["personal", "other-personal", theirs.id]) {
      expect((await call(vault.GET, { bearer: sk1.key, params: { vaultId } })).status).toBe(404);
      expect((await call(keys.GET, { bearer: sk1.key, params: { vaultId } })).status).toBe(404);
      expect(
        (await call(keys.POST, { bearer: sk1.key, method: "POST", params: { vaultId }, body: { role: "editor", label: "x" } })).status,
      ).toBe(404);
    }
    expect(rows(`SELECT id FROM api_key`)).toEqual([]);
  });

  it("enforces scopes and records every call in the audit log", async () => {
    const readOnly = await mintServiceKey("u1", { scopes: ["vaults:read-meta"] });
    const res = await createServiceVault(readOnly, { name: "Nope" });
    expect(res.status).toBe(403);
    expect(String(res.body?.error)).toContain("vaults:create");
    expect((await call(vaults.GET, { bearer: readOnly.key })).status).toBe(200);

    const events = serviceKeyEventListResponseSchema.parse(
      (await call(accountKeyEvents.GET, { user: "u1", params: { keyId: readOnly.id } })).body,
    ).events;
    expect(events.map((e) => [e.action, e.outcome, e.status])).toEqual([
      ["vaults.list", "ok", 200],
      ["vaults.create", "denied", 403],
    ]);
    expect(events[0].ip).toBe("203.0.113.9");
    expect((await call(accountKeyEvents.GET, { user: "u2", params: { keyId: readOnly.id } })).status).toBe(404);
  });

  it("rate-limits each key per rolling hour", async () => {
    env.SERVICE_KEY_RATE_LIMIT = "2";
    const sk = await mintServiceKey("u1");
    expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(200);
    expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(200);
    expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(429);
    // Another key of the same account has its own budget.
    const other = await mintServiceKey("u1");
    expect((await call(vaults.GET, { bearer: other.key })).status).toBe(200);
  });

  describe("with a clock", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("a client that keeps retrying after a 429 recovers once the window passes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = new Date("2026-12-18T00:00:00.000Z").getTime();
      const minute = 60_000;
      vi.setSystemTime(t0);
      env.SERVICE_KEY_RATE_LIMIT = "2";
      const sk = await mintServiceKey("u1");
      expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(200);
      expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(200);
      // Retrying every 10 minutes through the hour: every one is refused...
      for (let t = 10; t <= 50; t += 10) {
        vi.setSystemTime(t0 + t * minute);
        expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(429);
      }
      // ...but the refusals don't count, so once the two allowed calls leave
      // the window the client is let back in.
      vi.setSystemTime(t0 + 61 * minute);
      expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(200);
      expect(rows(`SELECT outcome FROM service_key_event ORDER BY created_at`).map((r) => r.outcome)).toEqual([
        "ok",
        "ok",
        ...Array(5).fill("rate_limited"),
        "ok",
      ]);
    });
  });

  it("service caps are counted apart from personal vaults", async () => {
    env.SERVICE_MAX_VAULTS_PER_USER = "2";
    env.MAX_VAULTS_PER_USER = "1"; // u1 is already at the personal cap
    const sk = await mintServiceKey("u1");
    expect((await createServiceVault(sk, { name: "a" })).status).toBe(201);
    expect((await createServiceVault(sk, { name: "b" })).status).toBe(201);
    const third = await createServiceVault(sk, { name: "c" });
    expect(third.status).toBe(403);
    expect(String(third.body?.error)).toContain("service vault limit");
  });
});

describe("vault-scoped keys minted by a service key", () => {
  it("mints viewer and editor keys bound to one vault; plaintext only at mint", async () => {
    const sk = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    const viewer = await mintVaultKey(sk.key, v.id, "viewer");
    const editor = await mintVaultKey(sk.key, v.id, "editor");
    expect(viewer.key).toMatch(/^bz_[A-Za-z0-9]{32}$/);
    expect(rows(`SELECT role, minted_by FROM api_key WHERE id = ?`, viewer.id)).toEqual([{ role: "viewer", minted_by: sk.id }]);
    const listed = serviceVaultKeyListResponseSchema.parse((await call(keys.GET, { bearer: sk.key, params: { vaultId: v.id } })).body);
    expect(listed.keys.map((k) => [k.id, k.role])).toEqual([
      [viewer.id, "viewer"],
      [editor.id, "editor"],
    ]);
    expect(JSON.stringify(listed)).not.toContain(viewer.key);
    // The minted key resolves to exactly its vault.
    expect((await call(keySelf.GET, { bearer: viewer.key })).body).toMatchObject({ vaultId: v.id });

    // Revoke: a key of another vault is a 404; its own is a 204 and stops working.
    expect((await call(key.DELETE, { bearer: sk.key, method: "DELETE", params: { vaultId: "personal", keyId: viewer.id } })).status).toBe(404);
    expect((await call(key.DELETE, { bearer: sk.key, method: "DELETE", params: { vaultId: v.id, keyId: viewer.id } })).status).toBe(204);
    expect((await call(keySelf.GET, { bearer: viewer.key })).status).toBe(401);
  });

  it("a service key revokes only keys it minted, never a dashboard key", async () => {
    const sk = await mintServiceKey("u1");
    const sibling = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    // The owner makes a key for the service vault in the dashboard (session).
    const dash = await call(vaultKeysSession.POST, { user: "u1", method: "POST", params: { vaultId: v.id }, body: { name: "mine" } });
    expect(dash.status).toBe(201);
    const dashKey = dash.body as { id: string; key: string };
    const mine = await mintVaultKey(sk.key, v.id, "editor");

    const res = await call(key.DELETE, { bearer: sk.key, method: "DELETE", params: { vaultId: v.id, keyId: dashKey.id } });
    expect(res.status).toBe(403);
    expect(String(res.body?.error)).toContain("only revoke keys it minted");
    // Another active service key of the account has a disjoint prefix, so the vault is out of its reach.
    for (const keyId of [dashKey.id, mine.id]) {
      expect((await call(key.DELETE, { bearer: sibling.key, method: "DELETE", params: { vaultId: v.id, keyId } })).status).toBe(404);
    }
    expect((await call(keySelf.GET, { bearer: dashKey.key })).body).toMatchObject({ vaultId: v.id });
    expect((await call(keySelf.GET, { bearer: mine.key })).body).toMatchObject({ vaultId: v.id });

    // The minting service key can; the owner's session revokes the dashboard key.
    expect((await call(key.DELETE, { bearer: sk.key, method: "DELETE", params: { vaultId: v.id, keyId: mine.id } })).status).toBe(204);
    expect((await call(sessionKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: dashKey.id } })).status).toBe(204);
    expect(rows(`SELECT id FROM api_key WHERE vault_id = ?`, v.id)).toEqual([]);
    const refused = rows(`SELECT outcome, status, api_key_id FROM service_key_event WHERE action = 'keys.revoke' AND status = 403`);
    expect(refused).toHaveLength(1);
    expect(refused.every((r) => r.outcome === "denied")).toBe(true);
  });

  it("a replacement key may revoke what a revoked service key minted, and nothing else", async () => {
    const a = await mintServiceKey("u1", { vaultPrefix: "nf-x" });
    const v = serviceVaultSchema.parse((await createServiceVault(a, { name: "1" })).body);
    const minted = await mintVaultKey(a.key, v.id, "editor");
    const dash = await call(vaultKeysSession.POST, { user: "u1", method: "POST", params: { vaultId: v.id }, body: { name: "mine" } });
    expect((await call(accountKey.DELETE, { user: "u1", method: "DELETE", params: { keyId: a.id } })).status).toBe(204);
    // By default the vault key outlives the service key that minted it.
    expect((await call(keySelf.GET, { bearer: minted.key })).body).toMatchObject({ vaultId: v.id });
    // A's range is free once it is revoked, so B may cover it.
    const b = await mintServiceKey("u1", { vaultPrefix: "nf-" });
    const revokeWith = (bearer: string, keyId: string) =>
      call(key.DELETE, { bearer, method: "DELETE", params: { vaultId: v.id, keyId } });
    expect((await revokeWith(b.key, String(dash.body?.id))).status).toBe(403);
    // A key minted by a service key that is still active stays off limits.
    d1.db.prepare(`UPDATE service_key SET revoked_at = NULL WHERE id = ?`).run(a.id);
    expect((await revokeWith(b.key, minted.id)).status).toBe(403);
    d1.db.prepare(`UPDATE service_key SET revoked_at = 1 WHERE id = ?`).run(a.id);
    // So does one minted by another account's revoked key, and any vault outside B's reach.
    d1.db.prepare(`UPDATE service_key SET user_id = 'u2' WHERE id = ?`).run(a.id);
    expect((await revokeWith(b.key, minted.id)).status).toBe(403);
    d1.db.prepare(`UPDATE service_key SET user_id = 'u1' WHERE id = ?`).run(a.id);
    const elsewhere = await mintServiceKey("u1", { vaultPrefix: "zz-" });
    expect((await revokeWith(elsewhere.key, minted.id)).status).toBe(404);

    expect((await revokeWith(b.key, minted.id)).status).toBe(204);
    expect((await call(keySelf.GET, { bearer: minted.key })).status).toBe(401);
  });

  it("revoking a service key can take the vault keys it minted with it", async () => {
    const sk = await mintServiceKey("u1");
    const other = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    const w = serviceVaultSchema.parse((await createServiceVault(other, { name: "Store" })).body);
    const mine = [await mintVaultKey(sk.key, v.id, "editor"), await mintVaultKey(sk.key, v.id, "viewer")];
    const theirs = await mintVaultKey(other.key, w.id, "editor");
    const dash = (await call(vaultKeysSession.POST, { user: "u1", method: "POST", params: { vaultId: v.id }, body: { name: "mine" } }))
      .body as { key: string };
    const counts = async () =>
      Object.fromEntries(
        serviceKeyListResponseSchema
          .parse((await call(accountKeys.GET, { user: "u1" })).body)
          .keys.map((k) => [k.id, k.mintedKeyCount]),
      );
    expect(await counts()).toEqual({ [sk.id]: 2, [other.id]: 1 });

    const revoke = (user: string, query: string) =>
      call(accountKey.DELETE, { user, method: "DELETE", params: { keyId: sk.id }, query });
    expect((await revoke("u1", "?mintedKeys=maybe")).status).toBe(400);
    expect((await revoke("u2", "?mintedKeys=revoke")).status).toBe(404);
    expect(await counts()).toEqual({ [sk.id]: 2, [other.id]: 1 });

    // Revoked first without the option, then again with it: the leftovers go, the revoke date stays.
    expect((await revoke("u1", "")).status).toBe(204);
    expect((await counts())[sk.id]).toBe(2);
    const [{ revoked_at }] = rows(`SELECT revoked_at FROM service_key WHERE id = ?`, sk.id);
    expect((await revoke("u1", "?mintedKeys=revoke")).status).toBe(204);
    expect(rows(`SELECT revoked_at FROM service_key WHERE id = ?`, sk.id)).toEqual([{ revoked_at }]);
    expect(await counts()).toEqual({ [sk.id]: 0, [other.id]: 1 });
    for (const k of mine) expect((await call(keySelf.GET, { bearer: k.key })).status).toBe(401);
    for (const k of [theirs, dash]) expect((await call(keySelf.GET, { bearer: k.key })).status).toBe(200);
  });

  it("a mint in flight while its service key is revoked with its vault keys leaves none behind", async () => {
    const sk = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    // Revoke once the mint has authenticated and is about to insert.
    const prepare = d1.prepare.bind(d1);
    const revoked = vi.fn(() => d1.db.prepare(`UPDATE service_key SET revoked_at = 1 WHERE id = ?`).run(sk.id));
    d1.prepare = (query: string) => {
      if (/INSERT INTO api_key/i.test(query)) revoked();
      return prepare(query);
    };
    const res = await call(keys.POST, { bearer: sk.key, method: "POST", params: { vaultId: v.id }, body: { role: "editor", label: "x" } });
    expect(revoked).toHaveBeenCalledOnce();
    expect(res.status).toBe(401);
    expect(rows(`SELECT id FROM api_key`)).toEqual([]);
  });

  it("a vault-scoped key can't touch another vault, and a viewer key can't write", async () => {
    const sk = await mintServiceKey("u1");
    const a = serviceVaultSchema.parse((await createServiceVault(sk, { name: "A" })).body);
    const b = serviceVaultSchema.parse((await createServiceVault(sk, { name: "B" })).body);
    const keyA = await mintVaultKey(sk.key, a.id, "editor");
    const viewerA = await mintVaultKey(sk.key, a.id, "viewer");
    for (const vaultId of [b.id, "personal", "other-personal"]) {
      expect((await call(vaultConcepts.GET, { bearer: keyA.key, params: { vaultId } })).status).toBe(404);
      expect(
        (await call(vaultConcepts.POST, { bearer: keyA.key, method: "POST", params: { vaultId }, body: { title: "x", body: "y" } })).status,
      ).toBe(404);
    }
    const write = await call(vaultConcepts.POST, {
      bearer: viewerA.key,
      method: "POST",
      params: { vaultId: a.id },
      body: { title: "x", body: "y" },
    });
    expect(write.status).toBe(403);
    // Keys can't mint keys: the session key routes refuse a bearer.
    expect((await call(vaultKeysSession.POST, { bearer: keyA.key, method: "POST", params: { vaultId: a.id }, body: { name: "x" } })).status).toBe(401);
  });

  it("a service key can't read vault content: every vault route refuses it", async () => {
    const sk = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    expect((await call(vaultConcepts.GET, { bearer: sk.key, params: { vaultId: v.id } })).status).toBe(401);
    expect((await call(vaultConcepts.GET, { bearer: sk.key, params: { vaultId: "personal" } })).status).toBe(401);
    expect((await call(keySelf.GET, { bearer: sk.key })).status).toBe(401);
    // And a vault key is not a service key.
    const vk = await mintVaultKey(sk.key, v.id, "editor");
    expect((await call(vaults.GET, { bearer: vk.key })).status).toBe(401);
  });

  it("archiving stops the vault's keys and minting; unarchiving restores them", async () => {
    const sk = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    const vk = await mintVaultKey(sk.key, v.id, "editor");
    const archived = await call(archive.POST, { bearer: sk.key, method: "POST", params: { vaultId: v.id } });
    expect(archived.status).toBe(200);
    expect(serviceVaultSchema.parse(archived.body).archivedAt).not.toBeNull();
    expect((await call(keySelf.GET, { bearer: vk.key })).status).toBe(401);
    expect((await call(keys.POST, { bearer: sk.key, method: "POST", params: { vaultId: v.id }, body: { role: "viewer", label: "x" } })).status).toBe(409);

    const restored = await call(archive.DELETE, { bearer: sk.key, method: "DELETE", params: { vaultId: v.id } });
    expect(serviceVaultSchema.parse(restored.body).archivedAt).toBeNull();
    expect((await call(keySelf.GET, { bearer: vk.key })).status).toBe(200);
  });
});

describe("audit failures never change the answer", () => {
  /** Make every UPDATE of service_key_event throw, as a D1 hiccup would. */
  function failAuditUpdates() {
    const prepare = d1.prepare.bind(d1);
    d1.prepare = (query: string) => {
      if (/update\s+"?service_key_event"?/i.test(query)) throw new Error("D1 unavailable");
      return prepare(query);
    };
  }

  it("a minted key is still returned when the audit update fails", async () => {
    const sk = await mintServiceKey("u1", { scopes: ["vaults:create", "keys:mint"] });
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store" })).body);
    failAuditUpdates();
    const minted = await call(keys.POST, { bearer: sk.key, method: "POST", params: { vaultId: v.id }, body: { role: "editor", label: "x" } });
    expect(minted.status).toBe(201);
    const key = serviceVaultKeyCreateResponseSchema.parse(minted.body);
    expect((await call(keySelf.GET, { bearer: key.key })).body).toMatchObject({ vaultId: v.id });
    // The refusals keep their status too (no 500).
    expect((await call(vaults.GET, { bearer: sk.key })).status).toBe(403);
    env.SERVICE_KEY_RATE_LIMIT = "1";
    expect((await call(vaults.POST, { bearer: sk.key, method: "POST", body: { name: "y" } })).status).toBe(429);
  });

  it("the activity log names each vault by its slug", async () => {
    const sk = await mintServiceKey("u1");
    const v = serviceVaultSchema.parse((await createServiceVault(sk, { name: "Store 7" })).body);
    const events = serviceKeyEventListResponseSchema.parse(
      (await call(accountKeyEvents.GET, { user: "u1", params: { keyId: sk.id } })).body,
    ).events;
    expect(events[0]).toMatchObject({ action: "vaults.create", vaultId: v.id, vaultSlug: `${sk.vaultPrefix}store-7` });
  });
});
