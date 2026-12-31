/**
 * Vault member management (Wave M): list, change role, remove/leave — with
 * the LAST-OWNER invariant enforced in one place: a vault must always have at
 * least one owner, so the last owner can never be demoted, removed, or leave.
 * The check is part of the write itself (oauth.NOT_LAST_OWNER_SQL), so two
 * owners acting on each other at once cannot both succeed.
 *
 * Whoever stops being an owner also loses the pending invites they sent
 * (SPEC-CLOUD.md Wave M), in the same transaction.
 *
 * Ports-and-fakes like #lib/server/claim: the decision logic runs against the
 * small `MembersDb` port so it is unit-testable without a Workers/D1 runtime;
 * `membersDbFrom` wires it to drizzle/D1.
 *
 * Authorization is the CALLER's job (routes gate via requireVaultAccess):
 * - change role: owner-only.
 * - remove: owner may remove anyone; any member may remove THEMSELVES
 *   (self-leave). Both blocked when the target is the last owner.
 */
import type { VaultRole } from "@brainz/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { and, eq } from "drizzle-orm";
import type { Db } from "./db";
import { schema } from "./db";
import { memberRemovalStatements, NOT_LAST_OWNER_SQL } from "./oauth";

export interface MemberRecord {
  userId: string;
  email: string;
  name: string;
  role: VaultRole;
  createdAt: Date;
}

/** Persistence port (drizzle/D1 in prod via `membersDbFrom`, fakes in tests). */
export interface MembersDb {
  listMembers(vaultId: string): Promise<MemberRecord[]>;
  getMember(vaultId: string, userId: string): Promise<MemberRecord | null>;
  /**
   * Set the role, unless that would demote the vault's last owner. The check
   * and the write are one atomic step. False when nothing was written. A
   * demoted owner's pending invites are deleted with it.
   */
  updateRole(vaultId: string, userId: string, role: VaultRole): Promise<boolean>;
  /** Remove the member and their pending invites, unless they are the vault's last owner; atomic like updateRole. */
  deleteMember(vaultId: string, userId: string): Promise<boolean>;
}

/**
 * Last statement of a batch that may take the owner role from a user: deletes
 * the pending invites they sent, unless they still are an owner (the write
 * before it was refused, or was a promotion). Deleting them, rather than only
 * refusing them while the inviter is no owner, keeps an old link dead if the
 * inviter is made an owner again.
 */
function dropInvitesOfNonOwner(d1: D1Database, vaultId: string, userId: string) {
  return d1
    .prepare(
      `DELETE FROM vault_invite
       WHERE vault_id = ? AND invited_by = ? AND accepted_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM vault_member o WHERE o.vault_id = ? AND o.user_id = ? AND o.role = 'owner')`,
    )
    .bind(vaultId, userId, vaultId, userId);
}

/**
 * Wire the members domain to the D1 control plane. `d1` is the raw binding
 * `db` wraps: the guarded writes are raw SQL.
 */
export function membersDbFrom(db: Db, d1: D1Database): MembersDb {
  const memberSelect = {
    userId: schema.vaultMember.userId,
    email: schema.user.email,
    name: schema.user.name,
    role: schema.vaultMember.role,
    createdAt: schema.vaultMember.createdAt,
  };
  const toRecord = (r: {
    userId: string;
    email: string;
    name: string;
    role: string;
    createdAt: Date;
  }): MemberRecord => ({ ...r, role: r.role as VaultRole });
  return {
    listMembers: async (vaultId) => {
      const rows = await db
        .select(memberSelect)
        .from(schema.vaultMember)
        .innerJoin(schema.user, eq(schema.vaultMember.userId, schema.user.id))
        .where(eq(schema.vaultMember.vaultId, vaultId))
        .orderBy(schema.vaultMember.createdAt);
      return rows.map(toRecord);
    },
    getMember: async (vaultId, userId) => {
      const rows = await db
        .select(memberSelect)
        .from(schema.vaultMember)
        .innerJoin(schema.user, eq(schema.vaultMember.userId, schema.user.id))
        .where(and(eq(schema.vaultMember.vaultId, vaultId), eq(schema.vaultMember.userId, userId)))
        .limit(1);
      return rows.length > 0 ? toRecord(rows[0]) : null;
    },
    updateRole: async (vaultId, userId, role) => {
      const [updated] = await d1.batch([
        d1
          .prepare(
            `UPDATE vault_member SET role = ?
             WHERE vault_id = ? AND user_id = ? AND (? = 'owner' OR ${NOT_LAST_OWNER_SQL})`,
          )
          .bind(role, vaultId, userId, role, vaultId, userId),
        dropInvitesOfNonOwner(d1, vaultId, userId),
      ]);
      return updated.meta.changes > 0;
    },
    deleteMember: async (vaultId, userId) => {
      // One D1 batch (one transaction): the membership AND that vault's place
      // in the user's OAuth grants go together (SPEC-CLOUD.md "Multi-vault
      // grants"; oauth.memberRemovalStatements).
      const results = await d1.batch([
        ...memberRemovalStatements(d1, { vaultId, userId, now: new Date() }),
        dropInvitesOfNonOwner(d1, vaultId, userId),
      ]);
      return results[2].meta.changes > 0;
    },
  };
}

export const LAST_OWNER_MESSAGE =
  "cannot remove or demote the last owner — a vault must always have at least one owner";

export type MemberOpResult =
  | { ok: true; member: MemberRecord }
  | { ok: false; status: number; message: string };

export type MemberRemoveResult =
  | { ok: true }
  | { ok: false; status: number; message: string };

/** Why a guarded write changed nothing: the member is gone, or is the last owner. */
async function refusal(
  db: MembersDb,
  vaultId: string,
  userId: string,
): Promise<{ ok: false; status: number; message: string }> {
  return (await db.getMember(vaultId, userId))
    ? { ok: false, status: 409, message: LAST_OWNER_MESSAGE }
    : { ok: false, status: 404, message: "member not found" };
}

/**
 * Change a member's role (caller must already be verified as an OWNER).
 * Demoting the last owner is refused (409).
 */
export async function changeMemberRole(
  db: MembersDb,
  args: { vaultId: string; targetUserId: string; role: VaultRole },
): Promise<MemberOpResult> {
  const target = await db.getMember(args.vaultId, args.targetUserId);
  if (!target) return { ok: false, status: 404, message: "member not found" };
  if (target.role === args.role) return { ok: true, member: target };
  if (!(await db.updateRole(args.vaultId, args.targetUserId, args.role))) {
    return refusal(db, args.vaultId, args.targetUserId);
  }
  return { ok: true, member: { ...target, role: args.role } };
}

/**
 * Remove a member. Owners may remove anyone; a non-owner caller may only
 * remove THEMSELVES (self-leave). Removing the last owner is refused (409),
 * which also blocks the last owner's self-leave.
 */
export async function removeMember(
  db: MembersDb,
  args: { vaultId: string; targetUserId: string; callerUserId: string; callerRole: VaultRole },
): Promise<MemberRemoveResult> {
  const selfLeave = args.targetUserId === args.callerUserId;
  if (args.callerRole !== "owner" && !selfLeave) {
    return {
      ok: false,
      status: 403,
      message: "forbidden: only owners can remove other members (you may leave yourself)",
    };
  }
  const target = await db.getMember(args.vaultId, args.targetUserId);
  if (!target) return { ok: false, status: 404, message: "member not found" };
  if (!(await db.deleteMember(args.vaultId, args.targetUserId))) {
    return refusal(db, args.vaultId, args.targetUserId);
  }
  return { ok: true };
}
