/**
 * Claim races over the real SQL (claimDbFrom on the migrated fake D1): a claim
 * must never touch an account that is already permanent, and a workspace has at
 * most one live approval link (SPEC-CLOUD.md Wave G).
 */
import type { D1Database } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import {
  approveClaim,
  claimDbFrom,
  hashClaimToken,
  placeholderEmail,
  requestClaim,
  validateClaimToken,
  type ClaimDb,
} from "./claim";
import { createDb } from "./db";
import { fakeD1, seedOwner } from "./fake-d1.testutil";
import { createVault } from "./vaults";

const NOW = new Date("2026-07-10T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const LIMITS = { maxVaultsPerUser: 3 };

let d1: ReturnType<typeof fakeD1>;
let db: ClaimDb;
/** Raw token per address, read off the emailed link. */
let emailed: Map<string, string>;

beforeEach(() => {
  d1 = fakeD1();
  db = claimDbFrom(createDb(d1 as unknown as D1Database));
  emailed = new Map();
  // The provisional workspace "agent", owning vault "notes".
  seedOwner(d1, "agent", "notes");
  d1.db
    .prepare(`UPDATE user SET email = ?, expires_at = ? WHERE id = 'agent'`)
    .run(placeholderEmail("agent"), NOW.getTime() + 7 * 24 * HOUR);
  d1.db
    .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, created_by) VALUES ('k', 'notes', 'agent-signup', 'h', 'bz_a', 1, 'agent')`)
    .run();
});

function request(email: string, port: ClaimDb = db) {
  return requestClaim(
    {
      db: port,
      mailer: {
        async sendMagicLink() {},
        async sendClaimApproval({ to, url }) {
          emailed.set(to, url.split("/claim/")[1]);
        },
      },
      origin: "https://brainz.test",
      ip: "203.0.113.7",
      now: () => NOW,
    },
    { userId: "agent", email },
  );
}

/** A pending claim row written directly, bypassing requestClaim's checks. */
async function plantClaim(token: string, email: string) {
  d1.db
    .prepare(`INSERT INTO account_claims (id, user_id, email, token_hash, created_at, expires_at) VALUES (?, 'agent', ?, ?, ?, ?)`)
    .run(`claim-${token}`, email, await hashClaimToken(token), NOW.getTime(), NOW.getTime() + HOUR);
}

/** Run `fn` once, just before the next D1 batch commits. */
function beforeNextBatch(fn: () => Promise<unknown>) {
  const batch = d1.batch.bind(d1);
  d1.batch = async (statements) => {
    d1.batch = batch;
    await fn();
    return batch(statements);
  };
}

const rows = (sql: string) => d1.db.prepare(sql).all();
const agent = () => rows(`SELECT email, expires_at FROM user WHERE id = 'agent'`);
const pending = () => rows(`SELECT email FROM account_claims WHERE approved_at IS NULL`);
const notesOwner = () => rows(`SELECT owner_id FROM vault WHERE id = 'notes'`);
const ALICE = [{ email: "alice@example.com", expires_at: null }];

describe("a claim request racing an approval", () => {
  it("stores and emails nothing once the account became permanent", async () => {
    await request("alice@example.com");
    const racing: ClaimDb = {
      ...db,
      countRecentMagicLinkByIp: async (ip, since) => {
        expect(await approveClaim(db, emailed.get("alice@example.com")!, NOW, LIMITS)).toMatchObject({ ok: true });
        return db.countRecentMagicLinkByIp(ip, since);
      },
    };
    expect(await request("bob@example.com", racing)).toMatchObject({ ok: false, reason: "already-claimed" });
    expect(emailed.has("bob@example.com")).toBe(false);
    expect(pending()).toEqual([]);
    expect(agent()).toEqual(ALICE);
  });
});

describe("a pending claim on a permanent account", () => {
  beforeEach(async () => {
    await plantClaim("a", "alice@example.com");
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true });
    await plantClaim("b", "bob@example.com");
  });

  it("neither shows as valid nor re-binds the email", async () => {
    expect(await validateClaimToken(db, "b", NOW)).toBeNull();
    expect(await approveClaim(db, "b", NOW, LIMITS)).toMatchObject({ ok: false, reason: "invalid" });
    expect(agent()).toEqual(ALICE);
  });

  it("never moves its vaults to an existing account or deletes it", async () => {
    seedOwner(d1, "bob", "bobs");
    expect(await approveClaim(db, "b", NOW, LIMITS)).toMatchObject({ ok: false, reason: "invalid" });
    expect(agent()).toEqual(ALICE);
    expect(notesOwner()).toEqual([{ owner_id: "agent" }]);
  });
});

describe("two approvals racing past their checks", () => {
  beforeEach(async () => {
    await plantClaim("a", "alice@example.com");
    await plantClaim("b", "bob@example.com");
    beforeNextBatch(async () => {
      expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true });
      // Approving deleted the other pending claim; put it back so only the owner check can refuse.
      await plantClaim("b", "bob@example.com");
    });
  });

  it("promote: the second changes nothing", async () => {
    expect(await approveClaim(db, "b", NOW, LIMITS)).toMatchObject({ ok: false, reason: "invalid" });
    expect(agent()).toEqual(ALICE);
    expect(pending()).toEqual([{ email: "bob@example.com" }]);
  });

  it("reconcile: the second changes nothing", async () => {
    seedOwner(d1, "bob", "notes-of-bob");
    expect(await approveClaim(db, "b", NOW, LIMITS)).toMatchObject({ ok: false, reason: "invalid" });
    expect(agent()).toEqual(ALICE);
    expect(notesOwner()).toEqual([{ owner_id: "agent" }]);
    expect(rows(`SELECT user_id FROM vault_member WHERE vault_id = 'notes' AND user_id = 'bob'`)).toEqual([]);
  });
});

describe("superseding", () => {
  it("overlapping requests leave exactly one live link", async () => {
    const results = await Promise.all([request("jmaes@example.com"), request("james@example.com")]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(pending()).toHaveLength(1);
    const live = await Promise.all([...emailed.values()].map((t) => validateClaimToken(db, t, NOW)));
    expect(live.filter(Boolean)).toHaveLength(1);
  });

  it.each([
    ["promote", false],
    ["reconcile", true],
  ])("%s: an approval overtaken by a new request is refused and keeps the new link", async (_name, existing) => {
    if (existing) seedOwner(d1, "typo", "typos");
    await request("typo@example.com");
    beforeNextBatch(() => request("james@example.com"));
    expect(await approveClaim(db, emailed.get("typo@example.com")!, NOW, LIMITS)).toMatchObject({ ok: false, reason: "invalid" });
    expect(agent()).toEqual([{ email: placeholderEmail("agent"), expires_at: NOW.getTime() + 7 * 24 * HOUR }]);
    expect(notesOwner()).toEqual([{ owner_id: "agent" }]);
    expect(await approveClaim(db, emailed.get("james@example.com")!, NOW, LIMITS)).toMatchObject({ ok: true });
  });
});

describe("reconciling into an existing account", () => {
  const create = (owner: string, name: string) =>
    createVault(d1, owner, { name }, { limits: { maxVaultsPerUser: 3, createsPerHour: 10 }, now: NOW });
  const owned = (user: string) =>
    rows(`SELECT v.slug, m.role FROM vault v
          LEFT JOIN vault_member m ON m.vault_id = v.id AND m.user_id = v.owner_id
          WHERE v.owner_id = '${user}' ORDER BY v.slug`);

  beforeEach(async () => {
    seedOwner(d1, "alice", "alices");
    d1.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES ('m', 'alices', 'alice', 'owner', 1)`).run();
    await plantClaim("a", "alice@example.com");
  });

  it("grants ownership of a vault the agent creates mid-approval", async () => {
    beforeNextBatch(() => create("agent", "research"));
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true, reconciled: true });
    expect(owned("alice")).toEqual([
      { slug: "alices", role: "owner" },
      { slug: "notes", role: "owner" },
      { slug: "research", role: "owner" },
    ]);
    expect(agent()).toEqual([]);
  });

  it("promotes a lesser membership the account already had on a moved vault", async () => {
    d1.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES ('v', 'notes', 'alice', 'viewer', 1)`).run();
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true });
    expect(rows(`SELECT id, role FROM vault_member WHERE vault_id = 'notes'`)).toEqual([{ id: "v", role: "owner" }]);
  });

  it("past the vault cap: refused, nothing moves, and the link works once there is room", async () => {
    await create("alice", "two");
    await create("alice", "three");
    const refused = await approveClaim(db, "a", NOW, LIMITS);
    expect(refused).toMatchObject({ ok: false, reason: "vault-limit" });
    expect(refused).toHaveProperty("message", expect.stringContaining("at most 3 vaults"));
    expect(owned("alice")).toHaveLength(3);
    expect(notesOwner()).toEqual([{ owner_id: "agent" }]);
    expect(pending()).toEqual([{ email: "alice@example.com" }]);

    d1.db.prepare(`DELETE FROM vault WHERE owner_id = 'alice' AND slug = 'two'`).run();
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true });
    expect(owned("alice")).toHaveLength(3);
  });

  it.each(["alice", "agent"])("a vault %s creates mid-approval counts toward the cap", async (who) => {
    await create("alice", "two");
    beforeNextBatch(() => create(who, "late"));
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: false, reason: "vault-limit" });
    expect(notesOwner()).toEqual([{ owner_id: "agent" }]);
  });

  it("service vaults do not use up the cap", async () => {
    await create("alice", "two");
    d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at, provisioned_by) VALUES ('s', 'alice', 's', 's', 1, 'key')`).run();
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true });
  });

  it("the hourly create limit doesn't block a claim, but moved vaults count toward the next create", async () => {
    d1.db.prepare(`UPDATE vault SET created_at = ?`).run(NOW.getTime() - 1);
    expect(await approveClaim(db, "a", NOW, LIMITS)).toMatchObject({ ok: true });
    await expect(
      createVault(d1, "alice", { name: "next" }, { limits: { maxVaultsPerUser: 20, createsPerHour: 2 }, now: NOW }),
    ).rejects.toMatchObject({ status: 429 });
  });
});
