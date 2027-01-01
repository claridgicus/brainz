/**
 * Terminal device login (SPEC-CLOUD.md "Terminal device login"): `brainz login`
 * without a browser on the machine, after RFC 8628.
 *
 *   CLI  POST /api/device/code   → device code (secret) + user code (typed by a person)
 *   user /device                 → signed in, sees who is asking, approves or denies
 *   CLI  POST /api/device/token  → pending… then, once, a `bzd_` account token
 *
 * - Codes live DEVICE_CODE_TTL_SECONDS and are single-use: the exchange inserts
 *   the token from the approved row and marks it used in one transaction. The
 *   token's id is the device code's hash, so the account page can list and
 *   revoke an approval before the device collects it, under the same id.
 * - At rest: device codes and tokens as SHA-256; user codes as an HMAC with the
 *   auth secret (8 letters are too few for a plain hash).
 * - Limits (rows in device_login_event, counted inside the insert): codes requested per
 *   IP and overall, and user codes looked up per account, so nobody can search
 *   for a stranger's pending code. Polling faster than the interval is a
 *   `slow_down`, which lengthens it by 5 seconds.
 * - A token acts as its account only on the routes that opt in (requireAccount,
 *   `requireVaultAccess({ deviceToken: true })`): never vault content, `/mcp`,
 *   members, or the account's other tokens.
 */
import type { D1Database } from "@cloudflare/workers-types";
import type { RequestEvent } from "@sveltejs/kit";
import type { DeviceCodeResponse, DeviceToken, DeviceTokenError, DeviceTokenResponse } from "@brainz/contracts";
import { hashApiKey, parseBearer } from "./api-keys";
import { HttpError, requirePlatform } from "./api-util";
// An import cycle through vault-access; safe, as no module in it calls another while loading.
import { randomToken } from "./oauth";
import { rateLimitBucket, RATE_WINDOW_MS } from "./rate-limit";

export const DEVICE_TOKEN_PREFIX = "bzd_";
const DEVICE_CODE_PREFIX = "bzdc_";

export const DEVICE_CODE_TTL_SECONDS = 10 * 60;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
const SLOW_DOWN_SECONDS = 5;
const MAX_INTERVAL_SECONDS = 60;
/** A poll this much early still counts as on time (network jitter). */
const POLL_TOLERANCE_MS = 500;

/** Codes one IP (IPv6: /48) may request per rolling hour. */
export const DEVICE_START_LIMIT = 20;
/** Backstop on codes requested per rolling hour by everyone together. */
export const DEVICE_START_GLOBAL_LIMIT = 5_000;
/** User codes one account may look up, approve or deny per rolling hour. */
export const DEVICE_ENTER_LIMIT = 30;
/** Device tokens (plus approved, not yet collected codes) one account may hold. */
export const MAX_DEVICE_TOKENS_PER_USER = 20;

/** The page where a person enters the code. */
export const DEVICE_PATH = "/device";

/** 20 consonants: no vowels (no words), nothing that reads as a digit. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;

/** A user code as shown: `BCDF-GHJK`, uniformly random. */
export function generateUserCode(): string {
  let out = "";
  while (out.length < USER_CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      // 240 = 12 × 20: dropping the rest keeps every letter equally likely.
      if (b < 240 && out.length < USER_CODE_LENGTH) out += USER_CODE_ALPHABET[b % 20];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** What a person typed (any case, spaces, dashes) as `BCDF-GHJK`; null when it can't be a code. */
export function normalizeUserCode(raw: string): string | null {
  const letters = raw.toUpperCase().replace(/[\s\-–—_]/g, "");
  if (letters.length !== USER_CODE_LENGTH) return null;
  if ([...letters].some((c) => !USER_CODE_ALPHABET.includes(c))) return null;
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

async function hashUserCode(code: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`device-user-code:${code}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isDeviceTokenFormat(token: string): boolean {
  return /^bzd_[A-Za-z0-9]{40}$/.test(token);
}

/**
 * Record one attempt unless its bucket (or, for `start:` buckets, all of them
 * together) is full; true when refused. One statement, so concurrent attempts
 * can't pass a limit together.
 */
async function throttled(db: D1Database, bucket: string, limit: number, now: Date): Promise<boolean> {
  const since = now.getTime() - RATE_WINDOW_MS;
  const global = bucket.startsWith("start:");
  const row = await db
    .prepare(
      `INSERT INTO device_login_event (id, bucket, created_at)
       SELECT ?, ?, ?
        WHERE (SELECT COUNT(*) FROM device_login_event WHERE bucket = ? AND created_at > ?) < ?
        ${global ? `AND (SELECT COUNT(*) FROM device_login_event WHERE created_at > ? AND bucket LIKE 'start:%') < ?` : ""}
       RETURNING 1 AS ok`,
    )
    .bind(crypto.randomUUID(), bucket, now.getTime(), bucket, since, limit, ...(global ? [since, DEVICE_START_GLOBAL_LIMIT] : []))
    .first<{ ok: number }>();
  return row === null;
}

/** Delete expired codes and rate-limit rows past the window (each new request, and the daily cron). */
export async function purgeDeviceLogins(db: D1Database, now: Date): Promise<void> {
  await db.prepare(`DELETE FROM device_code WHERE expires_at < ?`).bind(now.getTime()).run();
  await db.prepare(`DELETE FROM device_login_event WHERE created_at < ?`).bind(now.getTime() - RATE_WINDOW_MS).run();
}

/** POST /api/device/code. `bucketIp` is the rate-limit key, `ip` what the approval screen shows. */
export async function startDeviceLogin(
  db: D1Database,
  opts: { clientName: string; ip: string | null; bucketIp: string; issuer: string; secret: string; now: Date },
): Promise<DeviceCodeResponse> {
  const { now } = opts;
  await purgeDeviceLogins(db, now);
  if (await throttled(db, `start:${rateLimitBucket(opts.bucketIp, 48)}`, DEVICE_START_LIMIT, now)) {
    throw new HttpError(429, "too many login requests; try again later");
  }

  const deviceCode = randomToken(DEVICE_CODE_PREFIX);
  const deviceCodeHash = await hashApiKey(deviceCode);
  // A user code clashes with a live one about once in 25 billion: draw again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const userCode = generateUserCode();
    const inserted = await db
      .prepare(
        `INSERT INTO device_code (device_code_hash, user_code_hash, client_name, ip, status, interval_seconds, created_at, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
         ON CONFLICT (user_code_hash) DO NOTHING RETURNING 1 AS ok`,
      )
      .bind(
        deviceCodeHash,
        await hashUserCode(userCode, opts.secret),
        opts.clientName,
        opts.ip,
        DEVICE_POLL_INTERVAL_SECONDS,
        now.getTime(),
        now.getTime() + DEVICE_CODE_TTL_SECONDS * 1000,
      )
      .first<{ ok: number }>();
    if (!inserted) continue;
    const page = `${opts.issuer}${DEVICE_PATH}`;
    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: page,
      verification_uri_complete: `${page}?code=${userCode}`,
      expires_in: DEVICE_CODE_TTL_SECONDS,
      interval: DEVICE_POLL_INTERVAL_SECONDS,
    };
  }
  throw new HttpError(503, "could not issue a login code; try again");
}

const POLL_ERRORS: Record<DeviceTokenError["error"], string> = {
  authorization_pending: "waiting for someone to approve the code",
  slow_down: "polling too fast; wait 5 more seconds between polls",
  access_denied: "the request was denied",
  expired_token: "the code expired before it was approved",
  invalid_grant: "unknown or already used device code",
};

export type PollResult = { ok: true; body: DeviceTokenResponse } | { ok: false; body: DeviceTokenError };

const refuse = (error: DeviceTokenError["error"]): PollResult => ({
  ok: false,
  body: { error, error_description: POLL_ERRORS[error] },
});

/** POST /api/device/token: one poll. The first poll after approval gets the token; later ones are `invalid_grant`. */
export async function pollDeviceLogin(db: D1Database, deviceCode: string, now: Date): Promise<PollResult> {
  const hash = await hashApiKey(deviceCode);
  const row = await db
    .prepare(`SELECT status, expires_at FROM device_code WHERE device_code_hash = ?`)
    .bind(hash)
    .first<{ status: string; expires_at: number }>();
  if (!row || row.status === "used") return refuse("invalid_grant");
  if (row.status === "denied") return refuse("access_denied");
  if (row.expires_at <= now.getTime()) return refuse("expired_token");

  if (row.status !== "approved") {
    // Checked and recorded in one statement, so polls that arrive together can't all be on time.
    const onTime = await db
      .prepare(
        `UPDATE device_code SET last_polled_at = ?
          WHERE device_code_hash = ? AND (last_polled_at IS NULL OR ? - last_polled_at >= interval_seconds * 1000 - ?)
         RETURNING 1 AS ok`,
      )
      .bind(now.getTime(), hash, now.getTime(), POLL_TOLERANCE_MS)
      .first<{ ok: number }>();
    if (onTime) return refuse("authorization_pending");
    await db
      .prepare(
        `UPDATE device_code SET last_polled_at = ?, interval_seconds = MIN(interval_seconds + ?, ?) WHERE device_code_hash = ?`,
      )
      .bind(now.getTime(), SLOW_DOWN_SECONDS, MAX_INTERVAL_SECONDS, hash)
      .run();
    return refuse("slow_down");
  }

  // One transaction: the token is made from the approved row, which is then
  // used up, so concurrent polls can't both get one.
  const token = randomToken(DEVICE_TOKEN_PREFIX);
  const tokenHash = await hashApiKey(token);
  await db.batch([
    db
      .prepare(
        `INSERT INTO device_token (id, user_id, name, token_hash, token_prefix, created_at)
         SELECT device_code_hash, user_id, client_name, ?, ?, ? FROM device_code
          WHERE device_code_hash = ? AND status = 'approved' AND expires_at > ?`,
      )
      .bind(tokenHash, `${token.slice(0, DEVICE_TOKEN_PREFIX.length + 5)}…`, now.getTime(), hash, now.getTime()),
    db
      .prepare(
        `UPDATE device_code SET status = 'used'
          WHERE device_code_hash = ? AND EXISTS (SELECT 1 FROM device_token WHERE token_hash = ?)`,
      )
      .bind(hash, tokenHash),
  ]);
  const issued = await db
    .prepare(`SELECT u.email AS email FROM device_token t JOIN user u ON u.id = t.user_id WHERE t.token_hash = ?`)
    .bind(tokenHash)
    .first<{ email: string }>();
  if (!issued) return refuse("invalid_grant");
  return { ok: true, body: { access_token: token, token_type: "Bearer", token_id: hash, account_email: issued.email } };
}

/** What the approval screen shows about a pending request. */
export interface PendingDeviceLogin {
  clientName: string;
  ip: string | null;
  createdAt: string;
  expiresAt: string;
}

const TOO_MANY_CODES = "Too many codes entered. Wait an hour and try again.";
const NOT_PENDING =
  "That code isn't waiting for approval. It may have expired or been used: run `brainz login` again for a new one.";

/** A signed-in user looks up the code they typed (counts against DEVICE_ENTER_LIMIT). */
export async function findPendingDeviceLogin(
  db: D1Database,
  opts: { userId: string; userCode: string; secret: string; now: Date },
): Promise<PendingDeviceLogin> {
  const { now } = opts;
  if (await throttled(db, `enter:${opts.userId}`, DEVICE_ENTER_LIMIT, now)) throw new HttpError(429, TOO_MANY_CODES);
  const row = await db
    .prepare(
      `SELECT client_name, ip, created_at, expires_at FROM device_code
        WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(await hashUserCode(opts.userCode, opts.secret), now.getTime())
    .first<{ client_name: string; ip: string | null; created_at: number; expires_at: number }>();
  if (!row) throw new HttpError(404, NOT_PENDING);
  return {
    clientName: row.client_name,
    ip: row.ip,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/** Approve or deny a pending code as `userId`; returns the client's name. Only the first decision counts. */
export async function decideDeviceLogin(
  db: D1Database,
  opts: { userId: string; userCode: string; secret: string; approve: boolean; now: Date },
): Promise<string> {
  const { now, userId, approve } = opts;
  if (await throttled(db, `enter:${userId}`, DEVICE_ENTER_LIMIT, now)) throw new HttpError(429, TOO_MANY_CODES);
  const hash = await hashUserCode(opts.userCode, opts.secret);
  const held = `(SELECT COUNT(*) FROM device_token WHERE user_id = ?)
    + (SELECT COUNT(*) FROM device_code WHERE user_id = ? AND status = 'approved' AND expires_at > ?)`;
  const t = now.getTime();
  const decided = await db
    .prepare(
      `UPDATE device_code SET status = ?, user_id = ?
        WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?
          ${approve ? `AND ${held} < ?` : ""}
        RETURNING client_name`,
    )
    .bind(
      approve ? "approved" : "denied",
      userId,
      hash,
      t,
      ...(approve ? [userId, userId, t, MAX_DEVICE_TOKENS_PER_USER] : []),
    )
    .first<{ client_name: string }>();
  if (decided) return decided.client_name;
  if (approve) {
    const row = await db.prepare(`SELECT ${held} AS n`).bind(userId, userId, t).first<{ n: number }>();
    if ((row?.n ?? 0) >= MAX_DEVICE_TOKENS_PER_USER) {
      throw new HttpError(
        403,
        `Your account already has ${MAX_DEVICE_TOKENS_PER_USER} signed-in devices. Revoke one on your account page first.`,
      );
    }
  }
  throw new HttpError(404, NOT_PENDING);
}

/** The account behind a `bzd_` bearer token, or null. Touches last_used_at out of band. */
export async function resolveDeviceToken(
  event: RequestEvent,
): Promise<{ id: string; name: string | null; tokenId: string } | null> {
  const token = parseBearer(event.request.headers.get("authorization"));
  if (!token || !isDeviceTokenFormat(token)) return null;
  const platform = requirePlatform(event);
  const db: D1Database = platform.env.DB;
  const now = Date.now();
  const row = await db
    .prepare(
      `SELECT t.id AS token_id, u.id AS user_id, u.name AS name
         FROM device_token t JOIN user u ON u.id = t.user_id
        WHERE t.token_hash = ? AND (u.expires_at IS NULL OR u.expires_at >= ?)`,
    )
    .bind(await hashApiKey(token), now)
    .first<{ token_id: string; user_id: string; name: string | null }>();
  if (!row) return null;
  platform.context.waitUntil(
    db
      .prepare(`UPDATE device_token SET last_used_at = ? WHERE id = ?`)
      .bind(now, row.token_id)
      .run()
      .catch(() => {}),
  );
  return { id: row.user_id, name: row.name, tokenId: row.token_id };
}

/** An account's device tokens, and approvals their device hasn't collected yet (`pending`), newest first. */
export async function listDeviceTokens(db: D1Database, userId: string, now = new Date()): Promise<DeviceToken[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, token_prefix, created_at, last_used_at, 0 AS pending FROM device_token WHERE user_id = ?
       UNION ALL
       SELECT device_code_hash, client_name, '${DEVICE_TOKEN_PREFIX}…', created_at, NULL, 1 FROM device_code
        WHERE user_id = ? AND status = 'approved' AND expires_at > ?
       ORDER BY created_at DESC, id`,
    )
    .bind(userId, userId, now.getTime())
    .all<{ pending: number; id: string; name: string; token_prefix: string; created_at: number; last_used_at: number | null }>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    tokenPrefix: r.token_prefix,
    createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at === null ? null : new Date(r.last_used_at).toISOString(),
    pending: r.pending === 1,
  }));
}

/**
 * Revoke one of the account's device tokens at once, or an approval its device
 * hasn't collected (the device is then told it was denied). One transaction
 * covers both, so a device collecting its token meanwhile is caught either way.
 * False when it isn't theirs or is already gone.
 */
export async function revokeDeviceToken(db: D1Database, userId: string, tokenId: string): Promise<boolean> {
  const results = await db.batch([
    db.prepare(`DELETE FROM device_token WHERE id = ? AND user_id = ? RETURNING 1 AS ok`).bind(tokenId, userId),
    db
      .prepare(
        `UPDATE device_code SET status = 'denied'
          WHERE device_code_hash = ? AND user_id = ? AND status = 'approved' RETURNING 1 AS ok`,
      )
      .bind(tokenId, userId),
  ]);
  return results.some((r) => r.results.length > 0);
}
