/**
 * Member management (Wave M): role changes and removal against a fake
 * MembersDb, with the LAST-OWNER invariant as the load-bearing case — a vault
 * must always keep at least one owner, so the last owner can never be
 * demoted, removed, or allowed to leave.
 */
import type { D1Database } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { createDb } from "./db.js";
import { fakeD1, seedOwner } from "./fake-d1.testutil.js";
import {
  changeMemberRole,
  LAST_OWNER_MESSAGE,
  membersDbFrom,
  removeMember,
  type MemberRecord,
  type MembersDb,
} from "./members";

const NOW = new Date("2026-07-10T00:00:00.000Z");

function member(userId: string, role: MemberRecord["role"]): MemberRecord {
  return { userId, email: `${userId}@example.com`, name: userId, role, createdAt: NOW };
}

function fakeDb(initial: MemberRecord[]) {
  const members = new Map(initial.map((m) => [m.userId, { ...m }]));
  const isLastOwner = (userId: string) =>
    members.get(userId)?.role === "owner" && [...members.values()].filter((m) => m.role === "owner").length === 1;
  const db: MembersDb = {
    listMembers: async () => [...members.values()],
    getMember: async (_vaultId, userId) => members.get(userId) ?? null,
    updateRole: async (_vaultId, userId, role) => {
      const m = members.get(userId);
      if (!m || (role !== "owner" && isLastOwner(userId))) return false;
      members.set(userId, { ...m, role });
      return true;
    },
    deleteMember: async (_vaultId, userId) => !isLastOwner(userId) && members.delete(userId),
  };
  return { db, members };
}

const VAULT = "vault-1";

describe("changeMemberRole", () => {
  it("promotes and demotes ordinary members", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "viewer")]);
    const result = await changeMemberRole(db, { vaultId: VAULT, targetUserId: "bob", role: "editor" });
    expect(result).toMatchObject({ ok: true, member: { userId: "bob", role: "editor" } });
    expect(members.get("bob")!.role).toBe("editor");
  });

  it("unknown member → 404", async () => {
    const { db } = fakeDb([member("alice", "owner")]);
    const result = await changeMemberRole(db, { vaultId: VAULT, targetUserId: "ghost", role: "viewer" });
    expect(result).toMatchObject({ ok: false, status: 404 });
  });

  it("demoting the LAST owner is refused (409)", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "editor")]);
    const result = await changeMemberRole(db, { vaultId: VAULT, targetUserId: "alice", role: "editor" });
    expect(result).toEqual({ ok: false, status: 409, message: LAST_OWNER_MESSAGE });
    expect(members.get("alice")!.role).toBe("owner"); // untouched
  });

  it("demoting an owner is fine when ANOTHER owner remains", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "owner")]);
    const result = await changeMemberRole(db, { vaultId: VAULT, targetUserId: "alice", role: "viewer" });
    expect(result).toMatchObject({ ok: true });
    expect(members.get("alice")!.role).toBe("viewer");
    expect(members.get("bob")!.role).toBe("owner");
  });

  it("a no-op role change succeeds without touching the last-owner guard", async () => {
    const { db } = fakeDb([member("alice", "owner")]);
    const result = await changeMemberRole(db, { vaultId: VAULT, targetUserId: "alice", role: "owner" });
    expect(result).toMatchObject({ ok: true, member: { role: "owner" } });
  });
});

describe("removeMember", () => {
  it("an owner removes another member", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "editor")]);
    const result = await removeMember(db, {
      vaultId: VAULT,
      targetUserId: "bob",
      callerUserId: "alice",
      callerRole: "owner",
    });
    expect(result).toEqual({ ok: true });
    expect(members.has("bob")).toBe(false);
  });

  it("a non-owner may remove THEMSELVES (self-leave)…", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "viewer")]);
    const result = await removeMember(db, {
      vaultId: VAULT,
      targetUserId: "bob",
      callerUserId: "bob",
      callerRole: "viewer",
    });
    expect(result).toEqual({ ok: true });
    expect(members.has("bob")).toBe(false);
  });

  it("…but never anyone else (403)", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "editor"), member("eve", "editor")]);
    const result = await removeMember(db, {
      vaultId: VAULT,
      targetUserId: "bob",
      callerUserId: "eve",
      callerRole: "editor",
    });
    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(members.has("bob")).toBe(true);
  });

  it("removing the LAST owner is refused (409) — including their own self-leave", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "editor")]);
    const removed = await removeMember(db, {
      vaultId: VAULT,
      targetUserId: "alice",
      callerUserId: "alice",
      callerRole: "owner",
    });
    expect(removed).toEqual({ ok: false, status: 409, message: LAST_OWNER_MESSAGE });
    expect(members.has("alice")).toBe(true);
  });

  it("an owner may leave when another owner remains", async () => {
    const { db, members } = fakeDb([member("alice", "owner"), member("bob", "owner")]);
    const result = await removeMember(db, {
      vaultId: VAULT,
      targetUserId: "alice",
      callerUserId: "alice",
      callerRole: "owner",
    });
    expect(result).toEqual({ ok: true });
    expect(members.has("alice")).toBe(false);
  });

  it("unknown member → 404", async () => {
    const { db } = fakeDb([member("alice", "owner")]);
    const result = await removeMember(db, {
      vaultId: VAULT,
      targetUserId: "ghost",
      callerUserId: "alice",
      callerRole: "owner",
    });
    expect(result).toMatchObject({ ok: false, status: 404 });
  });
});

/**
 * The real port over the migrated schema. Vault v1 has the given members, and
 * each one has a "single" OAuth grant and a "selected" grant's row on it.
 */
function sqlDb(roles: Record<string, MemberRecord["role"]>) {
  const d1 = fakeD1();
  const now = Date.now();
  d1.db
    .prepare(`INSERT INTO oauth_client (client_id, redirect_uris, token_endpoint_auth_method, created_at) VALUES ('c1', '[]', 'none', ?)`)
    .run(now);
  for (const [userId, role] of Object.entries(roles)) {
    seedOwner(d1, userId, `home-${userId}`);
    if (userId === Object.keys(roles)[0]) {
      d1.db
        .prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES ('v1', ?, 'v1', 'v1', ?)`)
        .run(userId, now);
    }
    d1.db
      .prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES (?, 'v1', ?, ?, ?)`)
      .run(`m-${userId}`, userId, role, now);
    for (const scope of ["single", "selected"]) {
      const id = `${scope}-${userId}`;
      d1.db
        .prepare(
          `INSERT INTO oauth_grant (id, client_id, user_id, vault_id, scope, created_at, vault_scope)
           VALUES (?, 'c1', ?, 'v1', 'vault', ?, ?)`,
        )
        .run(id, userId, now, scope);
      d1.db.prepare(`INSERT INTO oauth_grant_vault (grant_id, vault_id) VALUES (?, 'v1')`).run(id);
    }
  }
  const db = membersDbFrom(createDb(d1 as unknown as D1Database), d1 as unknown as D1Database);
  return {
    db,
    roles: () =>
      Object.fromEntries(
        (d1.db.prepare(`SELECT user_id, role FROM vault_member WHERE vault_id = 'v1'`).all() as {
          user_id: string;
          role: string;
        }[]).map((r) => [r.user_id, r.role]),
      ),
    /** The user's grants that still reach v1. */
    liveGrants: (userId: string) =>
      (
        d1.db
          .prepare(
            `SELECT g.id FROM oauth_grant g JOIN oauth_grant_vault gv ON gv.grant_id = g.id
             WHERE g.user_id = ? AND g.revoked_at IS NULL AND gv.vault_id = 'v1' ORDER BY g.id`,
          )
          .all(userId) as { id: string }[]
      ).map((r) => r.id),
  };
}

/** Hold every membership read until `n` requests have made theirs, so all of them decide on the same state. */
function readTogether(db: MembersDb, n: number): MembersDb {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  return {
    ...db,
    getMember: async (vaultId, userId) => {
      const row = await db.getMember(vaultId, userId);
      if (++arrived === n) open();
      await gate;
      return row;
    },
  };
}

describe("concurrent owner changes never leave a vault without an owner", () => {
  const refused = { ok: false, status: 409, message: LAST_OWNER_MESSAGE };
  const demote = (db: MembersDb, targetUserId: string) =>
    changeMemberRole(db, { vaultId: "v1", targetUserId, role: "editor" });
  const leave = (db: MembersDb, userId: string) =>
    removeMember(db, { vaultId: "v1", targetUserId: userId, callerUserId: userId, callerRole: "owner" });

  it("two owners demoting each other: one succeeds, the other gets 409", async () => {
    const { db, roles } = sqlDb({ alice: "owner", bob: "owner" });
    const gated = readTogether(db, 2);
    const results = await Promise.all([demote(gated, "bob"), demote(gated, "alice")]);
    expect(Object.values(roles()).sort()).toEqual(["editor", "owner"]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results).toContainEqual(refused);
  });

  it("two owners leaving at once: one leaves, the other gets 409 and keeps their app grants", async () => {
    const { db, roles, liveGrants } = sqlDb({ alice: "owner", bob: "owner" });
    const gated = readTogether(db, 2);
    const results = await Promise.all([leave(gated, "alice"), leave(gated, "bob")]);
    expect(Object.values(roles())).toEqual(["owner"]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results).toContainEqual(refused);
    const [stayed] = Object.keys(roles());
    expect(liveGrants(stayed)).toEqual([`selected-${stayed}`, `single-${stayed}`]);
    expect(liveGrants(stayed === "alice" ? "bob" : "alice")).toEqual([]);
  });

  it("one owner demoting the other while leaving: the vault keeps an owner", async () => {
    const { db, roles } = sqlDb({ alice: "owner", bob: "owner" });
    const gated = readTogether(db, 2);
    const results = await Promise.all([demote(gated, "bob"), leave(gated, "alice")]);
    expect(Object.values(roles())).toContain("owner");
    expect(results).toContainEqual(refused);
  });

  it("a member someone else removed meanwhile is a 404, not a last-owner 409", async () => {
    const { db } = sqlDb({ alice: "owner", bob: "owner", carol: "editor" });
    const remove = (d: MembersDb) =>
      removeMember(d, { vaultId: "v1", targetUserId: "carol", callerUserId: "alice", callerRole: "owner" });
    const gated = readTogether(db, 2);
    const results = await Promise.all([remove(gated), remove(gated)]);
    expect(results).toContainEqual({ ok: true });
    expect(results).toContainEqual({ ok: false, status: 404, message: "member not found" });
  });

  it("the writes themselves refuse the last owner, and allow everything else", async () => {
    const { db, roles, liveGrants } = sqlDb({ alice: "owner", bob: "editor" });
    expect(await db.updateRole("v1", "alice", "viewer")).toBe(false);
    expect(await db.deleteMember("v1", "alice")).toBe(false);
    expect(roles()).toEqual({ alice: "owner", bob: "editor" });
    expect(liveGrants("alice")).toEqual(["selected-alice", "single-alice"]);

    expect(await db.updateRole("v1", "alice", "owner")).toBe(true);
    expect(await db.updateRole("v1", "bob", "owner")).toBe(true);
    expect(await db.updateRole("v1", "alice", "viewer")).toBe(true);
    expect(await db.deleteMember("v1", "alice")).toBe(true);
    expect(roles()).toEqual({ bob: "owner" });
    expect(liveGrants("alice")).toEqual([]);
  });
});
