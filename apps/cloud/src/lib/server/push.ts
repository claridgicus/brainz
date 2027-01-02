/**
 * Web Push for new decision requests (SPEC-CLOUD.md "Decision inbox"): the
 * devices each user turned on (D1 `push_subscription`), and sending to the
 * owners and editors of a vault. The VaultDO sends, so an ask over MCP and one
 * over REST notify alike. Without VAPID keys push is off and nothing is sent.
 */
import type { DecisionRequestView } from "@brainz/engine";
import type { PushDevice, PushSubscribeRequest } from "@brainz/contracts";
import { HttpError } from "./api-util";
import { encryptPush, fromBase64Url, vapidAuthorization } from "./push-crypto";

interface Bound {
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}
/** The D1 surface the inbox and push helpers use (real D1 or the test fake). */
export interface InboxDb {
  prepare(query: string): { bind(...values: unknown[]): Bound };
  batch(statements: readonly Bound[]): Promise<unknown>;
}

export interface PushEnv {
  /** VAPID key pair, base64url (65-byte point / 32-byte scalar). Both unset = push off. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** Contact push services may use: a mailto: or https: URL. */
  VAPID_SUBJECT?: string;
  /** Local tests only: one more origin a push endpoint may have. */
  PUSH_TEST_ORIGIN?: string;
}

const DEFAULT_SUBJECT = "mailto:support@brownmatter.ai";
/** Devices one account keeps; the oldest makes room for a new one. */
export const MAX_PUSH_DEVICES = 10;
const SEND_TIMEOUT_MS = 10_000;
/** More new requests than this at once become one notification. */
const MAX_SEPARATE = 3;

/** The push services browsers use. The Worker POSTs to these URLs, so nothing else is accepted. */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export function isPushEndpoint(endpoint: string, env: PushEnv): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (env.PUSH_TEST_ORIGIN && url.origin === env.PUSH_TEST_ORIGIN) return true;
  return url.protocol === "https:" && url.port === "" && url.username === "" && PUSH_HOSTS.some((h) => h.test(url.hostname));
}

function vapidKeys(env: PushEnv): { publicKey: string; privateKey: string } | null {
  return env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
    ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY }
    : null;
}

/** The key browsers subscribe with; null when push is off. */
export function pushPublicKey(env: PushEnv): string | null {
  return vapidKeys(env)?.publicKey ?? null;
}

async function deviceId(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function listPushDevices(db: InboxDb, userId: string): Promise<PushDevice[]> {
  const { results } = await db
    .prepare(`SELECT id, label, created_at FROM push_subscription WHERE user_id = ? ORDER BY created_at DESC, id`)
    .bind(userId)
    .all<{ id: string; label: string; created_at: number }>();
  return results.map((r) => ({ id: r.id, label: r.label, createdAt: new Date(r.created_at).toISOString() }));
}

/**
 * Turn a device on. The same browser again updates its row, and moves it to
 * this account. A renewal (`replaces`) only carries on a device that is still
 * on: one turned off from elsewhere must not come back by itself.
 */
export async function savePushDevice(
  db: InboxDb,
  env: PushEnv,
  userId: string,
  sub: PushSubscribeRequest,
  now: Date,
): Promise<void> {
  if (!vapidKeys(env)) throw new HttpError(503, "notifications are not set up on this server");
  if (!isPushEndpoint(sub.endpoint, env)) throw new HttpError(400, "not a known push service");
  let sizes: number[];
  try {
    sizes = [fromBase64Url(sub.keys.p256dh).length, fromBase64Url(sub.keys.auth).length];
  } catch {
    sizes = [];
  }
  if (sizes[0] !== 65 || sizes[1] !== 16) throw new HttpError(400, "bad push subscription keys");
  if (sub.replaces !== undefined) {
    const renewed = await db
      .prepare(`UPDATE OR REPLACE push_subscription SET id = ?, endpoint = ?, p256dh = ?, auth = ? WHERE id = ? AND user_id = ? RETURNING id`)
      .bind(await deviceId(sub.endpoint), sub.endpoint, sub.keys.p256dh, sub.keys.auth, await deviceId(sub.replaces), userId)
      .first();
    if (!renewed) throw new HttpError(404, "notifications were turned off for this device");
    return;
  }
  await db.batch([
    db
      .prepare(
        `INSERT INTO push_subscription (id, user_id, endpoint, p256dh, auth, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           created_at = CASE WHEN user_id = excluded.user_id THEN created_at ELSE excluded.created_at END,
           user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label`,
      )
      .bind(await deviceId(sub.endpoint), userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, sub.label, now.getTime()),
    db
      .prepare(
        `DELETE FROM push_subscription WHERE user_id = ? AND id NOT IN
           (SELECT id FROM push_subscription WHERE user_id = ? ORDER BY created_at DESC, id LIMIT ?)`,
      )
      .bind(userId, userId, MAX_PUSH_DEVICES),
  ]);
}

/** Turn a device off; another account's device is left alone. */
export async function deletePushDevice(db: InboxDb, userId: string, id: string): Promise<void> {
  await db.prepare(`DELETE FROM push_subscription WHERE id = ? AND user_id = ?`).bind(id, userId).run();
}

/** What the service worker (static/sw.js) shows. */
export interface PushMessage {
  title: string;
  body: string;
  /** Path the notification opens. */
  url: string;
  /** Notifications with one tag replace each other. */
  tag: string;
}

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The notifications for a vault's new requests: one each, or one for a burst. */
export function pushMessages(vault: { id: string; name: string }, asked: readonly DecisionRequestView[]): PushMessage[] {
  const title = `Decision needed: ${clip(vault.name, 60)}`;
  if (asked.length > MAX_SEPARATE) {
    return [{ title, body: `${asked.length} new requests are waiting for an answer.`, url: "/decisions", tag: `vault:${vault.id}` }];
  }
  return asked.map((d) => ({
    title,
    body: `${clip(d.question, 240)}\n${clip(d.lane ?? d.askedBy, 80)}`,
    url: `/decisions?d=${encodeURIComponent(`${vault.id}:${d.id}`)}`,
    tag: `${vault.id}:${d.id}`,
  }));
}

interface SubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Notify the vault's owners and editors. Best effort: a failed device is logged, a gone one (404/410) deleted. */
export async function sendDecisionPush(
  db: InboxDb,
  env: PushEnv,
  vaultId: string,
  asked: readonly DecisionRequestView[],
  opts: { fetch?: typeof fetch; now?: Date } = {},
): Promise<void> {
  const keys = vapidKeys(env);
  if (!keys || asked.length === 0) return;
  const send = opts.fetch ?? ((input, init) => fetch(input, init));
  const vault = await db
    .prepare(`SELECT id, name FROM vault WHERE id = ? AND archived_at IS NULL`)
    .bind(vaultId)
    .first<{ id: string; name: string }>();
  if (!vault) return;
  const { results: devices } = await db
    .prepare(
      `SELECT s.id, s.endpoint, s.p256dh, s.auth FROM push_subscription s
         JOIN vault_member m ON m.user_id = s.user_id
        WHERE m.vault_id = ? AND m.role IN ('owner', 'editor')`,
    )
    .bind(vaultId)
    .all<SubscriptionRow>();
  const urgency = asked.some((d) => d.urgency === "high") ? "high" : "normal";
  const messages = pushMessages(vault, asked).map((m) => new TextEncoder().encode(JSON.stringify(m)));
  await Promise.all(
    devices.map(async (device) => {
      try {
        for (const message of messages) {
          const res = await send(device.endpoint, {
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
            headers: {
              authorization: await vapidAuthorization(device.endpoint, keys, env.VAPID_SUBJECT || DEFAULT_SUBJECT, opts.now ?? new Date()),
              "content-encoding": "aes128gcm",
              "content-type": "application/octet-stream",
              ttl: "86400",
              urgency,
            },
            body: await encryptPush(message, device),
          });
          await res.body?.cancel();
          if (res.status === 404 || res.status === 410) {
            await db.prepare(`DELETE FROM push_subscription WHERE id = ?`).bind(device.id).run();
            return;
          }
          if (!res.ok) console.error(`[push] ${new URL(device.endpoint).hostname} answered ${res.status}`);
        }
      } catch (err) {
        console.error("[push] send failed:", err instanceof Error ? err.message : err);
      }
    }),
  );
}
