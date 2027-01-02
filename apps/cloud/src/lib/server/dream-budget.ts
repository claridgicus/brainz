/**
 * Dreaming spend controls (SPEC-CLOUD "Dreaming → Spend controls"): the
 * per-account daily cap on operator-paid Workers AI, the global kill switch,
 * and bring-your-own LLM keys. All state is in the D1 control plane — vault
 * DOs are per vault, the cap is per account (the vault's owner).
 *
 * Helpers here take a minimal D1 handle so both the VaultDO (its own `DB`
 * binding) and the REST routes share them, and tests can back them with
 * better-sqlite3.
 */
import type { DreamLlm, DreamLlmProvider, DreamLlmRequest } from "@brainz/engine";
import {
  anthropicDreamLlm,
  DREAM_LLM_PRICE_USD_PER_M,
  type AiRunner,
  CHAT_TEMPLATE_TOKENS,
  type DreamLlmUsage,
  failingDreamLlm,
  openAiCompatibleDreamLlm,
  tokenBound,
  workersAiDreamLlm,
} from "./dream-llm";

/** The subset of D1 this module uses (D1Database satisfies it). */
export interface D1Like {
  prepare(query: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}

/** Bindings/vars that steer dream spend. */
export interface DreamSpendEnv {
  /** USD per account per UTC day for operator-paid dreams (wrangler var, default 1). */
  DREAM_DAILY_USD_PER_ACCOUNT?: string;
  /** Kill-switch override: `1`/`true`/`workers-ai` or `all`. */
  DREAMING_AI_DISABLED?: string;
  /** Secret the BYOK AES-GCM key is derived from. */
  BYOK_ENCRYPTION_KEY?: string;
}

export const DEFAULT_DAILY_USD_PER_ACCOUNT = 1;

// ------------------------------------------------------------- kill switch

/** off: normal · workers-ai: no operator-paid calls (BYOK still runs) · all: no dream LLM calls. */
export type KillSwitch = "off" | "workers-ai" | "all";

/** D1 `control_flag` key of the kill switch. */
export const KILL_SWITCH_FLAG = "dreaming_kill_switch";

const KILL_RANK: Record<KillSwitch, number> = { off: 0, "workers-ai": 1, all: 2 };

export function parseKillSwitch(value: string | null | undefined): KillSwitch {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "all") return "all";
  if (["1", "true", "yes", "on", "workers-ai"].includes(v)) return "workers-ai";
  return "off";
}

/** The D1 flag and the wrangler var override: the stronger one wins. */
export function strongerKillSwitch(a: KillSwitch, b: KillSwitch): KillSwitch {
  return KILL_RANK[a] >= KILL_RANK[b] ? a : b;
}

export async function readKillSwitch(db: D1Like | undefined, env: DreamSpendEnv): Promise<KillSwitch> {
  const fromVar = parseKillSwitch(env.DREAMING_AI_DISABLED);
  if (!db || fromVar === "all") return fromVar;
  const row = await db
    .prepare(`SELECT value FROM control_flag WHERE key = ?`)
    .bind(KILL_SWITCH_FLAG)
    .first<{ value: string }>();
  return strongerKillSwitch(fromVar, parseKillSwitch(row?.value));
}

// ------------------------------------------------------------------- budget

export function dailyCapUsd(env: DreamSpendEnv): number {
  const raw = env.DREAM_DAILY_USD_PER_ACCOUNT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_DAILY_USD_PER_ACCOUNT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_USD_PER_ACCOUNT;
}

/** The ledger's day key: UTC `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** USD cost of one Workers AI call at the model's published per-M-token price. */
export function dreamCostUsd(
  usage: DreamLlmUsage,
  price: { input: number; output: number } = DREAM_LLM_PRICE_USD_PER_M,
): number {
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;
}

const toMicros = (usd: number) => Math.round(usd * 1_000_000);
const fromMicros = (micros: number) => micros / 1_000_000;

export async function spentUsd(db: D1Like, userId: string, day: string): Promise<number> {
  const row = await db
    .prepare(`SELECT usd_micros FROM dream_spend WHERE user_id = ? AND day = ?`)
    .bind(userId, day)
    .first<{ usd_micros: number }>();
  return fromMicros(Number(row?.usd_micros ?? 0));
}

/**
 * Most the given Workers AI requests can cost: every prompt byte counted as a
 * token, the chat template's few tokens, and
 * every answer at its full length.
 */
export function worstCaseCostUsd(requests: readonly DreamLlmRequest[]): number {
  return requests.reduce(
    (usd, r) =>
      usd +
      dreamCostUsd({
        inputTokens: tokenBound(r.system) + tokenBound(r.user) + CHAT_TEMPLATE_TOKENS,
        outputTokens: r.maxTokens,
      }),
    0,
  );
}

/**
 * Set `usd` aside on the (user, day) ledger row, only if it fits under the
 * cap. One conditional statement, so vaults of one owner stepping at the same
 * time can never both take the last of the budget. Returns whether it fitted.
 */
export async function reserveDreamSpend(
  db: D1Like,
  userId: string,
  day: string,
  usd: number,
  capUsd: number,
  now = new Date(),
): Promise<boolean> {
  const micros = toMicros(usd);
  const cap = toMicros(capUsd);
  const row = await db
    .prepare(
      `INSERT INTO dream_spend (user_id, day, usd_micros, calls, updated_at)
       SELECT ?, ?, ?, 0, ? WHERE ? <= ?
       ON CONFLICT(user_id, day) DO UPDATE SET
         usd_micros = usd_micros + excluded.usd_micros,
         updated_at = excluded.updated_at
       WHERE usd_micros + excluded.usd_micros <= ?
       RETURNING usd_micros`,
    )
    .bind(userId, day, micros, now.getTime(), micros, cap, cap)
    .first<{ usd_micros: number }>();
  return row !== null;
}

/** Add spend to the (user, day) ledger row (negative: give back what a reservation didn't use). */
export async function recordDreamSpend(
  db: D1Like,
  userId: string,
  day: string,
  usd: number,
  calls: number,
  now = new Date(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO dream_spend (user_id, day, usd_micros, calls, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET
         usd_micros = usd_micros + excluded.usd_micros,
         calls = calls + excluded.calls,
         updated_at = excluded.updated_at`,
    )
    .bind(userId, day, toMicros(usd), calls, now.getTime())
    .run();
}

export interface DreamSpendSummary {
  day: string;
  usd: number;
  capUsd: number;
  remainingUsd: number;
}

export function spendSummary(day: string, usd: number, capUsd: number): DreamSpendSummary {
  const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  return { day, usd: round(usd), capUsd, remainingUsd: round(Math.max(0, capUsd - usd)) };
}

/** The account a vault's dreams bill to, and whether its own LLM key may be used there. */
export interface DreamAccount {
  userId: string;
  /**
   * May REM run on this account's stored key? Only while the account is an
   * OWNER member of the vault: the key's endpoint receives vault content, so a
   * removed or demoted creator's must not.
   */
  mayUseKey: boolean;
  /** The vault dreaming, so `mayUseKey` is re-checked before each request; absent on the account page. */
  vaultId?: string;
}

/** The account of a vault (`vault.owner_id`), or null for an unknown vault. */
export async function dreamAccount(db: D1Like, vaultId: string): Promise<DreamAccount | null> {
  const row = await db
    .prepare(
      `SELECT v.owner_id, m.role FROM vault v
         LEFT JOIN vault_member m ON m.vault_id = v.id AND m.user_id = v.owner_id
        WHERE v.id = ?`,
    )
    .bind(vaultId)
    .first<{ owner_id: string; role: string | null }>();
  return row ? { userId: row.owner_id, mayUseKey: row.role === "owner", vaultId } : null;
}

// --------------------------------------------------------------------- BYOK

export type ByokProvider = "anthropic" | "openai";

export interface LlmKeyRow {
  user_id: string;
  provider: string;
  ciphertext: string;
  iv: string;
  key_hint: string;
  base_url: string | null;
  model: string | null;
  created_at: number;
  updated_at: number;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function aesKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("BYOK_ENCRYPTION_KEY is not configured");
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-GCM encrypt (random 12-byte IV; `aad` binds the ciphertext to its owner). */
export async function encryptSecret(
  secret: string,
  plaintext: string,
  aad: string,
): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
    await aesKey(secret),
    new TextEncoder().encode(plaintext),
  );
  return { ciphertext: toBase64(new Uint8Array(ct)), iv: toBase64(iv) };
}

/** Inverse of encryptSecret; throws on a wrong secret, wrong owner, or tampering. */
export async function decryptSecret(
  secret: string,
  sealed: { ciphertext: string; iv: string },
  aad: string,
): Promise<string> {
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: new TextEncoder().encode(aad) },
    await aesKey(secret),
    fromBase64(sealed.ciphertext),
  );
  return new TextDecoder().decode(pt);
}

/** What the UI shows instead of the key: a prefix and the last 4 characters. */
export function keyHint(apiKey: string): string {
  const k = apiKey.trim();
  if (k.length <= 12) return `…${k.slice(-4)}`;
  return `${k.slice(0, 7)}…${k.slice(-4)}`;
}

export async function loadLlmKey(db: D1Like, userId: string): Promise<LlmKeyRow | null> {
  return db.prepare(`SELECT * FROM llm_key WHERE user_id = ?`).bind(userId).first<LlmKeyRow>();
}

export async function saveLlmKey(
  db: D1Like,
  secret: string,
  userId: string,
  input: { provider: ByokProvider; apiKey: string; baseUrl?: string | null; model?: string | null },
  now = new Date(),
): Promise<void> {
  const apiKey = input.apiKey.trim();
  const sealed = await encryptSecret(secret, apiKey, userId);
  await db
    .prepare(
      `INSERT INTO llm_key (user_id, provider, ciphertext, iv, key_hint, base_url, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         provider = excluded.provider, ciphertext = excluded.ciphertext, iv = excluded.iv,
         key_hint = excluded.key_hint, base_url = excluded.base_url, model = excluded.model,
         updated_at = excluded.updated_at`,
    )
    .bind(
      userId,
      input.provider,
      sealed.ciphertext,
      sealed.iv,
      keyHint(apiKey),
      input.provider === "openai" ? (input.baseUrl ?? null) : null,
      input.model?.trim() || null,
      now.getTime(),
      now.getTime(),
    )
    .run();
}

export async function deleteLlmKey(db: D1Like, userId: string): Promise<void> {
  await db.prepare(`DELETE FROM llm_key WHERE user_id = ?`).bind(userId).run();
}

/**
 * The DreamLlm for a stored key. A key that can't be decrypted or is
 * misconfigured becomes a provider that always fails — REM records
 * `llm-error` and never falls back to Workers AI.
 */
export async function byokDreamLlm(
  row: LlmKeyRow,
  secret: string | undefined,
  fetchFn?: typeof fetch,
  /** A vault's model override (its dreaming `llm.model`); the key's own model otherwise. */
  modelOverride?: string | null,
): Promise<DreamLlm> {
  const name = `byok:${row.provider}`;
  let apiKey: string;
  try {
    apiKey = await decryptSecret(secret ?? "", row, row.user_id);
  } catch {
    return failingDreamLlm(name, "stored LLM key could not be decrypted — set it again in settings");
  }
  const model = modelOverride || row.model;
  if (row.provider === "anthropic") return anthropicDreamLlm(apiKey, model ?? undefined, fetchFn);
  if (row.provider === "openai" && row.base_url && model) {
    return openAiCompatibleDreamLlm({ apiKey, baseUrl: row.base_url, model }, fetchFn);
  }
  return failingDreamLlm(name, `stored LLM key has an unusable provider configuration (${row.provider})`);
}

/**
 * A fetch for `userId`'s key that refuses once they are not the account that
 * owns the vault (removed, demoted, or the vault was claimed by another). At the fetch
 * boundary, so it covers every request of a REM step and a client's own
 * retries: any of them would send vault content to an owner removed meanwhile.
 */
function fetchWhileOwner(db: D1Like, vaultId: string, userId: string, fetchFn: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const account = await dreamAccount(db, vaultId);
    if (account?.userId !== userId || !account.mayUseKey) {
      throw new Error("the LLM key's account is no longer an owner of this vault");
    }
    return fetchFn(input, init);
  };
}

// ---------------------------------------------------------------- selection

export interface DreamProviderChoice {
  /** The provider for this REM step, or null (REM is skipped with `skipReason`). */
  llm: DreamLlm | null;
  /** `workers-ai` | `byok:<provider>` | null — what status reports. */
  provider: string | null;
  skipReason?: string;
  killSwitch: KillSwitch;
  /** The owner's operator-paid spend today (absent when the owner is unknown). */
  spend?: DreamSpendSummary;
  /** Set when the step runs on Workers AI: `reserve()` before each call, `flush()` after it. */
  meter?: DreamMeter;
}

/** Bills a REM step's Workers AI calls to the owner's daily ledger. */
export interface DreamMeter {
  /** Usage of the calls answered since the last flush. */
  usd: number;
  calls: number;
  /**
   * Set the requests' worst-case cost aside on the ledger. Resolves to null,
   * or to the skip reason when it doesn't fit under the cap (don't call then).
   * Billed to the UTC day it is made on, which a long step may enter midway.
   */
  reserve(requests: readonly DreamLlmRequest[]): Promise<string | null>;
  /**
   * Replace the reservation by what the call really cost; one that failed
   * without reporting usage keeps it. A call that dies
   * before this leaves its reservation spent: the ledger only over-counts.
   */
  flush(): Promise<void>;
}

/** Why REM is skipped while the kill switch is set. */
const KILLED: Record<Exclude<KillSwitch, "off">, string> = {
  all: "disabled: dreaming LLM calls are switched off by the operator",
  "workers-ai": "disabled: operator-paid dreaming is switched off; only an owner-configured LLM key runs REM",
};

const fmtUsd = (n: number) => `$${n.toFixed(2)}`;

/**
 * Decide which provider (if any) the next REM step may use — SPEC order:
 * kill switch `all` → owner's BYOK key (while they still own the vault) → kill switch `workers-ai` → no AI
 * binding → daily cap spent → metered Workers AI. The vault's `preference`
 * narrows it: `workers-ai` skips the key, `byok` stops at the key (no key ⇒
 * no REM, never Workers AI); `model` overrides the key's model.
 */
export async function chooseDreamProvider(args: {
  db: D1Like | undefined;
  env: DreamSpendEnv;
  ai: AiRunner | undefined;
  account: DreamAccount | null;
  now?: Date;
  fetchFn?: typeof fetch;
  preference?: { provider: DreamLlmProvider; model: string | null };
}): Promise<DreamProviderChoice> {
  const preferred = args.preference?.provider ?? "auto";
  const now = args.now ?? new Date();
  const killSwitch = await readKillSwitch(args.db, args.env);
  if (killSwitch === "all") {
    return {
      llm: null,
      provider: null,
      killSwitch,
      skipReason: KILLED.all,
    };
  }
  if (!args.db || !args.account) {
    return {
      llm: null,
      provider: null,
      killSwitch,
      skipReason: args.ai
        ? "budget: no account to bill this vault's dreams to"
        : "no LLM provider available",
    };
  }
  const db = args.db;
  const { userId: ownerId, mayUseKey, vaultId } = args.account;
  const day = utcDay(now);
  const cap = dailyCapUsd(args.env);
  const spent = await spentUsd(db, ownerId, day);
  const spend = spendSummary(day, spent, cap);

  const key = preferred === "workers-ai" || !mayUseKey ? null : await loadLlmKey(db, ownerId);
  if (key) {
    const fetchFn = vaultId === undefined ? args.fetchFn : fetchWhileOwner(db, vaultId, ownerId, args.fetchFn);
    const llm = await byokDreamLlm(key, args.env.BYOK_ENCRYPTION_KEY, fetchFn, args.preference?.model);
    // Read last: the operator may have thrown the switch during the awaits above.
    const latest = await readKillSwitch(db, args.env);
    if (latest === "all") return { llm: null, provider: null, killSwitch: latest, spend, skipReason: KILLED.all };
    return {
      llm,
      provider: `byok:${key.provider}`,
      killSwitch,
      spend,
    };
  }
  if (preferred === "byok") {
    return {
      llm: null,
      provider: null,
      killSwitch,
      spend,
      skipReason: mayUseKey
        ? "no LLM provider available: this vault dreams only on the owner's own LLM key, and none is stored"
        : "no LLM provider available: this vault dreams only on its creator's own LLM key, and the creator is no longer an owner",
    };
  }
  if (killSwitch === "workers-ai") {
    return {
      llm: null,
      provider: null,
      killSwitch,
      spend,
      skipReason: KILLED["workers-ai"],
    };
  }
  if (!args.ai) return { llm: null, provider: null, killSwitch, spend, skipReason: "no LLM provider available" };
  if (spent >= cap) {
    return {
      llm: null,
      provider: "workers-ai",
      killSwitch,
      spend,
      skipReason:
        cap <= 0
          ? "budget: no daily dream budget is set"
          : `budget: today's dream budget is spent (${fmtUsd(spent)} of ${fmtUsd(cap)}); REM retries tomorrow`,
    };
  }
  let reserved = 0;
  let sent = 0;
  let billDay = day;
  const clock = () => args.now ?? new Date();
  const meter: DreamMeter = {
    usd: 0,
    calls: 0,
    async reserve(requests) {
      const usd = worstCaseCostUsd(requests);
      const at = clock();
      billDay = utcDay(at);
      if (toMicros(usd) > toMicros(cap)) {
        return `budget: one call can cost more than the whole daily dream budget (${fmtUsd(cap)})`;
      }
      if (!(await reserveDreamSpend(db, ownerId, billDay, usd, cap, at))) {
        return `budget: what is left of today's dream budget (${fmtUsd(cap)}) doesn't cover another call; REM retries tomorrow`;
      }
      reserved = usd;
      // The operator may have thrown the switch since the provider was picked.
      const kill = await readKillSwitch(db, args.env);
      if (kill !== "off") return KILLED[kill];
      if (utcDay(clock()) === billDay) return null;
      // Midnight passed while reserving: move the reservation to the new day.
      await meter.flush();
      return meter.reserve(requests);
    },
    async flush() {
      if (sent === 0 && reserved === 0) return;
      // A call that got no answer may still be billed: it keeps its reservation.
      const usd = sent > meter.calls ? Math.max(meter.usd, reserved) : meter.usd;
      // Rounded apart, as the reservation was, so settling is exact to the micro-dollar.
      const delta = fromMicros(toMicros(usd) - toMicros(reserved));
      const calls = sent;
      meter.usd = 0;
      meter.calls = 0;
      reserved = 0;
      sent = 0;
      await recordDreamSpend(db, ownerId, billDay, delta, calls, clock());
    },
  };
  const workersAi = workersAiDreamLlm(args.ai, undefined, (usage) => {
    meter.usd += dreamCostUsd(usage);
    meter.calls++;
  });
  const llm: DreamLlm = {
    name: workersAi.name,
    complete(request) {
      sent++;
      return workersAi.complete(request);
    },
  };
  return { llm, provider: "workers-ai", killSwitch, spend, meter };
}
