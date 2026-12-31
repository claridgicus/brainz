/**
 * Service provisioning (SPEC-CLOUD.md "Service provisioning"): account-level
 * `bzs_` service keys that create vaults and mint vault-scoped `bz_` keys
 * without a session.
 *
 * - A service key is minted by a signed-in account in settings (session only,
 *   `/api/account/service-keys`), hashed at rest (SHA-256, like `bz_` keys),
 *   shown once, soft-revoked (`revoked_at`) so the audit trail keeps it.
 * - Rotating (`…/:keyId/rotate`) gives the same row a new secret; the previous
 *   one also works for SERVICE_KEY_ROTATION_OVERLAP_MS, unless the key is
 *   rotated again or revoked first.
 * - Scopes: `vaults:create` (create, archive, unarchive), `keys:mint` (mint and
 *   revoke vault keys), `vaults:read-meta` (list vaults and keys).
 * - Prefix (required since contracts 46): `vault_prefix` holds every vault it
 *   creates or manages to a slug prefix, and RESERVES that range: the
 *   account's active keys never overlap, personal vault creates inside an
 *   active key's range are refused (createVault), and a key can't be minted
 *   over a range a personal vault already uses. So a slug clash a service key
 *   sees (409) is always with a vault it could list anyway, never a personal
 *   one. A key minted before then has no prefix and reaches no vault.
 * - Reach (decision-service-provisioning-limits): a service key acts only on
 *   vaults the SAME account created through ANY of its service keys
 *   (`vault.provisioned_by` set) that match its prefix. The account's
 *   personal vaults are never reachable.
 * - It never reads vault content: `bzs_` is not a `bz_` key, so every vault
 *   route and `/mcp` refuse it, and the service routes return metadata only.
 * - Every authenticated call writes one `service_key_event` row (the audit
 *   log) BEFORE it runs, then the rolling-hour count of those rows is the
 *   per-key rate limit (insert-then-count, so concurrent calls can't overshoot).
 *   Calls refused with a 429 (`rate_limited`) don't count, so a client that
 *   keeps retrying is let back in once its allowed calls leave the window.
 *   The daily cron deletes rows older than SERVICE_KEY_EVENT_RETENTION_DAYS.
 */
import type { D1Database } from "@cloudflare/workers-types";
import type { RequestEvent } from "@sveltejs/kit";
import { serviceKeyScopeSchema, type ServiceKeyScope } from "@brainz/contracts";
import { and, count, eq, gt, isNotNull, isNull, ne, or } from "drizzle-orm";
import { SERVICE_KEY_EVENT_RETENTION_DAYS } from "#lib/service-key-retention.ts";
import { hashApiKey, parseBearer } from "./api-keys";
import { guarded, HttpError, requirePlatform } from "./api-util";
import { createDb, schema } from "./db";
import { RATE_WINDOW_MS } from "./rate-limit";
import { isOwnerExpired, WORKSPACE_EXPIRED_MESSAGE } from "./vault-access";
import type { VaultLimits } from "./vaults";

export const SERVICE_KEY_PREFIX = "bzs_";
const RANDOM_LENGTH = 32;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Active (unrevoked) service keys one account may hold. */
export const MAX_SERVICE_KEYS_PER_USER = 20;

/** How long a rotated-out secret keeps working (James, 2026-12-22). The Rotate dialog states it. */
export const SERVICE_KEY_ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;

/** The audit action of a rotate: written by the owner's session, so it is not one of the key's rate-limited calls. */
export const ROTATE_ACTION = "rotate";

/** Default service vaults one account may own (wrangler var SERVICE_MAX_VAULTS_PER_USER). */
export const DEFAULT_SERVICE_MAX_VAULTS_PER_USER = 500;
/** Default service vaults one account may create per rolling hour (SERVICE_VAULT_CREATE_RATE_LIMIT). */
export const DEFAULT_SERVICE_VAULT_CREATE_RATE_LIMIT = 60;
/** Default authenticated calls per service key per rolling hour (SERVICE_KEY_RATE_LIMIT). */
export const DEFAULT_SERVICE_KEY_RATE_LIMIT = 600;

/** Generate a plaintext service key: bzs_<32 base62 chars>. */
export function generateServiceKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(RANDOM_LENGTH));
  let out = SERVICE_KEY_PREFIX;
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

/** Does this look like a service key? (`bz_` keys never match, and vice versa.) */
export function isServiceKeyFormat(token: string): boolean {
  return /^bzs_[A-Za-z0-9]{32}$/.test(token);
}

/** Display prefix stored alongside the hash (e.g. "bzs_a1B2c…"), never enough to use. */
export function serviceKeyPrefixOf(key: string): string {
  return `${key.slice(0, SERVICE_KEY_PREFIX.length + 5)}…`;
}

/** The scopes stored on a row; unknown entries are dropped (fail closed). */
export function parseScopes(json: string): ServiceKeyScope[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s) => {
    const parsed = serviceKeyScopeSchema.safeParse(s);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Does a vault slug fall inside a key's prefix? A null prefix (a key minted
 * before prefixes were required) matches nothing: such a key reaches and
 * creates no vault until it is re-minted with a prefix.
 */
export function slugMatchesPrefix(slug: string, prefix: string | null): boolean {
  return prefix !== null && prefix !== "" && slug.startsWith(prefix);
}

/** Two prefixes overlap when either starts with the other (their slug ranges intersect). */
export function prefixesOverlap(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}


function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export interface ServiceEnv {
  SERVICE_MAX_VAULTS_PER_USER?: string;
  SERVICE_VAULT_CREATE_RATE_LIMIT?: string;
  SERVICE_KEY_RATE_LIMIT?: string;
}

/** The service-vault caps, counted apart from personal vaults (decision-service-provisioning-limits). */
export function serviceVaultLimitsFromEnv(env: ServiceEnv): VaultLimits {
  return {
    maxVaultsPerUser: positiveInt(env.SERVICE_MAX_VAULTS_PER_USER, DEFAULT_SERVICE_MAX_VAULTS_PER_USER),
    createsPerHour: positiveInt(env.SERVICE_VAULT_CREATE_RATE_LIMIT, DEFAULT_SERVICE_VAULT_CREATE_RATE_LIMIT),
  };
}

export function serviceKeyRateLimitFromEnv(env: ServiceEnv): number {
  return positiveInt(env.SERVICE_KEY_RATE_LIMIT, DEFAULT_SERVICE_KEY_RATE_LIMIT);
}

type ServiceKeyRow = typeof schema.serviceKey.$inferSelect;
type Db = ReturnType<typeof createDb>;

/** The wire shape of a service key (never the hash or plaintext); `mintedKeyCount` = live vault keys it minted. */
export function serviceKeyToWire(k: ServiceKeyRow, mintedKeyCount: number) {
  const overlapping = k.revokedAt === null && k.previousExpiresAt !== null && k.previousExpiresAt.getTime() > Date.now();
  return {
    id: k.id,
    name: k.name,
    keyPrefix: k.keyPrefix,
    scopes: parseScopes(k.scopesJson),
    vaultPrefix: k.vaultPrefix ?? null,
    createdAt: k.createdAt.toISOString(),
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
    previousKeyValidUntil: overlapping ? k.previousExpiresAt!.toISOString() : null,
    mintedKeyCount,
  };
}

/** An authenticated service-key call. Routes set `vaultId` / `apiKeyId` for the audit row. */
export interface ServiceCall {
  key: ServiceKeyRow;
  userId: string;
  scopes: ServiceKeyScope[];
  db: Db;
  vaultId: string | null;
  apiKeyId: string | null;
}

/**
 * Resolve the `bzs_` bearer to an active key whose account is not expired; null
 * when none. A rotated-out secret still resolves until its overlap ends.
 */
export async function resolveServiceKey(db: Db, token: string | null): Promise<ServiceKeyRow | null> {
  if (!token || !isServiceKeyFormat(token)) return null;
  const hash = await hashApiKey(token);
  const now = new Date();
  const rows = await db
    .select({ key: schema.serviceKey, ownerExpiresAt: schema.user.expiresAt })
    .from(schema.serviceKey)
    .innerJoin(schema.user, eq(schema.serviceKey.userId, schema.user.id))
    .where(
      and(
        isNull(schema.serviceKey.revokedAt),
        or(
          eq(schema.serviceKey.keyHash, hash),
          and(eq(schema.serviceKey.previousKeyHash, hash), gt(schema.serviceKey.previousExpiresAt, now)),
        ),
      ),
    )
    .limit(1);
  if (rows.length === 0) return null;
  if (isOwnerExpired(rows[0].ownerExpiresAt, now)) {
    throw new HttpError(401, WORKSPACE_EXPIRED_MESSAGE);
  }
  return rows[0].key;
}

async function finishEvent(
  db: Db,
  eventId: string,
  outcome: "ok" | "denied" | "rate_limited" | "error",
  status: number,
  call?: Pick<ServiceCall, "vaultId" | "apiKeyId">,
): Promise<void> {
  await db
    .update(schema.serviceKeyEvent)
    .set({ outcome, status, vaultId: call?.vaultId ?? null, apiKeyId: call?.apiKeyId ?? null })
    .where(eq(schema.serviceKeyEvent.id, eventId));
}

/**
 * A service route: authenticate the `bzs_` bearer (401), record the audit row,
 * apply the per-key rate limit (429), check `scope` (403; null = any), then run `fn`. The
 * audit row's outcome and status follow what `fn` returned or threw.
 */
export function serviceRoute(
  action: string,
  scope: ServiceKeyScope | null,
  fn: (call: ServiceCall, event: RequestEvent) => Promise<Response>,
): (event: RequestEvent) => Promise<Response> {
  return guarded(async (event) => {
    const platform = requirePlatform(event);
    const env = platform.env;
    const db = createDb(platform.env.DB);
    const key = await resolveServiceKey(db, parseBearer(event.request.headers.get("authorization")));
    if (!key) throw new HttpError(401, "provide a Bearer bzs_ service key");

    const now = new Date();
    const eventId = crypto.randomUUID();
    await db.insert(schema.serviceKeyEvent).values({
      id: eventId,
      serviceKeyId: key.id,
      action,
      outcome: "pending",
      status: null,
      vaultId: null,
      apiKeyId: null,
      ip: event.request.headers.get("cf-connecting-ip"),
      createdAt: now,
    });
    const [{ n }] = await db
      .select({ n: count() })
      .from(schema.serviceKeyEvent)
      .where(
        and(
          eq(schema.serviceKeyEvent.serviceKeyId, key.id),
          gt(schema.serviceKeyEvent.createdAt, new Date(now.getTime() - RATE_WINDOW_MS)),
          // A refused retry must not extend the lockout (this call's own row is
          // still "pending", so it counts).
          ne(schema.serviceKeyEvent.outcome, "rate_limited"),
          ne(schema.serviceKeyEvent.action, ROTATE_ACTION),
        ),
      );
    const limit = serviceKeyRateLimitFromEnv(env);
    if (n > limit) {
      await finishEvent(db, eventId, "rate_limited", 429).catch(() => {});
      throw new HttpError(429, `rate limited: a service key may make ${limit} calls per hour; try again later`);
    }

    // Touch last_used_at out of band; never block or fail the request on it.
    platform.context?.waitUntil?.(
      db
        .update(schema.serviceKey)
        .set({ lastUsedAt: now })
        .where(eq(schema.serviceKey.id, key.id))
        .then(
          () => {},
          () => {},
        ),
    );

    const scopes = parseScopes(key.scopesJson);
    if (scope !== null && !scopes.includes(scope)) {
      await finishEvent(db, eventId, "denied", 403).catch(() => {});
      throw new HttpError(403, `forbidden: this service key lacks the ${scope} scope`);
    }

    const call: ServiceCall = { key, userId: key.userId, scopes, db, vaultId: null, apiKeyId: null };
    try {
      const res = await fn(call, event);
      // Best effort: the work is saved, so a failed audit update must not turn
      // the response (which may carry a once-only plaintext key) into a 500.
      await finishEvent(db, eventId, res.status < 400 ? "ok" : "denied", res.status, call).catch(() => {});
      return res;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      await finishEvent(db, eventId, status < 500 ? "denied" : "error", status, call).catch(() => {});
      throw err;
    }
  });
}

/**
 * Daily retention (scheduled.ts): delete audit rows older than
 * SERVICE_KEY_EVENT_RETENTION_DAYS, for active and revoked keys alike. Going
 * through the key ids lets the (service_key_id, created_at) index find the old
 * rows, so a run never scans the whole log. It can't miss a row whose key is
 * gone: service_key_event.service_key_id is ON DELETE CASCADE, so deleting a
 * key (with its account) deletes its rows.
 *
 * One unbatched DELETE: each key writes few rows a day
 * (DEFAULT_SERVICE_KEY_RATE_LIMIT). Batch it if service-key traffic grows, as
 * a failed run is only logged and leaves rows past the promised days.
 */
export async function purgeServiceKeyEvents(db: D1Database, now: Date): Promise<void> {
  await db
    .prepare(
      `DELETE FROM service_key_event
        WHERE service_key_id IN (SELECT id FROM service_key) AND created_at < ?`,
    )
    .bind(now.getTime() - SERVICE_KEY_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    .run();
}

type VaultRow = typeof schema.vault.$inferSelect;

/**
 * The vaults an account's service keys may manage: created by the account
 * through a service key (`provisioned_by` set), and the account is STILL an
 * owner member. `vault.owner_id` never changes, so it alone would let a removed
 * creator back in (SPEC-CLOUD.md "Reach").
 */
function serviceVaultRows(call: ServiceCall, vaultId?: string) {
  return call.db
    .select({ vault: schema.vault })
    .from(schema.vault)
    .innerJoin(
      schema.vaultMember,
      and(
        eq(schema.vaultMember.vaultId, schema.vault.id),
        eq(schema.vaultMember.userId, call.userId),
        eq(schema.vaultMember.role, "owner"),
      ),
    )
    .where(
      and(
        eq(schema.vault.ownerId, call.userId),
        isNotNull(schema.vault.provisionedBy),
        vaultId === undefined ? undefined : eq(schema.vault.id, vaultId),
      ),
    )
    .orderBy(schema.vault.createdAt);
}

/**
 * A vault this service key may manage (serviceVaultRows), inside its prefix.
 * Anything else is a 404, indistinguishable from a missing vault.
 */
export async function requireServiceVault(call: ServiceCall, vaultId: string): Promise<VaultRow> {
  const vault = (await serviceVaultRows(call, vaultId))[0]?.vault;
  if (!vault || !slugMatchesPrefix(vault.slug, call.key.vaultPrefix ?? null)) {
    throw new HttpError(404, "vault not found");
  }
  call.vaultId = vault.id;
  return vault;
}

/** Every vault this service key may manage (see requireServiceVault), oldest first. */
export async function listServiceVaults(call: ServiceCall): Promise<VaultRow[]> {
  const rows = await serviceVaultRows(call);
  return rows.map((r) => r.vault).filter((v) => slugMatchesPrefix(v.slug, call.key.vaultPrefix ?? null));
}

function parseMetadata(json: string | null): Record<string, string> {
  if (!json) return {};
  try {
    const raw = JSON.parse(json) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  } catch {
    return {};
  }
}

/** The wire shape of a service vault: metadata only, never content. */
export function serviceVaultToWire(v: VaultRow) {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    createdAt: v.createdAt.toISOString(),
    archivedAt: v.archivedAt ? v.archivedAt.toISOString() : null,
    metadata: parseMetadata(v.metadataJson),
    provisionedBy: v.provisionedBy ?? "",
  };
}

/** The wire shape of a vault key as a service sees it. */
export function serviceVaultKeyToWire(k: typeof schema.apiKey.$inferSelect) {
  return {
    id: k.id,
    vaultId: k.vaultId,
    name: k.name,
    keyPrefix: k.keyPrefix,
    createdAt: k.createdAt.toISOString(),
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    role: k.role === "viewer" ? ("viewer" as const) : ("editor" as const),
  };
}
