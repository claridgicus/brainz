/**
 * take_task's `requestId` records on a local vault (SPEC.md "take_task
 * retries"), in the side store. A claim is reserved here before it is
 * written, so a call that dies in between, or two calls with one id at once,
 * all end up on the same task. Every change is a compare-and-swap on the
 * record as read, so processes sharing the store never overwrite each other.
 */
import type Database from "better-sqlite3";
import { addClaim, claimRequestCutoff, type ClaimRequestRecord } from "@brainz/engine";

/** What `requestId` claimed, or undefined when it is new or forgotten. */
export function readClaimRequest(db: Database.Database, requestId: string, now: number): ClaimRequestRecord | undefined {
  db.prepare("DELETE FROM task_claim_request WHERE taken_at < ?").run(claimRequestCutoff(now));
  return db
    .prepare("SELECT task, taken_at, claims, prior_mark, landed FROM task_claim_request WHERE caller = '' AND request_id = ?")
    .get(requestId) as ClaimRequestRecord | undefined;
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
  claim: { task: string; at: string; by: string; priorMark: string | undefined },
): (() => void) | null {
  const claims = addClaim(seen, claim.at, claim.by);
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
    .run(requestId, claim.task, claim.at, claims, claim.priorMark ?? null);
  if (made.changes === 0) return null;
  return () =>
    void db
      .prepare("DELETE FROM task_claim_request WHERE caller = '' AND request_id = ? AND claims = ? AND landed = 0")
      .run(requestId, claims);
}
