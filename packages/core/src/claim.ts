/** Claim fields of a task note's frontmatter, shared by upserts and dreams. */
import { TASK_BUCKETS, staleClaimFields } from "@brainz/engine";
import type { TaskStatus } from "@brainz/engine";

const KEYS = { takenBy: "taken_by", takenAt: "taken_at", doneAt: "done_at" } as const;

/**
 * Drop the claim fields a task's move out of `before`'s bucket made stale
 * (engine staleClaimFields). Only an existing task moves: a new one, or a
 * concept retyped to or from `task`, keeps what it was given.
 */
export function dropStaleClaim(data: Record<string, unknown>, before: Record<string, unknown>): void {
  if (before.type !== "task" || data.type !== "task") return;
  const bucket = (v: unknown) => (TASK_BUCKETS.includes(v as TaskStatus) ? (v as TaskStatus) : null);
  for (const field of staleClaimFields(bucket(before.task_status), bucket(data.task_status))) delete data[KEYS[field]];
}
