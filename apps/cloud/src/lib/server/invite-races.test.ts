/**
 * Vault invites over the real SQL (inviteDbFrom on the migrated fake D1): what
 * holds when requests overlap, and once the inviter is no longer an owner
 * (SPEC-CLOUD.md Wave M). The step-by-step flows are in invites.test.ts.
 */
// invites.ts → auth.ts → $app/server (SvelteKit runtime only) — stub it.
import type { D1Database } from "@cloudflare/workers-types";
import type { VaultRole } from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

import { createDb } from "./db.js";
import { applyMigration, fakeD1, seedOwner } from "./fake-d1.testutil.js";
import {
  acceptInvite,
  createInvite,
  inviteDbFrom,
  listInvites,
  resendInvite,
  revokeInvite,
  validateInviteToken,
  type InviteDb,
} from "./invites.js";
import { changeMemberRole, membersDbFrom, removeMember } from "./members.js";

const NOW = new Date("2026-07-10T00:00:00.000Z");
const V = "notes";
const INVALID = { ok: false, reason: "invalid" };

let d1: ReturnType<typeof fakeD1>;
let db: InviteDb;
let emailed: string[];

/** alice and bob own vault "notes"; dana has an account and is not a member. */
beforeEach(() => {
  d1 = fakeD1();
  db = inviteDbFrom(createDb(d1 as unknown as D1Database));
  emailed = [];
  seedOwner(d1, "alice", V);
  seedOwner(d1, "bob", "bobs");
  seedOwner(d1, "dana", "danas");
  addMember("alice", "owner");
  addMember("bob", "owner");
});

function addMember(userId: string, role: VaultRole) {
  d1.db
    .prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 1)`)
    .run(`m-${userId}`, V, userId, role);
}

function deps(port: InviteDb = db) {
  return {
    db: port,
    mailer: {
      async sendMagicLink() {},
      async sendInvite({ url }: { url: string }) {
        emailed.push(url);
      },
    },
    origin: "https://brainz.test",
    ip: "203.0.113.7",
    now: () => NOW,
  };
}

const create = (role: VaultRole, by = "alice", port?: InviteDb) =>
  createInvite(deps(port), { vaultId: V, email: "dana@example.com", role, invitedByUserId: by, invitedByName: by });

async function invite(role: VaultRole, by = "alice") {
  const result = await create(role, by);
  if (!result.ok) throw new Error(result.message);
  return { id: result.invite.id, token: tokenOf(result.url) };
}

const tokenOf = (url: string) => url.split("/invite/")[1];
const accept = (token: string) =>
  acceptInvite(db, { token, userId: "dana", userEmail: "dana@example.com" }, NOW);
const removeBy = (callerUserId: string, targetUserId: string) =>
  removeMember(membersDbFrom(createDb(d1 as unknown as D1Database), d1 as unknown as D1Database), {
    vaultId: V,
    targetUserId,
    callerUserId,
    callerRole: "owner",
  });
const setRole = (targetUserId: string, role: VaultRole) =>
  changeMemberRole(membersDbFrom(createDb(d1 as unknown as D1Database), d1 as unknown as D1Database), {
    vaultId: V,
    targetUserId,
    role,
  });
const danasRole = () =>
  (d1.db.prepare(`SELECT role FROM vault_member WHERE vault_id = ? AND user_id = 'dana'`).get(V) as { role: string } | undefined)
    ?.role;
const pending = () => d1.db.prepare(`SELECT role FROM vault_invite WHERE accepted_at IS NULL`).all();

/** Run `fn` once, just before the next D1 batch commits. */
function beforeNextBatch(fn: () => Promise<unknown>) {
  const batch = d1.batch.bind(d1);
  d1.batch = async (statements) => {
    d1.batch = batch;
    await fn();
    return batch(statements);
  };
}

describe("an accept already past its read", () => {
  it("grants nothing once the owner revoked the invite", async () => {
    const { id, token } = await invite("owner");
    beforeNextBatch(async () => expect(await revokeInvite(db, V, id)).toBe(true));
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
  });

  it("grants nothing once a new invite replaced it; the new one still works", async () => {
    const { token } = await invite("owner");
    let second = "";
    beforeNextBatch(async () => (second = (await invite("viewer")).token));
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
    expect(await accept(second)).toMatchObject({ ok: true, role: "viewer" });
  });

  it("grants nothing once a resend replaced its token", async () => {
    const { id, token } = await invite("editor");
    beforeNextBatch(() => resendInvite(deps(), { vaultId: V, inviteId: id, resentByUserId: "alice" }));
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
    expect(await accept(tokenOf(emailed[1]))).toMatchObject({ ok: true, role: "editor" });
  });

  it("grants nothing once the inviter was removed", async () => {
    const { token } = await invite("owner", "bob");
    beforeNextBatch(() => removeBy("alice", "bob"));
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
  });

  it("is an ordinary success when a second click got in first", async () => {
    const { token } = await invite("editor");
    beforeNextBatch(() => accept(token));
    // The link is spent, but by this same person: they are in.
    expect(await accept(token)).toMatchObject({ ok: true, role: "editor", alreadyMember: true });
    expect(danasRole()).toBe("editor");
  });
});

describe("a revoke or resend overtaken by an accept", () => {
  it("the resend emails no link that could never work", async () => {
    const { id, token } = await invite("editor");
    const racing: InviteDb = {
      ...db,
      getInviteById: async (vaultId, inviteId) => {
        const read = await db.getInviteById(vaultId, inviteId);
        await accept(token);
        return read;
      },
    };
    expect(await resendInvite(deps(racing), { vaultId: V, inviteId: id, resentByUserId: "alice" })).toMatchObject({ ok: false, status: 404 });
    expect(emailed).toHaveLength(1);
  });

  it("the revoke reports that there was nothing left to revoke", async () => {
    const { id, token } = await invite("editor");
    await accept(token);
    expect(await revokeInvite(db, V, id)).toBe(false);
    expect(danasRole()).toBe("editor");
  });
});

describe("one live invite per address", () => {
  /** Holds each create at its last read until both have got there. */
  function bothPastTheirReads(): InviteDb {
    let waiting = 0;
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    return {
      ...db,
      guard: {
        ...db.guard,
        countRecentByIp: async (ip, since) => {
          if (++waiting === 2) open();
          await gate;
          return db.guard.countRecentByIp(ip, since);
        },
      },
    };
  }

  it("overlapping creates leave one, so a removed member has no way back", async () => {
    const port = bothPastTheirReads();
    const results = await Promise.all([create("editor", "alice", port), create("owner", "bob", port)]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(pending()).toHaveLength(1);

    const tokens = emailed.map(tokenOf);
    const accepted = [];
    for (const token of tokens) accepted.push((await accept(token)).ok);
    expect(accepted.filter(Boolean)).toHaveLength(1);
    expect(await removeBy("alice", "dana")).toEqual({ ok: true });
    for (const token of tokens) expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
  });

  it("a create overtaken by an accept stores and emails nothing", async () => {
    const { token } = await invite("editor");
    const racing: InviteDb = {
      ...db,
      guard: {
        ...db.guard,
        countRecentByIp: async (ip, since) => {
          expect(await accept(token)).toMatchObject({ ok: true });
          return db.guard.countRecentByIp(ip, since);
        },
      },
    };
    expect(await create("owner", "bob", racing)).toMatchObject({ ok: false, status: 409 });
    expect(pending()).toEqual([]);
    expect(emailed).toHaveLength(1);
  });
});

describe("an invite lasts only while its inviter is an owner", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["removed", () => removeBy("alice", "bob")],
    ["demoted", () => setRole("bob", "editor")],
  ])("inviter %s: the link is dead and off the pending list", async (_how, loseOwnership) => {
    const { id, token } = await invite("owner", "bob");
    expect(await loseOwnership()).toMatchObject({ ok: true });
    expect(await validateInviteToken(db, token, NOW)).toBeNull();
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
    expect(await listInvites(db, V, NOW)).toEqual([]);
    expect(await resendInvite(deps(), { vaultId: V, inviteId: id, resentByUserId: "alice" })).toMatchObject({ ok: false, status: 404 });
    // Another owner can invite the same address again.
    expect(await accept((await invite("viewer", "alice")).token)).toMatchObject({ ok: true, role: "viewer" });
  });

  it.each<[string, () => Promise<unknown>, () => unknown]>([
    ["demoted, then promoted", () => setRole("bob", "viewer"), () => setRole("bob", "owner")],
    ["removed, then added back", () => removeBy("alice", "bob"), () => addMember("bob", "owner")],
  ])("inviter %s: the old link stays dead", async (_how, lose, regain) => {
    const { token } = await invite("owner", "bob");
    await lose();
    await regain();
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
  });

  it("the accept's own write checks the inviter, even with the invite still there", async () => {
    const { id, token } = await invite("owner", "bob");
    // Straight in the database: changeMemberRole would delete the invite too.
    beforeNextBatch(async () => {
      d1.db.prepare(`UPDATE vault_member SET role = 'editor' WHERE vault_id = ? AND user_id = 'bob'`).run(V);
    });
    expect(await accept(token)).toMatchObject(INVALID);
    expect(danasRole()).toBeUndefined();
    expect(d1.db.prepare(`SELECT accepted_at FROM vault_invite WHERE id = ?`).get(id)).toEqual({ accepted_at: null });
  });

  it("a refused demotion or removal of the last owner keeps their invites", async () => {
    await removeBy("alice", "bob");
    const { token } = await invite("editor", "alice");
    expect(await setRole("alice", "viewer")).toMatchObject({ ok: false, status: 409 });
    expect(await removeBy("alice", "alice")).toMatchObject({ ok: false, status: 409 });
    expect(await accept(token)).toMatchObject({ ok: true, role: "editor" });
  });

  it("a create by an owner demoted meanwhile leaves another owner's invite alone", async () => {
    let alices = "";
    const racing: InviteDb = {
      ...db,
      guard: {
        ...db.guard,
        countRecentByIp: async (ip, since) => {
          await setRole("bob", "editor");
          alices = (await invite("viewer", "alice")).token;
          return db.guard.countRecentByIp(ip, since);
        },
      },
    };
    expect(await create("owner", "bob", racing)).toMatchObject({ ok: false, status: 403 });
    expect(emailed).toHaveLength(1);
    expect(await accept(alices)).toMatchObject({ ok: true, role: "viewer" });
  });

  it.each(["bob", "alice"])("a resend emails nothing when %s, who sent or is resending it, is demoted meanwhile", async (demoted) => {
    const { id, token } = await invite("editor", "bob");
    const racing: InviteDb = {
      ...db,
      getInviteById: async (vaultId, inviteId) => {
        const read = await db.getInviteById(vaultId, inviteId);
        await setRole(demoted, "editor");
        return read;
      },
    };
    const resent = await resendInvite(deps(racing), { vaultId: V, inviteId: id, resentByUserId: "alice" });
    expect(resent).toMatchObject({ ok: false, status: 404 });
    expect(emailed).toHaveLength(1);
    // Bob's link still works if it was only alice who lost the role.
    expect((await accept(token)).ok).toBe(demoted === "alice");
  });

  it("another owner's removal leaves it alone", async () => {
    const { token } = await invite("editor", "alice");
    await removeBy("alice", "bob");
    expect(await accept(token)).toMatchObject({ ok: true, role: "editor" });
  });
});

describe("migration 0021 on invites left by the old code", () => {
  /** A pending invite in the pre-0021 schema, where nothing stops duplicates. */
  function plant(old: ReturnType<typeof fakeD1>, id: string, email: string, invitedBy: string, createdAt: number, acceptedAt: number | null = null) {
    old.db
      .prepare(`INSERT INTO vault_invite VALUES (?, ?, ?, 'owner', ?, ?, ?, 9e15, ?)`)
      .run(id, V, email, `hash-${id}`, invitedBy, createdAt, acceptedAt);
  }

  it("keeps only the newest live one per address, and enforces that from then on", () => {
    const old = fakeD1({ through: 20 });
    seedOwner(old, "alice", V);
    seedOwner(old, "bob", "bobs");
    seedOwner(old, "dana", "danas");
    const join = old.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 1)`);
    join.run("m1", V, "alice", "owner");
    join.run("m2", V, "bob", "editor"); // was an owner when he sent his invites
    join.run("m3", V, "dana", "viewer");
    seedOwner(old, "carl", "carls"); // sent an invite at 1, was removed, came back as an owner at 5
    old.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES ('m4', ?, 'carl', 'owner', 5)`).run(V);

    plant(old, "used", "dana@example.com", "alice", 1, 2);
    plant(old, "leftover-of-a-member", "dana@example.com", "alice", 2);
    plant(old, "of-a-former-owner", "x@example.com", "bob", 1);
    plant(old, "older", "eve@example.com", "alice", 1);
    plant(old, "newer", "eve@example.com", "alice", 2);
    plant(old, "same-ms-a", "fay@example.com", "alice", 1);
    plant(old, "same-ms-b", "fay@example.com", "alice", 1);
    plant(old, "replaced", "gil@example.com", "alice", 1);
    plant(old, "by-a-former-owner", "gil@example.com", "bob", 2);
    plant(old, "from-before-carl-left", "hal@example.com", "carl", 1);
    plant(old, "from-carl-now", "ida@example.com", "carl", 6);
    // Joined and was removed: the spare link is older than the accept, the re-invite newer.
    plant(old, "jo-used", "jo@example.com", "alice", 1, 3);
    plant(old, "jo-spare", "jo@example.com", "alice", 2);
    plant(old, "kim-used", "kim@example.com", "alice", 1, 3);
    plant(old, "kim-invited-again", "kim@example.com", "alice", 4);

    applyMigration(old, 21);
    const left = old.db.prepare(`SELECT id FROM vault_invite ORDER BY id`).pluck().all();
    expect(left).toEqual(["from-carl-now", "jo-used", "kim-invited-again", "kim-used", "newer", "same-ms-b", "used"]);
    expect(() => plant(old, "again", "eve@example.com", "alice", 3)).toThrow(/UNIQUE/);
    plant(old, "after-leaving", "dana@example.com", "alice", 3); // an accepted one doesn't count
  });
});
