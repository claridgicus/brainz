/**
 * The cross-vault decision inbox (SPEC-CLOUD.md "Decision inbox"). D1
 * `pending_decision` says which vaults have pending requests (each VaultDO
 * keeps its own rows, see publishPending); the requests themselves are read
 * from those vaults, so only ids (which have words from the request's title)
 * and times are kept outside them.
 */
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import type { DecisionRequestView } from "@brainz/engine";
import { INBOX_LATER_MAX_DAYS, type InboxItem, type InboxLaterRequest, type InboxResponse } from "@brainz/contracts";
import { HttpError } from "./api-util";
import type { InboxDb } from "./push";
import { vaultClient, type VaultClient } from "./vault-client";

/** Vaults read at once. */
const CONCURRENCY = 6;

/** Memberships that may answer. Archived vaults are out, as they are for keys. */
const ANSWERABLE = `m.user_id = ? AND m.role IN ('owner', 'editor') AND v.archived_at IS NULL`;

/** Replace a vault's rows with its pending requests. Idempotent; writes nothing for a deleted vault. */
export async function publishPending(
  db: InboxDb,
  vaultId: string,
  pending: readonly Pick<DecisionRequestView, "id" | "askedAt">[],
): Promise<void> {
  const rows = JSON.stringify(pending.map((d) => ({ id: d.id, askedAt: d.askedAt })));
  const gone = `vault_id = ? AND decision_id NOT IN (SELECT value ->> 'id' FROM json_each(?))`;
  await db.batch([
    db.prepare(`DELETE FROM pending_decision WHERE ${gone}`).bind(vaultId, rows),
    db.prepare(`DELETE FROM decision_later WHERE ${gone}`).bind(vaultId, rows),
    db
      .prepare(
        `INSERT OR REPLACE INTO pending_decision (vault_id, decision_id, asked_at)
         SELECT v.id, j.value ->> 'id', j.value ->> 'askedAt' FROM json_each(?) j JOIN vault v ON v.id = ?`,
      )
      .bind(rows, vaultId),
    db.prepare(`INSERT OR IGNORE INTO inbox_indexed (vault_id) SELECT id FROM vault WHERE id = ?`).bind(vaultId),
  ]);
}

/** The badge: pending requests the user may answer, without those put off for later or held. */
export async function countInbox(db: InboxDb, userId: string, now: Date): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM pending_decision p
         JOIN vault v ON v.id = p.vault_id
         JOIN vault_member m ON m.vault_id = p.vault_id
        WHERE ${ANSWERABLE} AND NOT EXISTS (
          SELECT 1 FROM decision_later l
           WHERE l.user_id = m.user_id AND l.vault_id = p.vault_id AND l.decision_id = p.decision_id AND (l.until IS NULL OR l.until > ?))`,
    )
    .bind(userId, now.getTime())
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function loadInbox(
  db: InboxDb,
  vaults: DurableObjectNamespace | ((vaultId: string) => Pick<VaultClient, "inboxDecisions">),
  userId: string,
  now: Date,
  /** Vaults that said they changed: read them even when the index has nothing for them, since its update may have failed. */
  changed: readonly string[] = [],
): Promise<InboxResponse> {
  const clientOf = typeof vaults === "function" ? vaults : (id: string) => vaultClient(vaults, id);
  // Every membership: a slug shared with a vault the user only views is ambiguous too.
  const { results: members } = await db
    .prepare(
      `SELECT v.id, v.name, v.slug, m.role IN ('owner', 'editor') AND v.archived_at IS NULL AS answers,
              (SELECT COUNT(*) FROM pending_decision p WHERE p.vault_id = v.id) AS pending,
              EXISTS (SELECT 1 FROM inbox_indexed i WHERE i.vault_id = v.id) AS indexed
         FROM vault_member m JOIN vault v ON v.id = m.vault_id
        WHERE m.user_id = ? ORDER BY pending DESC, v.created_at DESC, v.id`,
    )
    .bind(userId)
    .all<{ id: string; name: string; slug: string; answers: number; pending: number; indexed: number }>();
  const { results: later } = await db
    .prepare(`SELECT vault_id, decision_id, until FROM decision_later WHERE user_id = ? AND (until IS NULL OR until > ?)`)
    .bind(userId, now.getTime())
    .all<{ vault_id: string; decision_id: string; until: number | null }>();
  const hidden = new Map(
    later.map((l) => [
      `${l.vault_id}:${l.decision_id}`,
      l.until === null ? { held: true as const } : { laterUntil: new Date(l.until).toISOString() },
    ]),
  );

  const mine = members.filter((v) => v.answers);
  // A vault the index doesn't know yet is asked too; that call makes it publish its rows.
  const queue = mine.filter((v) => v.pending > 0 || !v.indexed || changed.includes(v.id));
  const items: InboxItem[] = [];
  const unavailable: string[] = [];
  let more = 0;
  const work = async (): Promise<void> => {
    for (let v = queue.shift(); v; v = queue.shift()) {
      const vaultId = v.id;
      try {
        const putOff = later.filter((l) => l.vault_id === vaultId).map((l) => l.decision_id);
        const read = await clientOf(vaultId).inboxDecisions(putOff);
        more += read.total - read.waiting.length;
        for (const decision of [...read.waiting, ...read.hidden]) {
          items.push({ vaultId, decision, ...hidden.get(`${vaultId}:${decision.id}`) });
        }
      } catch (err) {
        console.error("[inbox] vault read failed:", err);
        unavailable.push(vaultId);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  items.sort(
    (a, b) =>
      Date.parse(a.decision.askedAt) - Date.parse(b.decision.askedAt) ||
      a.vaultId.localeCompare(b.vaultId) ||
      a.decision.id.localeCompare(b.decision.id),
  );
  const ambiguous = (slug: string, id: string): boolean => members.some((o) => o.id !== id && (o.slug === slug || o.id === slug));
  return {
    vaults: mine.map((v) => ({ id: v.id, name: v.name, ref: ambiguous(v.slug, v.id) ? v.id : v.slug })),
    items,
    unavailable,
    more,
  };
}

/** "Ask me later" and "Hold", for the caller only. The request itself, and what its asker sees, don't change. */
export async function setLater(db: InboxDb, userId: string, req: InboxLaterRequest, now: Date): Promise<void> {
  // Rows whose time has passed are dead; drop the caller's on the way.
  const forget = db
    .prepare(`DELETE FROM decision_later WHERE user_id = ? AND (until <= ? OR (vault_id = ? AND decision_id = ?))`)
    .bind(userId, now.getTime(), req.vaultId, req.decisionId);
  if (req.until === null) {
    await forget.run();
    return;
  }
  const until = req.until === "release" ? null : Date.parse(req.until);
  if (until !== null && until <= now.getTime()) throw new HttpError(400, "`until` must be in the future");
  if (until !== null && until > now.getTime() + INBOX_LATER_MAX_DAYS * 86_400_000) {
    throw new HttpError(400, `\`until\` can be at most ${INBOX_LATER_MAX_DAYS} days away`);
  }
  await db.batch([
    forget,
    db
      .prepare(
        `INSERT INTO decision_later (user_id, vault_id, decision_id, until)
         SELECT m.user_id, p.vault_id, p.decision_id, ? FROM pending_decision p
           JOIN vault v ON v.id = p.vault_id
           JOIN vault_member m ON m.vault_id = p.vault_id
          WHERE ${ANSWERABLE} AND p.vault_id = ? AND p.decision_id = ?`,
      )
      .bind(until, userId, req.vaultId, req.decisionId),
  ]);
  const saved = await db
    .prepare(`SELECT 1 AS ok FROM decision_later WHERE user_id = ? AND vault_id = ? AND decision_id = ?`)
    .bind(userId, req.vaultId, req.decisionId)
    .first();
  if (!saved) throw new HttpError(404, "no pending decision request with that id");
}
