/**
 * take_task's `requestId` records on a local vault (SPEC.md "take_task
 * retries"), in the side store. A claim is reserved here before it is
 * written, so a call that dies in between, or two calls with one id at once,
 * all end up on the same task. Every change is a compare-and-swap on the
 * record as read, so processes sharing the store never overwrite each other.
 */
import type Database from "better-sqlite3";
import { addClaim, claimRequestCutoff, claimTime, type ClaimRequestRecord, type RequestClaim } from "@brainz/engine";

/** What `requestId` claimed, or undefined when it is new or forgotten. */
export function readClaimRequest(db: Database.Database, requestId: string, now: number): ClaimRequestRecord | undefined {
  db.prepare("DELETE FROM task_claim_request WHERE taken_at < ?").run(claimRequestCutoff(now));
  return db
    .prepare("SELECT task, taken_at, claims, prior_mark, landed FROM task_claim_request WHERE caller = '' AND request_id = ?")
    .get(requestId) as ClaimRequestRecord | undefined;
}

/**
 * After `brainz migrate`: the claims that stand are in the import commit, so
 * they are judged by what follows it (Vault's claim history).
 */
export function claimsImported(db: Database.Database, commit: string): void {
  const rows = db.prepare("SELECT caller, request_id, claims FROM task_claim_request WHERE landed = 1").all() as {
    caller: string;
    request_id: string;
    claims: string;
  }[];
  const save = db.prepare("UPDATE task_claim_request SET claims = ? WHERE caller = ? AND request_id = ?");
  for (const r of rows) {
    const claims = (JSON.parse(r.claims) as RequestClaim[]).map((c) => ({ commit, ...c }));
    save.run(JSON.stringify(claims), r.caller, r.request_id);
  }
}

/** The time a claim on `task` made at `now` records (engine claimTime). */
export function nextClaimTime(db: Database.Database, task: string, now: number): string {
  const row = db.prepare("SELECT max(taken_at) AS last FROM task_claim_request WHERE task = ?").get(task) as { last: string | null };
  return claimTime(now, row.last);
}

/** The request's claim is stored. */
export function markClaimLanded(db: Database.Database, requestId: string): void {
  db.prepare("UPDATE task_claim_request SET landed = 1 WHERE caller = '' AND request_id = ?").run(requestId);
}

/**
 * Record a claim about to be written, over the record as read (`seen`).
 * Returns how to take it back when that claim turns out not to be stored, or
 * null when another call changed the record meanwhile: read it again.
 */
export function reserveClaim(
  db: Database.Database,
  requestId: string,
  seen: ClaimRequestRecord | undefined,
  task: string,
  claim: RequestClaim,
  priorMark: string | undefined,
): (() => void) | null {
  const claims = addClaim(seen, claim);
  const swap = db.prepare(
    "UPDATE task_claim_request SET claims = ?, taken_at = ? WHERE caller = '' AND request_id = ? AND claims = ? AND landed = ?",
  );
  if (seen) {
    if (swap.run(claims, claim.at, requestId, seen.claims, seen.landed).changes === 0) return null;
    return () => void swap.run(seen.claims, seen.taken_at, requestId, claims, seen.landed);
  }
  const made = db
    .prepare(
      `INSERT OR IGNORE INTO task_claim_request (caller, request_id, task, taken_at, claims, prior_mark, landed)
       VALUES ('', ?, ?, ?, ?, ?, 0)`,
    )
    .run(requestId, task, claim.at, claims, priorMark ?? null);
  if (made.changes === 0) return null;
  return () =>
    void db
      .prepare("DELETE FROM task_claim_request WHERE caller = '' AND request_id = ? AND claims = ? AND landed = 0")
      .run(requestId, claims);
}
