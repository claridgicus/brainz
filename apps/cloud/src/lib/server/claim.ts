/**
 * The claim-to-persist domain (Wave G — agent self-signup guardrails).
 *
 * Model: agent `signup` provisions an ANONYMOUS workspace whose owner expires
 * in 7 days. Persistence requires the inbox owner's approval: the agent calls
 * `claim {email}` (or passes `email` to signup), we mint a 32-byte token
 * (SHA-256 hash at rest, 24 h TTL) and EMAIL `<origin>/claim/<token>` to the
 * human. The URL never appears in any tool result — a URL in agent context
 * proves nothing about a human. Approving on that page is the ONLY path that
 * binds the email, verifies it, and clears the owner's expiry.
 *
 * Anti-oracle: the claim tool's output is identical whether the address is
 * fresh (approval email w/ token) or already registered (notice email, no
 * token) — `{status: "sent", expiresAt}` either way.
 *
 * Everything runs against the small `ClaimDb` port so the flows are
 * unit-testable without a Workers/D1 runtime; `claimDbFrom` wires it to
 * drizzle/D1. Claim requests are counted in `magic_link_events` under the
 * existing guard limits (5/hour/email, 20/hour/IP) — same abuse surface
 * (unsolicited email to arbitrary addresses).
 */
import { claimInputSchema, type ClaimOutput } from "@brainz/contracts";
import { and, eq, isNull, ne, asc, sql } from "drizzle-orm";
import type { Db } from "./db";
import { schema } from "./db";
import { normalizeEmail } from "./email";
import { guardDepsFromDb, guardMagicLinkRequest } from "./magic-link-guard";
import type { Mailer } from "./mailer";
import { fail, guarded, ok, type ToolResult } from "./mcp";
import { MAGIC_LINK_EMAIL_LIMIT, MAGIC_LINK_IP_LIMIT } from "./rate-limit";
import type { VaultLimits } from "./vaults";

// ------------------------------------------------------ provisional identity

/** Placeholder domain for unclaimed accounts — `.invalid` can never receive mail. */
export const PLACEHOLDER_EMAIL_DOMAIN = "pending.brainz.invalid";

/** Display name of a not-yet-claimed workspace owner. */
export const UNCLAIMED_WORKSPACE_NAME = "Unclaimed workspace";

/** Provisional accounts expire 7 days after signup unless claimed. */
export const SIGNUP_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Claim-approval tokens live 24 hours. */
export const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

export function placeholderEmail(userId: string): string {
  return `unclaimed-${userId}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}

export function isPlaceholderEmail(email: string): boolean {
  return email.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
}

/** Provisional = still expiring AND still on the placeholder identity. */
export function isProvisionalOwner(owner: { email: string; expiresAt: Date | null }): boolean {
  return owner.expiresAt !== null && isPlaceholderEmail(owner.email);
}

// ------------------------------------------------------------------- tokens

/** Mint a claim token: 32 random bytes, hex-encoded (URL-safe). */
export function mintClaimToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 hex digest — the only form a token takes at rest. */
export async function hashClaimToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --------------------------------------------------------------------- port

export interface ClaimOwner {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
  expiresAt: Date | null;
}

export interface ClaimRow {
  id: string;
  userId: string;
  email: string;
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
  approvedAt: Date | null;
}

/** A vault owned by the provisional workspace — moved wholesale on reconcile. */
export interface ProvisionalVault {
  id: string;
  slug: string;
}

/** What the approval email + page show about the workspace being claimed. */
export interface WorkspaceSummary {
  vaultName: string;
  keyName: string;
  keyPrefix: string;
}

/**
 * Persistence port for the claim domain (drizzle/D1 in prod via `claimDbFrom`,
 * fakes in tests).
 */
export interface ClaimDb {
  getUserById(id: string): Promise<ClaimOwner | null>;
  /**
   * The existing (real) user for this email, case-insensitively, or null. Used
   * on approval to decide promote-in-place vs reconcile-to-existing. Matches how
   * sign-in normalizes email (compared lowercased), so `James@x.com` and
   * `james@x.com` resolve to the same account.
   */
  findUserByEmail(email: string): Promise<{ id: string } | null>;
  /** The owner's first vault + its first API key (what the claim attaches). */
  workspaceSummary(userId: string): Promise<WorkspaceSummary | null>;
  /** Every vault owned by the provisional workspace (usually one). */
  vaultsOwnedBy(userId: string): Promise<ProvisionalVault[]>;
  /** Slugs already taken on the target account — to dedupe on reconcile. */
  vaultSlugsOwnedBy(userId: string): Promise<Set<string>>;
  /**
   * The vault prefixes of the target account's ACTIVE service keys: slug
   * ranges reserved for service vaults (SPEC-CLOUD.md "Reserved prefixes"),
   * which a moved vault is renamed out of on reconcile.
   */
  activeServicePrefixesOf(userId: string): Promise<string[]>;
  /**
   * Atomic supersede: delete the owner's pending claims and store `row` in
   * their place, so a workspace never has two live links. Returns false, with
   * nothing stored, when the owner is no longer provisional (an approval
   * landed since the caller looked).
   */
  replacePendingClaims(row: ClaimRow): Promise<boolean>;
  getClaimByHash(tokenHash: string): Promise<ClaimRow | null>;
  /**
   * Atomic approval: bind email + verified + permanent + fixed name on the
   * user, stamp the claim approved, delete the user's OTHER pending claims.
   *
   * Returns false, with nothing changed, unless the claim is still pending and
   * the user still provisional when the batch runs.
   */
  approve(args: {
    userId: string;
    claimId: string;
    email: string;
    name: string;
    at: Date;
  }): Promise<boolean>;
  /**
   * Atomic reconcile: reassign every vault the provisional user owns when the
   * batch runs to `existingUserId` (applying any slug renames to dodge
   * collisions on the target account), grant the existing user an `owner`
   * vault_member row on every moved vault
   * (Wave M: membership is the access source of truth — the provisional
   * user's own member rows cascade away with their deletion), stamp the claim
   * approved, then DELETE the provisional user (which cascades away its
   * now-empty rows). api_key rows are vault_id-scoped, so they follow the
   * vault automatically; the keys the provisional user minted change hands. All in one D1 batch.
   *
   * Anything but "moved" changed nothing:
   *  - "conflict": the target account changed after the renames were picked (a
   *    service key was minted over a moved vault's slug, or another vault took
   *    it). The caller picks again and retries.
   *  - "over-limit": the account would own more than `maxVaultsPerUser`
   *    personal vaults. The claim stays pending.
   *  - "refused": the claim is no longer pending or the user no longer
   *    provisional. Final.
   */
  reconcile(args: {
    provisionalUserId: string;
    existingUserId: string;
    claimId: string;
    vaultRenames: { vaultId: string; slug: string }[];
    maxVaultsPerUser: number;
    at: Date;
  }): Promise<"moved" | "conflict" | "over-limit" | "refused">;
  /** Delete a pending (unapproved) claim by token hash. */
  deletePendingClaimByHash(tokenHash: string): Promise<void>;
  // Rate-limit counters over magic_link_events (shared with the sign-in guard).
  countRecentMagicLinkByEmail(email: string, since: Date): Promise<number>;
  countRecentMagicLinkByIp(ip: string, since: Date): Promise<number>;
  recordMagicLinkEvent(event: { email: string; ip: string; at: Date }): Promise<void>;
}

/** Does any message in the error's cause chain match? (drizzle wraps D1's error.) */
function errorMatches(err: unknown, pattern: RegExp): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    if (pattern.test(e.message)) return true;
  }
  return false;
}

/** Did a batch fail on `vault.slug`: NOT NULL (the reserved-range check) or the per-owner UNIQUE index? */
function isSlugConstraintError(err: unknown): boolean {
  return errorMatches(err, /(NOT NULL|UNIQUE) constraint failed:.*vault\.slug/i);
}

/** Did an approval batch fail on its `approvalGuard`? */
function isApprovalRefused(err: unknown): boolean {
  return errorMatches(err, /NOT NULL constraint failed:.*account_claims\.user_id/i);
}

/** Did a reconcile batch fail on its `vaultCapGuard`? */
function isOverVaultLimit(err: unknown): boolean {
  return errorMatches(err, /NOT NULL constraint failed:.*account_claims\.email/i);
}

/** `isProvisionalOwner` in SQL: a row iff the user is still provisional. */
function provisionalUser(userId: string) {
  return sql`SELECT 1 FROM user u
    WHERE u.id = ${userId} AND u.expires_at IS NOT NULL
      AND u.email LIKE ${`%@${PLACEHOLDER_EMAIL_DOMAIN}`}`;
}

/**
 * First statement of every approval batch: inserts nothing while the claim is
 * pending and its owner provisional; otherwise inserts a claim with a NULL
 * user_id, which fails NOT NULL and rolls the whole batch back. Checking inside
 * the batch is what stops an approval from touching an account that another
 * approval made permanent after approveClaim read it.
 */
function approvalGuard(db: Db, claimId: string, userId: string) {
  return db.insert(schema.accountClaim).select(sql`
    SELECT ${claimId}, NULL, '', '', 0, 0, NULL
     WHERE NOT EXISTS (
             SELECT 1 FROM account_claims c
              WHERE c.id = ${claimId} AND c.user_id = ${userId} AND c.approved_at IS NULL)
        OR NOT EXISTS (${provisionalUser(userId)})`);
}

/**
 * The vault cap, inside the reconcile batch: rolls it back (a claim with a NULL
 * email, same trick as `approvalGuard`) when the two accounts together own more
 * personal vaults than one may. A workspace with no vaults adds nothing, so it
 * never fails here. Service vaults are counted apart, as in createVault.
 */
function vaultCapGuard(db: Db, claimId: string, fromUserId: string, toUserId: string, max: number) {
  return db.insert(schema.accountClaim).select(sql`
    SELECT ${claimId}, ${fromUserId}, NULL, '', 0, 0, NULL
     WHERE EXISTS (SELECT 1 FROM vault WHERE owner_id = ${fromUserId} AND provisioned_by IS NULL)
       AND (SELECT COUNT(*) FROM vault
             WHERE owner_id IN (${fromUserId}, ${toUserId}) AND provisioned_by IS NULL) > ${max}`);
}

/** Times approveClaim re-picks slugs when the target account changes under it. */
const RECONCILE_ATTEMPTS = 5;

/** Wire the claim domain to the D1 control plane. */
export function claimDbFrom(db: Db): ClaimDb {
  const guard = guardDepsFromDb(db);
  return {
    getUserById: async (id) => {
      const rows = await db.select().from(schema.user).where(eq(schema.user.id, id)).limit(1);
      return rows[0] ?? null;
    },
    findUserByEmail: async (email) => {
      // Normalize the input (canonical form) AND lower() the column: our flows
      // normalize on write, but a human account created directly through Better
      // Auth could carry mixed case, so the column-side lower() is
      // belt-and-suspenders — a stray mixed-case row can never fork or dodge
      // this lookup.
      const normalized = normalizeEmail(email);
      const rows = await db
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(sql`lower(${schema.user.email})`, normalized))
        .limit(1);
      return rows[0] ?? null;
    },
    vaultsOwnedBy: async (userId) => {
      const rows = await db
        .select({ id: schema.vault.id, slug: schema.vault.slug })
        .from(schema.vault)
        .where(eq(schema.vault.ownerId, userId));
      return rows;
    },
    vaultSlugsOwnedBy: async (userId) => {
      const rows = await db
        .select({ slug: schema.vault.slug })
        .from(schema.vault)
        .where(eq(schema.vault.ownerId, userId));
      return new Set(rows.map((r) => r.slug));
    },
    activeServicePrefixesOf: async (userId) => {
      const rows = await db
        .select({ vaultPrefix: schema.serviceKey.vaultPrefix })
        .from(schema.serviceKey)
        .where(and(eq(schema.serviceKey.userId, userId), isNull(schema.serviceKey.revokedAt)));
      return rows.flatMap((r) => (r.vaultPrefix ? [r.vaultPrefix] : []));
    },
    workspaceSummary: async (userId) => {
      const rows = await db
        .select({
          vaultName: schema.vault.name,
          keyName: schema.apiKey.name,
          keyPrefix: schema.apiKey.keyPrefix,
        })
        .from(schema.vault)
        .innerJoin(schema.apiKey, eq(schema.apiKey.vaultId, schema.vault.id))
        .where(eq(schema.vault.ownerId, userId))
        .orderBy(asc(schema.vault.createdAt), asc(schema.apiKey.createdAt))
        .limit(1);
      return rows[0] ?? null;
    },
    replacePendingClaims: async (row) => {
      const [, inserted] = await db.batch([
        db
          .delete(schema.accountClaim)
          .where(
            and(eq(schema.accountClaim.userId, row.userId), isNull(schema.accountClaim.approvedAt)),
          ),
        db
          .insert(schema.accountClaim)
          .select(sql`
            SELECT ${row.id}, ${row.userId}, ${row.email}, ${row.tokenHash},
                   ${row.createdAt.getTime()}, ${row.expiresAt.getTime()}, NULL
             WHERE EXISTS (${provisionalUser(row.userId)})`)
          .returning({ id: schema.accountClaim.id }),
      ]);
      return inserted.length > 0;
    },
    getClaimByHash: async (tokenHash) => {
      const rows = await db
        .select()
        .from(schema.accountClaim)
        .where(eq(schema.accountClaim.tokenHash, tokenHash))
        .limit(1);
      return rows[0] ?? null;
    },
    approve: async ({ userId, claimId, email, name, at }) => {
      // One D1 batch = one implicit transaction: all or none.
      try {
        await db.batch([
          approvalGuard(db, claimId, userId),
          db
            .update(schema.user)
            .set({ email, emailVerified: true, expiresAt: null, name, updatedAt: at })
            .where(eq(schema.user.id, userId)),
          db.update(schema.accountClaim).set({ approvedAt: at }).where(eq(schema.accountClaim.id, claimId)),
          db
            .delete(schema.accountClaim)
            .where(
              and(
                eq(schema.accountClaim.userId, userId),
                ne(schema.accountClaim.id, claimId),
                isNull(schema.accountClaim.approvedAt),
              ),
            ),
        ]);
        return true;
      } catch (err) {
        if (isApprovalRefused(err)) return false;
        throw err;
      }
    },
    reconcile: async ({ provisionalUserId, existingUserId, claimId, vaultRenames, maxVaultsPerUser, at }) => {
      // One D1 batch = one implicit transaction. Order matters:
      //  0. refuse unless the claim is pending and its owner provisional,
      //  0b. refuse when the move would pass the target account's vault cap,
      //  1. rename any colliding vault slugs FIRST (still owned by the
      //     provisional user, so the (owner_id, slug) unique index can't clash
      //     with the target account's existing slugs yet),
      //  1b. re-check the reserved ranges now that nothing can interleave: a
      //     vault still inside an active service key's prefix (minted after
      //     the renames were picked) gets a NULL slug, which fails NOT NULL
      //     and rolls the whole batch back. A mint checks for personal vaults
      //     in its own insert, so whichever commits second sees the first,
      //  2. grant the existing user an `owner` membership on every vault the
      //     provisional user owns NOW, so one the agent created after the
      //     renames were picked gets its row too (Wave M: vault_member is the
      //     session-access source of truth). Upsert: if they were somehow already a member (e.g. via a
      //     prior invite), promote that row to owner instead of failing the
      //     (vault_id, user_id) unique index,
      //  2b. reassign those same vaults to the existing user,
      //  3. stamp the claim approved (audit trail; survives the user delete
      //     because account_claims.user_id points at the provisional row —
      //     which we delete last, cascading the claim away),
      //  3b. hand the keys it minted to the existing user: a key works only
      //     while its minter is an owner of the vault,
      //  4. DELETE the provisional user. Vaults were already moved off it, so
      //     the cascade only removes its leftover rows (sessions, its own
      //     member rows, its own pending claims). api_key rows are
      //     vault_id-scoped and moved with the vault, so they follow
      //     automatically.
      const statements = [
        approvalGuard(db, claimId, provisionalUserId),
        vaultCapGuard(db, claimId, provisionalUserId, existingUserId, maxVaultsPerUser),
        ...vaultRenames.map((r) =>
          db.update(schema.vault).set({ slug: r.slug }).where(eq(schema.vault.id, r.vaultId)),
        ),
        db
          .update(schema.vault)
          .set({ slug: sql`NULL` })
          .where(
            and(
              eq(schema.vault.ownerId, provisionalUserId),
              sql`EXISTS (
                SELECT 1 FROM service_key k
                 WHERE k.user_id = ${existingUserId} AND k.revoked_at IS NULL
                   AND k.vault_prefix IS NOT NULL AND k.vault_prefix <> ''
                   AND substr(${schema.vault.slug}, 1, length(k.vault_prefix)) = k.vault_prefix)`,
            ),
          ),
        db
          .insert(schema.vaultMember)
          .select(sql`
            SELECT lower(hex(randomblob(16))), v.id, ${existingUserId}, 'owner', ${at.getTime()}
              FROM vault v WHERE v.owner_id = ${provisionalUserId}`)
          .onConflictDoUpdate({
            target: [schema.vaultMember.vaultId, schema.vaultMember.userId],
            set: { role: "owner" },
          }),
        db
          .update(schema.vault)
          .set({ ownerId: existingUserId })
          .where(eq(schema.vault.ownerId, provisionalUserId)),
        db.update(schema.accountClaim).set({ approvedAt: at }).where(eq(schema.accountClaim.id, claimId)),
        db
          .update(schema.apiKey)
          .set({ createdBy: existingUserId })
          .where(eq(schema.apiKey.createdBy, provisionalUserId)),
        db.delete(schema.user).where(eq(schema.user.id, provisionalUserId)),
      ];
      // db.batch requires a non-empty tuple; the last two statements always run.
      try {
        await db.batch(statements as [(typeof statements)[number], ...typeof statements]);
        return "moved";
      } catch (err) {
        if (isApprovalRefused(err)) return "refused";
        if (isOverVaultLimit(err)) return "over-limit";
        if (isSlugConstraintError(err)) return "conflict";
        throw err;
      }
    },
    deletePendingClaimByHash: async (tokenHash) => {
      await db
        .delete(schema.accountClaim)
        .where(
          and(eq(schema.accountClaim.tokenHash, tokenHash), isNull(schema.accountClaim.approvedAt)),
        );
    },
    countRecentMagicLinkByEmail: (email, since) => guard.countRecentByEmail(email, since),
    countRecentMagicLinkByIp: (ip, since) => guard.countRecentByIp(ip, since),
    recordMagicLinkEvent: (event) => guard.record(event),
  };
}

// ------------------------------------------------------------ request claim

export interface ClaimRequestDeps {
  /** The claim persistence port (claimDbFrom(drizzleDb) in prod). */
  db: ClaimDb;
  mailer: Mailer;
  /** Request origin the approval URL is built on, e.g. https://brainz.brownmatter.ai */
  origin: string;
  /**
   * Rate-limit bucket of the client IP (resolveRateLimitIp): IPv4, or an IPv6
   * /64. Null when production saw no client IP: the claim is refused.
   */
  ip: string | null;
  now(): Date;
}

export type RequestClaimResult =
  | { ok: true; expiresAt: Date }
  | { ok: false; reason: "already-claimed" | "throttled" | "no-owner"; message: string };

const ALREADY_CLAIMED: RequestClaimResult = {
  ok: false,
  reason: "already-claimed",
  message: "already claimed — manage keys in the vault's settings page",
};

/**
 * Handle a claim request for the workspace owned by `userId`: supersede prior
 * pending claims, mint + store a hashed 24 h token, and EMAIL the approval
 * link. Already-registered addresses get a notice email instead (no token) —
 * the result is identical either way (no account-existence oracle). The
 * approval URL is never returned.
 */
export async function requestClaim(
  deps: ClaimRequestDeps,
  args: { userId: string; email: string },
): Promise<RequestClaimResult> {
  const email = normalizeEmail(args.email);
  const now = deps.now();

  const owner = await deps.db.getUserById(args.userId);
  if (!owner) {
    return { ok: false, reason: "no-owner", message: "workspace owner not found" };
  }
  if (!isProvisionalOwner(owner)) return ALREADY_CLAIMED;

  // Same abuse surface as the magic-link request path (unsolicited email to
  // arbitrary addresses), so the same durable guard + event table apply.
  if (deps.ip === null) {
    return { ok: false, reason: "throttled", message: "rate limited: missing client IP; retry through the edge" };
  }
  const { throttled } = await guardMagicLinkRequest(
    {
      now: deps.now,
      countRecentByEmail: deps.db.countRecentMagicLinkByEmail,
      countRecentByIp: deps.db.countRecentMagicLinkByIp,
      record: deps.db.recordMagicLinkEvent,
    },
    { email, ip: deps.ip },
  );
  if (throttled) {
    return {
      ok: false,
      reason: "throttled",
      message:
        `rate limit exceeded: at most ${MAGIC_LINK_EMAIL_LIMIT} claim/sign-in emails per hour per ` +
        `address (${MAGIC_LINK_IP_LIMIT}/hour per IP) — wait and try again later`,
    };
  }

  const expiresAt = new Date(now.getTime() + CLAIM_TTL_MS);

  // NB: we always mint an approval token, EVEN when the email already has an
  // account. The token travels only in the emailed link — reaching the real
  // inbox owner, whose click is the consent to RECONCILE (approveClaim moves the
  // provisional vault to their existing account and deletes the provisional
  // user; see the reconcile branch there). The tool result is `{status:"sent"}`
  // either way, so this is not an account-existence oracle. This replaces the
  // old notice-only dead-end that left the provisioned vault orphaned under the
  // provisional user (the incident that motivated this fix).
  const token = mintClaimToken();
  // A new request supersedes the owner's prior pending claims. Refused when an
  // approval made the owner permanent since the check above.
  const stored = await deps.db.replacePendingClaims({
    id: crypto.randomUUID(),
    userId: owner.id,
    email,
    tokenHash: await hashClaimToken(token),
    createdAt: now,
    expiresAt,
    approvedAt: null,
  });
  if (!stored) return ALREADY_CLAIMED;

  const summary = await deps.db.workspaceSummary(owner.id);
  await sendQuietly(() =>
    deps.mailer.sendClaimApproval?.({
      to: email,
      url: `${deps.origin}/claim/${token}`,
      vaultName: summary?.vaultName ?? "My vault",
      keyName: summary?.keyName ?? "agent-signup",
      keyPrefix: summary?.keyPrefix ?? "bz_…",
    }),
  );
  return { ok: true, expiresAt };
}

/**
 * Email delivery must never fail the (already-recorded) claim request — the
 * production mailer swallows its own send errors, but defend against any
 * unexpected throw too. Never logs the token/URL.
 */
async function sendQuietly(send: () => Promise<void> | undefined): Promise<void> {
  try {
    await send();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[claim] email delivery failed (claim still recorded): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// ---------------------------------------------------------------- validate

/** What the /claim/[token] approval page shows. */
export interface ClaimSummary {
  /** The email being bound. */
  email: string;
  vaultName: string;
  keyName: string;
  keyPrefix: string;
  /** When the workspace (owner account) was created. */
  createdAt: Date;
  /** When this claim token expires. */
  expiresAt: Date;
}

/**
 * Resolve a raw claim token to its pending claim + workspace summary, or null
 * when the token is unknown, expired, or already used, or its workspace is
 * already permanent.
 */
export async function validateClaimToken(
  db: ClaimDb,
  token: string,
  now: Date,
): Promise<ClaimSummary | null> {
  const claim = await db.getClaimByHash(await hashClaimToken(token));
  if (!claim || claim.approvedAt !== null || claim.expiresAt.getTime() <= now.getTime()) {
    return null;
  }
  const owner = await db.getUserById(claim.userId);
  if (!owner || !isProvisionalOwner(owner)) return null;
  const summary = await db.workspaceSummary(claim.userId);
  if (!summary) return null;
  return {
    email: claim.email,
    vaultName: summary.vaultName,
    keyName: summary.keyName,
    keyPrefix: summary.keyPrefix,
    createdAt: owner.createdAt,
    expiresAt: claim.expiresAt,
  };
}

// ----------------------------------------------------------------- approve

export type ApproveClaimResult =
  | { ok: true; userId: string; email: string; reconciled: boolean }
  | { ok: false; reason: "invalid" | "busy" | "vault-limit"; message: string };

const INVALID_CLAIM: ApproveClaimResult = {
  ok: false,
  reason: "invalid",
  message:
    "this claim link is invalid, expired, or already used — ask your agent to request a new claim",
};

/**
 * Deduplicate a slug against a set of already-taken slugs by appending `-2`,
 * `-3`, … until free. Pure + exported for testing.
 */
export function dedupeSlug(slug: string, taken: Set<string>): string {
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n++) {
    const candidate = `${slug}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * The slug a vault moved onto an account by reconcile gets: free on that
 * account (`taken`) AND outside every reserved service-key range
 * (`prefixes`), so a claimed vault never sits where a service key's 409 could
 * reveal it. Keeps the slug when it can; a reserved one moves to
 * `claimed-<slug>` or, when a prefix covers that too, `<c>-<slug>` for a
 * leading character no prefix starts with (one always exists: at most 20
 * active keys, 36 characters). Pure + exported for testing.
 */
export function claimSlug(slug: string, taken: Set<string>, prefixes: readonly string[]): string {
  const reserved = (s: string) => prefixes.some((p) => p !== "" && s.startsWith(p));
  const free = (s: string) => !taken.has(s) && !reserved(s);
  const bases = [slug, `claimed-${slug}`];
  const firsts = new Set(prefixes.map((p) => p[0]));
  const lead = [..."abcdefghijklmnopqrstuvwxyz0123456789"].find((c) => !firsts.has(c));
  if (lead) bases.push(`${lead}-${slug}`);
  for (const base of bases) {
    if (reserved(base)) continue;
    // Suffixing can step into a longer prefix (`claimed-x-2` under `claimed-x-`), so check each.
    for (let n = 1; n < 1000; n++) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (free(candidate)) return candidate;
    }
  }
  return `${lead ?? "v"}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Approve a claim — the ONLY path that persists a provisional workspace. The
 * INVARIANT: two users must never share an email, and a provisional identity
 * must never survive for an email that already has a real account.
 *
 * When the claim email becomes known here we branch on whether that email
 * already has a user (case-insensitively, matching sign-in normalization):
 *
 *  - EXISTING user → RECONCILE: reassign the provisional workspace's vault(s)
 *    to that user (deduping any slug that collides with a vault they already
 *    own), stamp the claim approved, and DELETE the provisional user. The
 *    workspace now appears in the existing account's dashboard (which filters
 *    vault by owner_id). api_key rows are vault_id-scoped, so they follow the
 *    vault automatically. This is the fix for the identity-fork incident.
 *    When the account would end up past `limits.maxVaultsPerUser`, nothing
 *    moves and the link keeps working, so the human can delete a vault and
 *    approve again. The hourly create limit doesn't apply: a move isn't a
 *    create, and each vault passed that limit on the provisional account.
 *
 *  - NO existing user → PROMOTE the provisional user in place: bind
 *    user.email = claim.email, emailVerified = true, clear expires_at, fix the
 *    placeholder name, stamp approved_at, delete the user's other pending
 *    claims.
 *
 * Single-use: a consumed/expired/unknown/superseded token never approves, and
 * no token approves once the workspace is permanent.
 */
export async function approveClaim(
  db: ClaimDb,
  token: string,
  now: Date,
  limits: Pick<VaultLimits, "maxVaultsPerUser">,
): Promise<ApproveClaimResult> {
  const claim = await db.getClaimByHash(await hashClaimToken(token));
  if (!claim || claim.approvedAt !== null || claim.expiresAt.getTime() <= now.getTime()) {
    return INVALID_CLAIM;
  }
  const owner = await db.getUserById(claim.userId);
  if (!owner) {
    return { ok: false, reason: "invalid", message: "the workspace this claim belongs to is gone" };
  }
  // A claim never touches an account that is already permanent. Both write
  // paths re-check this (and that the claim is still pending) in their batch.
  if (!isProvisionalOwner(owner)) return INVALID_CLAIM;

  const existing = await db.findUserByEmail(claim.email);

  // Guard: if the provisional owner IS already the account for this email
  // (shouldn't normally happen — a provisional owner carries a placeholder
  // email — but keeps the branch total), fall through to promote-in-place.
  if (existing && existing.id !== owner.id) {
    // RECONCILE to the existing account. Move every vault the provisional user
    // owns, renaming any slug that would collide with the target's existing
    // vaults so the (owner_id, slug) unique index holds after the move, or
    // that falls inside one of its active service keys' reserved prefixes.
    // The batch re-checks both, so a mint or create racing this just means
    // picking again.
    for (let attempt = 0; attempt < RECONCILE_ATTEMPTS; attempt++) {
      const vaults = await db.vaultsOwnedBy(owner.id);
      const taken = await db.vaultSlugsOwnedBy(existing.id);
      const prefixes = await db.activeServicePrefixesOf(existing.id);
      const vaultRenames: { vaultId: string; slug: string }[] = [];
      for (const v of vaults) {
        // Siblings' current slugs count too: the renames run one by one under
        // the provisional owner's own unique index.
        const siblings = vaults.filter((o) => o.id !== v.id).map((o) => o.slug);
        const deduped = claimSlug(v.slug, new Set([...taken, ...siblings]), prefixes);
        taken.add(deduped); // reserve so sibling vaults don't collide with each other
        if (deduped !== v.slug) vaultRenames.push({ vaultId: v.id, slug: deduped });
      }
      const outcome = await db.reconcile({
        provisionalUserId: owner.id,
        existingUserId: existing.id,
        claimId: claim.id,
        vaultRenames,
        maxVaultsPerUser: limits.maxVaultsPerUser,
        at: now,
      });
      if (outcome === "refused") return INVALID_CLAIM;
      if (outcome === "over-limit") {
        return {
          ok: false,
          reason: "vault-limit",
          message: `vault limit reached: an account can own at most ${limits.maxVaultsPerUser} vaults, and this workspace would take yours past that. Sign in and delete vaults to make room, then approve again before this link expires`,
        };
      }
      if (outcome === "moved") return { ok: true, userId: existing.id, email: claim.email, reconciled: true };
    }
    // Nothing moved and the link is still unused.
    return {
      ok: false,
      reason: "busy",
      message: "your account's vaults or service keys changed while approving — try again",
    };
  }

  // PROMOTE the provisional user in place.
  const name = owner.name === UNCLAIMED_WORKSPACE_NAME
    ? claim.email.split("@")[0] || claim.email
    : owner.name;
  const promoted = await db.approve({
    userId: owner.id,
    claimId: claim.id,
    email: claim.email,
    name,
    at: now,
  });
  if (!promoted) return INVALID_CLAIM;
  return { ok: true, userId: owner.id, email: claim.email, reconciled: false };
}

/** Decline a claim: delete the pending row; the workspace expires on schedule. */
export async function declineClaim(db: ClaimDb, token: string): Promise<void> {
  await db.deletePendingClaimByHash(await hashClaimToken(token));
}

// ------------------------------------------------------------ MCP tool glue

export interface ClaimToolDeps extends ClaimRequestDeps {
  /** Owner of the vault the calling API key is scoped to. */
  ownerId: string;
}

/**
 * Handler for the cloud-only authenticated `claim` MCP tool (CLOUD_MCP_TOOLS).
 * The result NEVER contains the approval URL — only the emailed link's expiry.
 */
export async function handleClaimTool(input: unknown, deps: ClaimToolDeps): Promise<ToolResult> {
  return guarded(async () => {
    const parsed = claimInputSchema.safeParse(input);
    if (!parsed.success) {
      return fail(`invalid claim input: ${parsed.error.issues[0]?.message ?? "bad arguments"}`);
    }
    const result = await requestClaim(deps, { userId: deps.ownerId, email: parsed.data.email });
    if (!result.ok) return fail(result.message);
    const output: ClaimOutput = { status: "sent", expiresAt: result.expiresAt.toISOString() };
    return ok(output);
  });
}
