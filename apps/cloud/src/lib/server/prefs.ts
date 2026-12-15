/**
 * Per-account view preferences in D1 (SPEC-CLOUD.md "View preferences"):
 * `user_prefs` rows keyed (user_id, key), validated against PREF_REGISTRY in
 * @brainz/contracts. Data-in / data-out over a minimal D1 surface so the
 * routes and the (app) layout share it and tests run on better-sqlite3.
 */
import { PREF_MAX_KEYS, parsePrefKey, validatePref } from "@brainz/contracts";
import { HttpError } from "./api-util";

export interface PrefsDb {
  prepare(query: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<unknown>;
      all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    };
  };
}

/** Writes (PUT + DELETE) allowed per user per window. */
export const PREF_WRITE_LIMIT = 120;
/** The write-limit window, in ms. */
export const PREF_WRITE_WINDOW_MS = 60_000;

/**
 * Every stored preference of `userId`, key → value. A row that no longer
 * validates (a name since removed from the registry, a narrowed schema) is
 * left out rather than handed to the client.
 */
export async function loadPrefs(db: PrefsDb, userId: string): Promise<Record<string, unknown>> {
  const { results } = await db
    .prepare(`SELECT key, value_json FROM user_prefs WHERE user_id = ?`)
    .bind(userId)
    .all<{ key: string; value_json: string }>();
  const out: Record<string, unknown> = {};
  for (const row of results) {
    let value: unknown;
    try {
      value = JSON.parse(row.value_json);
    } catch {
      continue;
    }
    const checked = validatePref(row.key, value);
    if (checked.ok) out[row.key] = checked.value;
  }
  return out;
}

/**
 * Count one write against the user's fixed window; throws 429 once it is over
 * {@link PREF_WRITE_LIMIT}. One upsert, so concurrent writes can't both slip
 * under the limit.
 */
export async function countPrefWrite(db: PrefsDb, userId: string, now = new Date()): Promise<void> {
  const t = now.getTime();
  const cutoff = t - PREF_WRITE_WINDOW_MS;
  const row = await db
    .prepare(
      `INSERT INTO user_prefs_rate (user_id, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(user_id) DO UPDATE SET
         count = CASE WHEN window_start <= ? THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END
       RETURNING count`,
    )
    .bind(userId, t, cutoff, cutoff)
    .first<{ count: number }>();
  if (Number(row?.count ?? 0) > PREF_WRITE_LIMIT) {
    throw new HttpError(429, "too many preference writes; try again in a minute");
  }
}

/**
 * Validate and store one preference. 400 for an unknown key or a bad / oversized
 * value; 409 when the account already holds PREF_MAX_KEYS other preferences.
 */
export async function putPref(
  db: PrefsDb,
  userId: string,
  key: string,
  value: unknown,
  now = new Date(),
): Promise<{ key: string; value: unknown; updatedAt: string }> {
  const checked = validatePref(key, value);
  if (!checked.ok) throw new HttpError(400, checked.error);
  // One statement, so the cap holds under concurrent writes: a new key is only
  // inserted while the account is under the cap; an existing key always updates.
  const row = await db
    .prepare(
      `INSERT INTO user_prefs (user_id, key, value_json, updated_at)
       SELECT ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM user_prefs WHERE user_id = ? AND key = ?)
          OR (SELECT COUNT(*) FROM user_prefs WHERE user_id = ?) < ?
       ON CONFLICT(user_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
       RETURNING key`,
    )
    .bind(userId, key, JSON.stringify(checked.value), now.getTime(), userId, key, userId, PREF_MAX_KEYS)
    .first();
  if (!row) throw new HttpError(409, `an account holds at most ${PREF_MAX_KEYS} preferences`);
  return { key, value: checked.value, updatedAt: now.toISOString() };
}

/** Remove one preference (back to the default). Unknown keys are 400; a missing row is fine. */
export async function deletePref(db: PrefsDb, userId: string, key: string): Promise<void> {
  if (!parsePrefKey(key)) throw new HttpError(400, `unknown preference "${key}"`);
  await db.prepare(`DELETE FROM user_prefs WHERE user_id = ? AND key = ?`).bind(userId, key).run();
}

/** Drop one account's preferences for a vault it can no longer open (left or removed). */
export async function deleteUserVaultPrefs(db: PrefsDb, userId: string, vaultId: string): Promise<void> {
  const prefix = `vault:${vaultId}:`;
  await db
    .prepare(`DELETE FROM user_prefs WHERE user_id = ? AND substr(key, 1, ?) = ?`)
    .bind(userId, prefix.length, prefix)
    .run();
}

/** Drop every account's preferences for a deleted vault (`vault:<id>:*`). */
export async function deleteVaultPrefs(db: PrefsDb, vaultId: string): Promise<void> {
  const prefix = `vault:${vaultId}:`;
  await db.prepare(`DELETE FROM user_prefs WHERE substr(key, 1, ?) = ?`).bind(prefix.length, prefix).run();
}
