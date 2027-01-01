/**
 * Vault access resolution for REST + MCP (Wave M: membership-based).
 *
 * Two credentials:
 * - Session cookie (locals.user): access iff the user has a `vault_member`
 *   row on the vault; the row's role (owner | editor | viewer) gates what
 *   they may do. Non-members get 404 — foreign vaults are indistinguishable
 *   from missing ones (no tenancy-existence leak).
 * - Bearer `bz_` API key: scoped to exactly its vault, data-plane only.
 *
 * A third, `bzd_` (SPEC-CLOUD.md "Terminal device login"), stands in for the
 * session only on the account routes that opt in (`requireAccount`,
 * `requireVaultAccess({ deviceToken: true })`); everywhere else it is a 401.
 *
 * ============================ PINNED DECISION ============================
 * API keys carry their row's data-plane ROLE: `editor` for every key minted
 * in the dashboard or over MCP (and every key from before service
 * provisioning), `viewer` only for keys a `bzs_` service key minted with
 * `role: "viewer"` (SPEC-CLOUD.md "Service provisioning"). Key MANAGEMENT
 * through these routes stays owner-only and session-only ("keys can't mint
 * keys"); service keys mint through /api/service/** and are never `bz_`
 * keys, so they authenticate nothing here. A key on an ARCHIVED vault is
 * refused (401), like an expired workspace. So is a key whose minter
 * (`created_by`, or the account of the service key that minted it) is no longer an OWNER member of the vault: minting is
 * owner-only, and a key never outlives its minter's ownership.
 * =========================================================================
 *
 * Role gates (enforced via `requireVaultAccess({ role })` at every route):
 * - owner  — everything: rename/delete vault, API keys, members, invites,
 *            plus all editor abilities. The LAST owner can never leave or be
 *            demoted/removed (see #lib/server/members).
 * - editor — concept/task reads + writes; NO keys/members/invites, no
 *            vault rename/delete.
 * - viewer — read-only (browse, search, context, related, lists); NO
 *            upserts, task mutations, or any admin surface.
 *
 * A MEMBER with an insufficient role gets 403 (they can already see the
 * vault, so this is not an existence leak); a NON-member gets 404.
 */
import type { RequestEvent } from "@sveltejs/kit";
import type { VaultRole } from "@brainz/contracts";
import { and, eq, sql } from "drizzle-orm";
import { hashApiKey, isApiKeyFormat, parseBearer } from "./api-keys";
import { HttpError, requirePlatform } from "./api-util";
import { createDb, schema } from "./db";
import { resolveDeviceToken } from "./device-login";

export type { VaultRole };

export interface VaultAccess {
  vault: typeof schema.vault.$inferSelect;
  via: "session" | "key";
  /** The caller's effective role: the member row's role, or the key's role (editor | viewer). */
  role: VaultRole;
  /**
   * Who this caller's reads are recorded against (SPEC.md "Last accessed"):
   * the signed-in user's name, or the bz_ key's name.
   */
  accessor: string;
  /**
   * The authenticated caller as a stable id, `user:<id>` or `key:<id>`:
   * recorded as a transition's `actor` (SPEC-CLOUD.md "Task workflows"),
   * next to the advisory `by` a request may name.
   */
  actor: string;
}

/** Role lattice: viewer < editor < owner. Pure + exported for unit testing. */
const ROLE_RANK: Record<VaultRole, number> = { viewer: 0, editor: 1, owner: 2 };

export function roleSatisfies(actual: VaultRole, required: VaultRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

/** The 403 body for members whose role is insufficient for the route. */
export function insufficientRoleMessage(required: VaultRole): string {
  return required === "owner"
    ? "forbidden: this action requires the owner role"
    : `forbidden: this action requires the ${required} role (viewers are read-only)`;
}

/**
 * The 401 body for keys whose provisional owner expired unclaimed (Wave G).
 * Surfaced verbatim on both REST and /mcp bearer paths.
 */
export const WORKSPACE_EXPIRED_MESSAGE =
  "workspace expired unclaimed — sign up again, or ask your human to approve the claim email";

/** The 401 body for a key whose vault a service archived (SPEC-CLOUD.md "Service provisioning"). */
export const VAULT_ARCHIVED_MESSAGE = "this vault is archived; its keys work again once it is unarchived";

/** A key row's data-plane role: `viewer` only when stored so; anything else is `editor`. */
export function keyRole(key: { role: string | null }): "editor" | "viewer" {
  return key.role === "viewer" ? "viewer" : "editor";
}

/**
 * Wave G expiry rule: a provisional owner (`expires_at` set by agent signup)
 * whose expiry has passed makes every key on their vaults unauthorized.
 * NULL = permanent account (human-created or claimed). Pure + exported for
 * unit testing.
 */
export function isOwnerExpired(ownerExpiresAt: Date | null, now: Date): boolean {
  return ownerExpiresAt !== null && ownerExpiresAt.getTime() < now.getTime();
}

/**
 * Resolve an api_key row (+vault) from a bearer token; null when invalid.
 *
 * This is the single bearer-auth chokepoint for BOTH surfaces — every REST
 * route goes through requireVaultAccess → resolveApiKey, and /mcp calls it
 * directly — so the Wave G owner-expiry rejection lives here: a key whose
 * vault owner is past `expires_at` throws a 401 HttpError with
 * WORKSPACE_EXPIRED_MESSAGE (a message-carrying rejection, unlike the silent
 * null for unknown keys).
 *
 * A key whose minter is no longer an owner member of its vault is null, like a
 * revoked one. The `vault_owner_removed` / `vault_owner_demoted` triggers
 * (migration 0022) also delete such keys, so a re-add revives none. Keys from before
 * `created_by` whose minter can't be known keep working.
 */
export async function resolveApiKey(
  event: RequestEvent,
): Promise<{ key: typeof schema.apiKey.$inferSelect; vault: typeof schema.vault.$inferSelect } | null> {
  const token = parseBearer(event.request.headers.get("authorization"));
  if (!token || !isApiKeyFormat(token)) return null;
  const platform = requirePlatform(event);
  const db = createDb(platform.env.DB);
  const keyHash = await hashApiKey(token);
  const rows = await db
    .select({
      key: schema.apiKey,
      vault: schema.vault,
      ownerExpiresAt: schema.user.expiresAt,
      serviceUserId: schema.serviceKey.userId,
      minterRole: schema.vaultMember.role,
    })
    .from(schema.apiKey)
    .innerJoin(schema.vault, eq(schema.apiKey.vaultId, schema.vault.id))
    .innerJoin(schema.user, eq(schema.vault.ownerId, schema.user.id))
    .leftJoin(schema.serviceKey, eq(schema.apiKey.mintedBy, schema.serviceKey.id))
    .leftJoin(
      schema.vaultMember,
      and(
        eq(schema.vaultMember.vaultId, schema.apiKey.vaultId),
        eq(schema.vaultMember.userId, sql`coalesce(${schema.apiKey.createdBy}, ${schema.serviceKey.userId})`),
      ),
    )
    .where(eq(schema.apiKey.keyHash, keyHash))
    .limit(1);
  if (rows.length === 0) return null;
  const minterKnown = rows[0].key.createdBy !== null || rows[0].serviceUserId !== null;
  if (minterKnown && rows[0].minterRole !== "owner") return null;
  if (isOwnerExpired(rows[0].ownerExpiresAt, new Date())) {
    throw new HttpError(401, WORKSPACE_EXPIRED_MESSAGE);
  }
  if (rows[0].vault.archivedAt) throw new HttpError(401, VAULT_ARCHIVED_MESSAGE);
  // Touch last_used_at out of band; never block or fail the request on it.
  const touch = db
    .update(schema.apiKey)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.apiKey.id, rows[0].key.id))
    .then(
      () => {},
      () => {},
    );
  platform.context.waitUntil(touch);
  return { key: rows[0].key, vault: rows[0].vault };
}

/**
 * Look up the caller's membership role on a vault (session path). Exported
 * for the routes that need the role without the full access ceremony.
 */
export async function memberRole(
  db: ReturnType<typeof createDb>,
  vaultId: string,
  userId: string,
): Promise<VaultRole | null> {
  const rows = await db
    .select({ role: schema.vaultMember.role })
    .from(schema.vaultMember)
    .where(and(eq(schema.vaultMember.vaultId, vaultId), eq(schema.vaultMember.userId, userId)))
    .limit(1);
  return rows.length > 0 ? (rows[0].role as VaultRole) : null;
}

export interface VaultAccessOptions {
  /** Restrict to cookie sessions (vault mutation, key/member/invite management). */
  sessionOnly?: boolean;
  /** Also accept a `bzd_` device token, acting as its account's user (vault key management). */
  deviceToken?: boolean;
  /**
   * Minimum role required (default "viewer" — i.e. any member). Insufficient
   * role → 403 for a member; non-members are always 404. Bearer keys carry
   * their own role, at most "editor" (see the pinned decision above), so
   * `role: "owner"` routes must also be `sessionOnly` — keys never satisfy them.
   */
  role?: VaultRole;
}

/**
 * Require access to `vaultId` (route param). Session users get vaults they
 * are MEMBERS of (role-gated); bearer keys get exactly their vault with
 * their own role (editor, or viewer for a service-minted read key).
 */
export async function requireVaultAccess(
  event: RequestEvent,
  vaultId: string,
  opts: VaultAccessOptions = {},
): Promise<VaultAccess> {
  const platform = requirePlatform(event);
  const db = createDb(platform.env.DB);
  const required = opts.role ?? "viewer";

  const user = event.locals.user ?? (opts.deviceToken ? await resolveDeviceToken(event) : null);
  if (user) {
    const rows = await db
      .select({ vault: schema.vault, role: schema.vaultMember.role })
      .from(schema.vaultMember)
      .innerJoin(schema.vault, eq(schema.vaultMember.vaultId, schema.vault.id))
      .where(
        and(eq(schema.vaultMember.vaultId, vaultId), eq(schema.vaultMember.userId, user.id)),
      )
      .limit(1);
    // Non-member: 404, not 403 — foreign vaults must be indistinguishable
    // from missing ones.
    if (rows.length === 0) throw new HttpError(404, "vault not found");
    const role = rows[0].role as VaultRole;
    if (!roleSatisfies(role, required)) {
      throw new HttpError(403, insufficientRoleMessage(required));
    }
    const accessor = user.name?.trim() || "a user";
    return { vault: rows[0].vault, via: "session", role, accessor, actor: `user:${user.id}` };
  }

  if (!opts.sessionOnly) {
    const resolved = await resolveApiKey(event);
    if (resolved) {
      if (resolved.vault.id !== vaultId) throw new HttpError(404, "vault not found");
      // Pinned decision: a key carries its row's role (editor | viewer).
      const role: VaultRole = keyRole(resolved.key);
      if (!roleSatisfies(role, required)) {
        // An owner-only route is session-only (401 above); a viewer key on a
        // write route is a 403 like a viewer member's.
        if (required === "owner") throw new HttpError(401, "authentication required");
        throw new HttpError(403, insufficientRoleMessage(required));
      }
      return {
        vault: resolved.vault,
        via: "key",
        role,
        accessor: resolved.key.name,
        actor: `key:${resolved.key.id}`,
      };
    }
  }

  throw new HttpError(401, "authentication required");
}

/** Require a cookie session (401 otherwise) and return the user. */
export function requireUser(event: RequestEvent): NonNullable<App.Locals["user"]> {
  if (!event.locals.user) throw new HttpError(401, "authentication required");
  return event.locals.user;
}

/**
 * Require a cookie session or a `bzd_` device token (401 otherwise) and return
 * the account. Only for the routes SPEC-CLOUD.md "Terminal device login" lists.
 */
export async function requireAccount(event: RequestEvent): Promise<{ id: string }> {
  const user = event.locals.user ?? (await resolveDeviceToken(event));
  if (!user) throw new HttpError(401, "authentication required");
  return user;
}
