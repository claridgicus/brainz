/**
 * The client view-preferences store (SPEC-CLOUD.md "View preferences").
 *
 * Signed in, the account's prefs (D1 `user_prefs`, loaded by the (app) layout)
 * are the truth: reads are synchronous from memory, writes apply at once
 * (optimistic) and reach `/api/prefs/:key` debounced. Unsent writes are kept in
 * localStorage and retried, so an offline change survives a reload. Signed out
 * (the public viewer), the store is local only.
 *
 * localStorage layout:
 * - `brainz:prefs`               key → value mirror (what a signed-out page reads)
 * - `brainz:prefs:owner`         the account the mirror was last written for (absent:
 *                                 a signed-out page wrote it); a signed-in load whose
 *                                 server prefs failed only trusts a mirror it owns
 * - `brainz:prefs:refused:<uid>`  values the server refused for good (the key cap):
 *                                 kept in this browser, re-applied on each load
 * - `brainz:prefs:pending:<uid>` unsent writes of that account, key → {v} | {del}
 * - `brainz:prefs:migrated`      set once the old per-browser keys were moved
 * - `brainz-theme`               the theme, mirrored for app.html's pre-paint script
 *
 * On the first signed-in load in a browser, the old per-browser keys (theme,
 * graph filters, filter mode, expand policy, anchors, collapsed epic lanes) seed
 * any account pref that isn't set yet, and are then removed.
 */
import { getContext, setContext } from "svelte";
import { parsePrefKey, prefKey, validatePref, type PrefName, type PrefValue } from "@brainz/contracts";

export const MIRROR_KEY = "brainz:prefs";
export const MIRROR_OWNER_KEY = "brainz:prefs:owner";
export const MIGRATED_KEY = "brainz:prefs:migrated";
export const THEME_KEY = "brainz-theme";
/** The radial lane's old per-browser Radial/Force key (seeds `graph.layoutKind` once). */
export const LEGACY_LAYOUT_KIND_KEY = "brainz:graph-layout-kind";
export const pendingKey = (userId: string): string => `brainz:prefs:pending:${userId}`;
export const refusedKey = (userId: string): string => `brainz:prefs:refused:${userId}`;

/** How long writes are batched before they go to the server. */
export const PREFS_DEBOUNCE_MS = 400;
/** Retry delays after a failed (network / 429 / 5xx) write. */
export const PREFS_RETRY_MS = [2_000, 10_000, 30_000, 60_000] as const;

/** Where writes go. Errors with a 4xx `status` (other than 429) are permanent. */
export interface PrefsTransport {
  put(key: string, value: unknown): Promise<unknown>;
  remove(key: string): Promise<unknown>;
}

export type KeyValueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export interface PrefsOptions {
  /** Signed in: the account. Absent / null = signed out (local only). */
  account?: {
    userId: string;
    /** The account's prefs from the server; null when they couldn't be loaded. */
    prefs: Record<string, unknown> | null;
    transport: PrefsTransport;
  } | null;
  /** localStorage (null where there is none, e.g. SSR). */
  storage?: KeyValueStorage | null;
  debounceMs?: number;
  /** Timer seam for tests. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

type Pending = { v: unknown } | { del: true };

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

function readJson(storage: KeyValueStorage | null, key: string): unknown {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStorage(storage: KeyValueStorage | null, key: string, value: string | null): void {
  if (!storage) return;
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    /* storage full / blocked: memory stays authoritative */
  }
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Keep only entries whose key and value validate against the registry. */
function validEntries(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const r = validatePref(k, v);
    if (r.ok) out[k] = r.value;
  }
  return out;
}

/** A key for a view that isn't a vault (the public viewer's `public:<token>`): kept per browser. */
export function isBrowserOnlyKey(key: string): boolean {
  return parsePrefKey(key)?.vaultId?.includes(":") ?? false;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ------------------------------------------------------ legacy migration

/** The old per-browser localStorage keys, each mapped to its pref name. */
const LEGACY: { prefix: string; name: PrefName; raw?: boolean }[] = [
  { prefix: "brainz:graph-types:", name: "graph.typeFilters" },
  { prefix: "brainz:graph:filter-mode:", name: "graph.filterMode", raw: true },
  { prefix: "brainz:graph-expand:", name: "graph.expandPolicy", raw: true },
  { prefix: "brainz:graph:anchors:", name: "graph.anchors" },
  { prefix: "brainz:board:epic-collapsed:", name: "board.epicCollapsed" },
];

/** Old anchors were stored unrounded; round them as Graph.svelte now saves them. */
function roundLegacyAnchors(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [id, a] of Object.entries(value as Record<string, unknown>)) {
    const { x, y } = (a ?? {}) as { x?: unknown; y?: unknown };
    out[id] = typeof x === "number" && typeof y === "number" ? { x: Math.round(x), y: Math.round(y) } : a;
  }
  return out;
}

/**
 * Read the old per-browser prefs: `{ prefs, sources }` — the valid values by
 * pref key, and for each the localStorage key it came from (to remove once the
 * account holds that pref). A value that doesn't validate (malformed, or an
 * anchor map over the size cap) is not listed, so it stays in this browser,
 * where Graph.svelte's fallback still reads anchors. The public viewer's
 * `public:<token>` ids are not vaults: they are neither read nor listed.
 */
export function readLegacyPrefs(storage: KeyValueStorage): {
  prefs: Record<string, unknown>;
  sources: Record<string, string>;
} {
  const prefs: Record<string, unknown> = {};
  const sources: Record<string, string> = {};
  const theme = storage.getItem(THEME_KEY);
  if (theme === "light" || theme === "dark") prefs["theme"] = theme;
  // Radial is the default (stored as no row): only a saved Force choice seeds the account.
  if (storage.getItem(LEGACY_LAYOUT_KIND_KEY) === "force") {
    prefs["graph.layoutKind"] = "force";
    sources["graph.layoutKind"] = LEGACY_LAYOUT_KIND_KEY;
  }
  const all: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k) all.push(k);
  }
  for (const k of all) {
    const legacy = LEGACY.find((l) => k.startsWith(l.prefix));
    if (!legacy) continue;
    const vaultId = k.slice(legacy.prefix.length);
    if (vaultId.includes(":")) continue;
    const raw = storage.getItem(k);
    let value: unknown = raw;
    if (!legacy.raw) {
      try {
        value = JSON.parse(raw ?? "null");
      } catch {
        continue;
      }
    }
    if (legacy.name === "graph.anchors") value = roundLegacyAnchors(value);
    const key = prefKey(legacy.name, vaultId);
    const r = validatePref(key, value);
    if (r.ok) {
      prefs[key] = r.value;
      sources[key] = k;
    }
  }
  return { prefs, sources };
}

// ------------------------------------------------------------- the store

export class PrefsStore {
  private values: Record<string, unknown>;
  private readonly pending = new Map<string, Pending>();
  /** Values the server refused for good (key cap): local to this browser and account. */
  private refused: Record<string, unknown> = {};
  private readonly subs = new Set<(s: PrefsStore) => void>();
  private readonly storage: KeyValueStorage | null;
  private readonly account: NonNullable<PrefsOptions["account"]> | null;
  private readonly debounceMs: number;
  private readonly schedule: NonNullable<PrefsOptions["schedule"]>;
  private cancelTimer: (() => void) | null = null;
  private flushing: Promise<void> | null = null;
  private failures = 0;

  constructor(opts: PrefsOptions = {}) {
    this.storage = opts.storage ?? null;
    this.account = opts.account ?? null;
    this.debounceMs = opts.debounceMs ?? PREFS_DEBOUNCE_MS;
    this.schedule = opts.schedule ?? defaultSchedule;
    const mirror = validEntries(asRecord(readJson(this.storage, MIRROR_KEY)));

    if (!this.account) {
      // Signed out: the mirror, with any not-yet-migrated per-browser values under it.
      this.values = this.storage ? { ...readLegacyPrefs(this.storage).prefs, ...mirror } : mirror;
      return;
    }

    const { userId, prefs } = this.account;
    // The mirror isn't per account: with the server's prefs unknown, only a copy
    // this account wrote may stand in. Another account's (a shared browser) or a
    // signed-out page's would leak into this one and be uploaded on its next write.
    const ownMirror = this.storage?.getItem(MIRROR_OWNER_KEY) === userId;
    this.values = prefs
      ? validEntries(prefs)
      : ownMirror
        ? Object.fromEntries(Object.entries(mirror).filter(([k]) => !isBrowserOnlyKey(k)))
        : {};
    // Values the server refused at the key cap still apply here, unless the
    // account has since stored that key (then the server's value wins).
    for (const [k, v] of Object.entries(validEntries(asRecord(readJson(this.storage, refusedKey(userId)))))) {
      if (prefs && k in prefs) continue;
      this.refused[k] = v;
      this.values = { ...this.values, [k]: v };
    }
    this.persistRefused();
    // Unsent writes from an earlier page (offline, closed mid-debounce) go first.
    for (const [k, p] of Object.entries(asRecord(readJson(this.storage, pendingKey(userId))))) {
      if (!parsePrefKey(k) || !p || typeof p !== "object") continue;
      if ("del" in p) this.stage(k, { del: true });
      else if ("v" in p && validatePref(k, (p as { v: unknown }).v).ok) this.stage(k, { v: (p as { v: unknown }).v });
    }
    // Seed the account from the old per-browser keys, once per browser — only
    // when the server's prefs are known, so nothing set elsewhere is overwritten.
    if (prefs && this.storage && this.storage.getItem(MIGRATED_KEY) !== "1") {
      const legacy = readLegacyPrefs(this.storage);
      for (const [k, v] of Object.entries(legacy.prefs)) {
        if (!(k in this.values)) this.stage(k, { v });
      }
      this.persistPending();
      writeStorage(this.storage, MIGRATED_KEY, "1");
      // Each old key is now staged or already set on the account: drop it.
      // Values that didn't validate were never listed and stay put.
      for (const source of Object.values(legacy.sources)) writeStorage(this.storage, source, null);
    }
    this.persistPending();
    // Refresh this browser's copy, unless the server's prefs are unknown and the
    // copy is this account's own (then it, theme included, is still the best guess
    // and stays as it is). Someone else's copy is replaced, so its theme stops painting.
    if (prefs || !ownMirror || this.pending.size > 0) this.persistMirror();
    if (this.pending.size > 0) this.scheduleFlush(this.debounceMs);
  }

  /** Svelte store contract: `$prefs` re-reads on every change. */
  subscribe(run: (s: PrefsStore) => void): () => void {
    this.subs.add(run);
    run(this);
    return () => this.subs.delete(run);
  }

  get signedIn(): boolean {
    return this.account !== null;
  }

  /** A pref's value, or undefined when unset (use the default). */
  get<N extends PrefName>(name: N, vaultId?: string | null): PrefValue<N> | undefined {
    return this.values[prefKey(name, vaultId)] as PrefValue<N> | undefined;
  }

  /**
   * Set a pref. Invalid values (wrong shape, over the size cap) are refused and
   * return false; the caller keeps its in-memory state.
   */
  set<N extends PrefName>(name: N, value: PrefValue<N>, vaultId?: string | null): boolean {
    const key = prefKey(name, vaultId);
    const r = validatePref(key, value);
    if (!r.ok) return false;
    if (key in this.values && sameJson(this.values[key], r.value)) return true;
    this.values = { ...this.values, [key]: r.value };
    this.changed(key, { v: r.value });
    return true;
  }

  /** Clear a pref (back to its default). */
  remove(name: PrefName, vaultId?: string | null): void {
    const key = prefKey(name, vaultId);
    if (!(key in this.values)) return;
    const next = { ...this.values };
    delete next[key];
    this.values = next;
    this.changed(key, { del: true });
  }

  /** Every pref, key → value (a copy). */
  snapshot(): Record<string, unknown> {
    return { ...this.values };
  }

  /** Writes not yet accepted by the server. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Send every unsent write now (a no-op signed out). */
  flush(): Promise<void> {
    if (!this.account || this.pending.size === 0) return this.flushing ?? Promise.resolve();
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.flushing ??= this.send().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async send(): Promise<void> {
    const transport = this.account!.transport;
    let retry = false;
    for (const [key, p] of [...this.pending]) {
      try {
        if ("del" in p) await transport.remove(key);
        else await transport.put(key, p.v);
        if (this.settle(key, p)) delete this.refused[key];
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        // 401 (session expired) and 429 are retried; any other 4xx is final.
        if (typeof status === "number" && status >= 400 && status < 500 && status !== 401 && status !== 429) {
          // Refused for good (key cap): keep it in this browser, across reloads too.
          if (this.settle(key, p) && "v" in p) this.refused[key] = p.v;
        } else {
          retry = true;
        }
      }
    }
    this.persistPending();
    this.persistRefused();
    if (retry) {
      const delay = PREFS_RETRY_MS[Math.min(this.failures, PREFS_RETRY_MS.length - 1)]!;
      this.failures++;
      this.scheduleFlush(delay);
    } else {
      this.failures = 0;
      if (this.pending.size > 0) this.scheduleFlush(this.debounceMs);
    }
  }

  /** Drop `key` from pending unless it was written again while in flight; true if dropped. */
  private settle(key: string, sent: Pending): boolean {
    if (this.pending.get(key) !== sent) return false;
    this.pending.delete(key);
    return true;
  }

  private stage(key: string, p: Pending): void {
    if ("del" in p) {
      const next = { ...this.values };
      delete next[key];
      this.values = next;
    } else {
      this.values = { ...this.values, [key]: p.v };
    }
    this.pending.set(key, p);
  }

  private changed(key: string, p: Pending): void {
    this.persistMirror();
    if (this.account) {
      this.pending.set(key, p);
      this.persistPending();
      if (!this.flushing) this.scheduleFlush(this.debounceMs);
    }
    for (const run of this.subs) run(this);
  }

  private scheduleFlush(ms: number): void {
    this.cancelTimer?.();
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = null;
      void this.flush();
    }, ms);
  }

  private persistMirror(): void {
    // Signed in, the copy holds the account's prefs plus the public viewer's
    // local ones (`vault:public:…`), which belong to this browser, not the account.
    const local = this.account
      ? Object.fromEntries(
          Object.entries(asRecord(readJson(this.storage, MIRROR_KEY))).filter(([k]) => isBrowserOnlyKey(k)),
        )
      : {};
    writeStorage(this.storage, MIRROR_KEY, JSON.stringify({ ...local, ...this.values }));
    writeStorage(this.storage, MIRROR_OWNER_KEY, this.account ? this.account.userId : null);
    const theme = this.values["theme"];
    writeStorage(this.storage, THEME_KEY, theme === "light" || theme === "dark" ? theme : null);
  }

  private persistPending(): void {
    if (!this.account) return;
    const out: Record<string, Pending> = {};
    for (const [k, p] of this.pending) out[k] = p;
    writeStorage(this.storage, pendingKey(this.account.userId), this.pending.size ? JSON.stringify(out) : null);
  }

  private persistRefused(): void {
    if (!this.account) return;
    const has = Object.keys(this.refused).length > 0;
    writeStorage(this.storage, refusedKey(this.account.userId), has ? JSON.stringify(this.refused) : null);
  }
}

// ---------------------------------------------------------------- context

const CONTEXT = Symbol("brainz-prefs");
let localFallback: PrefsStore | null = null;

/** Make `store` the prefs of this component subtree (the (app) layout does this). */
export function setPrefsContext(store: PrefsStore): PrefsStore {
  setContext(CONTEXT, store);
  return store;
}

/**
 * The prefs in scope: the account's under the (app) layout, else a local-only
 * store over localStorage (one per page in the browser; a throwaway on the server).
 * Call during component init.
 */
export function usePrefs(): PrefsStore {
  const store = getContext<PrefsStore | undefined>(CONTEXT);
  if (store) return store;
  if (typeof window === "undefined") return new PrefsStore();
  localFallback ??= new PrefsStore({ storage: safeLocalStorage() });
  return localFallback;
}

/** window.localStorage, or null where reading it throws (blocked storage). */
export function safeLocalStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
