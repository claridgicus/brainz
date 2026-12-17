/**
 * Last accessed (SPEC.md "Last accessed"): `lastAccessedAt` / `lastAccessedBy`
 * on every concept. Side metadata, NOT content — it never touches a note's
 * body or frontmatter (decision-git-native-datamodel: a read must not become
 * a commit). Hosts keep it in their own `concept_access` table (local index,
 * VaultDO) and use the helpers here, so the rules are single-sourced:
 *
 * - what counts as an access is decided by the callers (get_concept, the ids a
 *   get_context / take_task briefing returns, take_task's task, the UI panel);
 * - writes are throttled twice: an in-memory {@link AccessThrottle} per host
 *   process, then {@link ACCESS_UPSERT_SQL}'s conditional update, so one
 *   concept bumps at most once per {@link ACCESS_THROTTLE_MS} while the same
 *   accessor keeps reading it (another accessor's read always records);
 * - `notAccessedSince` filters parse with {@link parseNotAccessedSince} and
 *   match with {@link isNotAccessedSince} (never accessed counts as stale).
 *
 * Pure and Workers-compatible: no fs, no sqlite, only SQL strings.
 */

/** One concept bumps at most once per this window per accessor (10 minutes). */
export const ACCESS_THROTTLE_MS = 10 * 60 * 1000;

/** Accessor labels are free-form; longer ones are cut to this many characters. */
export const ACCESSOR_MAX_LENGTH = 120;

/** The label recorded when a caller gives none (matches take_task's default). */
export const DEFAULT_ACCESSOR = "an agent";

/** The UI's "not accessed in N days" choices (board + graph filters). */
export const NOT_ACCESSED_DAY_OPTIONS = [7, 30, 90] as const;

/** A concept's last access, as a host stores it. */
export interface ConceptAccess {
  lastAccessedAt: string;
  lastAccessedBy: string;
}

/**
 * The side table both hosts create (SQLite; the same DDL locally and in the
 * VaultDO). Keyed by concept id: it holds the LATEST access only.
 */
export const ACCESS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS concept_access (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  by TEXT NOT NULL
)`;

/**
 * Record one access, conditionally. Parameters, in order: id, at (ISO), by,
 * cutoff (ISO, `at - ACCESS_THROTTLE_MS`). An existing row is replaced only
 * when the accessor differs or its last bump is at or before the cutoff, so a
 * second host process (or a lost in-memory throttle) still can't storm writes.
 */
export const ACCESS_UPSERT_SQL = `INSERT INTO concept_access (id, at, by) VALUES (?, ?, ?)
ON CONFLICT(id) DO UPDATE SET at = excluded.at, by = excluded.by
WHERE concept_access.by <> excluded.by OR concept_access.at <= ?`;

/** The parameters for {@link ACCESS_UPSERT_SQL}. */
export function accessUpsertParams(id: string, at: Date, by: string): [string, string, string, string] {
  return [id, at.toISOString(), by, new Date(at.getTime() - ACCESS_THROTTLE_MS).toISOString()];
}

/** Trim and cap an accessor label; blank falls back to `fallback`. */
export function normalizeAccessor(label: string | null | undefined, fallback = DEFAULT_ACCESSOR): string {
  const trimmed = (label ?? "").trim().replace(/\s+/g, " ");
  const value = trimmed || fallback;
  return value.length > ACCESSOR_MAX_LENGTH ? value.slice(0, ACCESSOR_MAX_LENGTH) : value;
}

/** Distinct, non-empty ids in first-seen order (a briefing may repeat one). */
export function accessIds(ids: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const id of ids) if (id) seen.add(id);
  return [...seen];
}

/**
 * The in-memory half of the throttle, mirroring {@link ACCESS_UPSERT_SQL}:
 * remembers each concept's last recorded bump (when, and by whom) in this
 * process. A read is skipped only when the same accessor bumped it within the
 * window; a different accessor always writes, so the stored "last reader"
 * (the table keeps only the latest one) is never left on someone else.
 * Bounded — the oldest entries are dropped past `maxEntries`, which only
 * costs a (still conditional) SQL write.
 */
export class AccessThrottle {
  readonly #windowMs: number;
  readonly #maxEntries: number;
  readonly #last = new Map<string, { at: number; by: string }>();

  constructor(windowMs = ACCESS_THROTTLE_MS, maxEntries = 10_000) {
    this.#windowMs = windowMs;
    this.#maxEntries = maxEntries;
  }

  /** The ids that should be written now; marks them as bumped by `by` at `nowMs`. */
  take(ids: readonly string[], by: string, nowMs: number): string[] {
    const due: string[] = [];
    for (const id of ids) {
      const last = this.#last.get(id);
      if (last !== undefined && last.by === by && nowMs - last.at < this.#windowMs) continue;
      this.#last.delete(id); // re-insert so Map order tracks recency
      this.#last.set(id, { at: nowMs, by });
      due.push(id);
    }
    while (this.#last.size > this.#maxEntries) {
      const oldest = this.#last.keys().next().value;
      if (oldest === undefined) break;
      this.#last.delete(oldest);
    }
    return due;
  }

  /** Forget a concept (deleted), so a re-created one bumps at once. */
  forget(id: string): void {
    this.#last.delete(id);
  }
}

/** A `notAccessedSince` value that couldn't be parsed. */
export class NotAccessedSinceError extends Error {}

const RELATIVE_DAYS = /^(\d{1,5})d$/i;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** ISO 8601 date-time: date, `T`, hh:mm[:ss[.fff]], optional Z or ±hh:mm offset. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/i;

/**
 * Parse a `notAccessedSince` filter into an ISO cutoff instant. Accepts an ISO
 * day (`2026-11-01`, UTC midnight), an ISO date-time, or a relative `<n>d`
 * ("30d" = 30 days before `now`). Throws {@link NotAccessedSinceError}.
 */
export function parseNotAccessedSince(value: string, now: Date = new Date()): string {
  const raw = value.trim();
  const rel = RELATIVE_DAYS.exec(raw);
  if (rel) return new Date(now.getTime() - Number(rel[1]) * 86_400_000).toISOString();
  if (ISO_DAY.test(raw) || ISO_DATE_TIME.test(raw)) {
    const ms = Date.parse(ISO_DAY.test(raw) ? `${raw}T00:00:00Z` : raw);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  throw new NotAccessedSinceError(
    `notAccessedSince must be an ISO date (2026-11-01), an ISO date-time, or a day count like "30d"; got "${value}"`,
  );
}

/**
 * True when a concept has not been accessed since `cutoffIso`: its last access
 * is before the cutoff, or it was never accessed.
 */
export function isNotAccessedSince(meta: { lastAccessedAt?: string }, cutoffIso: string): boolean {
  if (!meta.lastAccessedAt) return true;
  const at = Date.parse(meta.lastAccessedAt);
  if (Number.isNaN(at)) return true;
  return at < Date.parse(cutoffIso);
}

/** The cutoff ISO for "not accessed in `days` days" from `nowMs`. */
export function notAccessedCutoff(days: number, nowMs: number): string {
  return new Date(nowMs - days * 86_400_000).toISOString();
}
