/**
 * D1-backed rate limiting for the magic-link REQUEST path (audit HIGH fix).
 *
 * Better Auth's magic-link plugin has an in-memory limiter, but Workers spin up
 * a fresh instance per request, so it can't stop an attacker mail-bombing an
 * address or enumerating accounts across the fleet. This guard runs in
 * hooks.server.ts BEFORE Better Auth handles `POST /api/auth/sign-in/magic-link`
 * and enforces a durable rolling-window limit:
 *   - per email: 5 / hour  (stops mail-bombing one address)
 *   - per IP:    20 / hour (stops one client bombing many addresses)
 *
 * On a trip it returns a friendly 429 and NEVER reveals whether the email
 * exists (the normal success response is a generic "check your inbox" anyway).
 * Every attempt counts against its IP; only one within the IP cap counts
 * against the email.
 *
 * The decision logic runs against a small port (`GuardDeps`) so it is
 * unit-testable without a Workers/D1 runtime; `guardDepsFromDb` wires it to
 * drizzle/D1.
 */
import { and, count, eq, gt } from "drizzle-orm";
import type { Db } from "./db";
import { schema } from "./db";
import { normalizeEmail } from "./email";
import {
  exceedsRateLimitInclusive,
  MAGIC_LINK_EMAIL_LIMIT,
  MAGIC_LINK_IP_LIMIT,
  rateWindowStart,
} from "./rate-limit";

/** The Better Auth endpoint that mints + emails a magic link. */
export const MAGIC_LINK_REQUEST_PATH = "/api/auth/sign-in/magic-link";

export interface GuardDeps {
  now(): Date;
  /** Record an attempt BEFORE counting it (see guardMagicLinkRequest). */
  record(event: { email: string; ip: string; at: Date }): Promise<void>;
  countRecentByEmail(email: string, since: Date): Promise<number>;
  countRecentByIp(ip: string, since: Date): Promise<number>;
}

export interface GuardResult {
  throttled: boolean;
}

/** Namespaces password-failure rows in magic_link_events (see reviewer-login.ts). */
export const PASSWORD_BUCKET_PREFIX = "password:";

/** The unused key of a row that counts against only one of the two buckets. */
const NO_KEY = "";

/**
 * The email bucket of a magic-link request. The address is caller-supplied and
 * not validated yet, so one that spells a password-failure key is moved out of
 * that namespace: a sign-in request must never spend a reviewer's allowance.
 */
function emailBucket(email: string): string {
  const key = normalizeEmail(email);
  return key.startsWith(PASSWORD_BUCKET_PREFIX) ? `magic:${key}` : key;
}

/**
 * Enforce the magic-link request limit for (email, ip). Returns whether the
 * request should be throttled.
 *
 * Each bucket is RECORDED first and only THEN counted (audit HIGH, TOCTOU):
 * every concurrent request commits its own row before any of them counts, so
 * at most `cap` requests can observe a count at or below the cap. The count
 * includes this attempt (the Nth attempt sees N), hence the inclusive
 * (count > limit) test. Rows fall out of the count as the window slides.
 *
 * The IP bucket goes first, in a row of its own. A request over the IP cap
 * stops there and never reaches the email bucket: otherwise one client could
 * keep any number of addresses locked out of sign-in with requests that were
 * all refused. Refused requests still count against the IP.
 */
export async function guardMagicLinkRequest(
  deps: GuardDeps,
  args: { email: string; ip: string },
): Promise<GuardResult> {
  const now = deps.now();
  const since = rateWindowStart(now);

  await deps.record({ email: NO_KEY, ip: args.ip, at: now });
  if (exceedsRateLimitInclusive(await deps.countRecentByIp(args.ip, since), MAGIC_LINK_IP_LIMIT)) {
    return { throttled: true };
  }

  // The SAME canonical key for the record and the count, so case-variants of
  // one address share a bucket.
  const email = emailBucket(args.email);
  await deps.record({ email, ip: NO_KEY, at: now });
  return {
    throttled: exceedsRateLimitInclusive(await deps.countRecentByEmail(email, since), MAGIC_LINK_EMAIL_LIMIT),
  };
}

/** Wire the guard to the D1 control plane. */
export function guardDepsFromDb(db: Db): GuardDeps {
  const countSince = async (
    column: typeof schema.magicLinkEvent.email | typeof schema.magicLinkEvent.ip,
    value: string,
    since: Date,
  ): Promise<number> => {
    const rows = await db
      .select({ n: count() })
      .from(schema.magicLinkEvent)
      .where(and(eq(column, value), gt(schema.magicLinkEvent.createdAt, since)));
    return rows[0]?.n ?? 0;
  };
  return {
    now: () => new Date(),
    // Normalize on BOTH the count and the record so the email bucket is keyed
    // canonically even if a caller reaches these directly (belt-and-suspenders
    // on top of guardMagicLinkRequest, which already normalizes).
    countRecentByEmail: (email, since) =>
      countSince(schema.magicLinkEvent.email, normalizeEmail(email), since),
    countRecentByIp: (ip, since) => countSince(schema.magicLinkEvent.ip, ip, since),
    record: async ({ email, ip, at }) => {
      await db.insert(schema.magicLinkEvent).values({
        id: crypto.randomUUID(),
        email: normalizeEmail(email),
        ip,
        createdAt: at,
      });
    },
  };
}

/** Friendly throttle response — no account-existence leak. */
export function throttleResponse(): Response {
  return new Response(
    JSON.stringify({
      message:
        "Too many sign-in requests. Please wait a bit before requesting another link " +
        `(limit ${MAGIC_LINK_EMAIL_LIMIT}/hour per email, ${MAGIC_LINK_IP_LIMIT}/hour per address).`,
    }),
    { status: 429, headers: { "content-type": "application/json" } },
  );
}
