/**
 * The refused-merge wire shape (SPEC.md "Node merge"): a branch merge whose
 * node bodies overlap returns `{conflict: "merge", nodes: [{id, base, ours,
 * theirs}]}` instead of a merged tree. Each side is that node's markdown
 * body, or null when the node does not exist on that side. Mirrors engine's
 * `MergeConflict` (drift-guarded below).
 *
 * Public since contracts 40: `upsert_concept` with a stale `baseCommit` on a
 * git-backed local vault refuses with it (after the `Error:` line of its
 * isError text). The branch tools that also return it (`merge_branch`,
 * `resolve_merge`, `complete_task` with `merge`) arrive in phase 5.
 */
import { z } from "zod";
import type { MergeConflict, MergeConflictNode } from "@brainz/engine";

export const mergeConflictNodeSchema = z
  .object({
    id: z.string(),
    base: z.string().nullable(),
    ours: z.string().nullable(),
    theirs: z.string().nullable(),
  })
  .strict();

export const mergeConflictSchema = z
  .object({
    conflict: z.literal("merge"),
    nodes: z.array(mergeConflictNodeSchema).min(1),
  })
  .strict();

// Compile-time drift guards against the engine types.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type _ConflictNodeInSync = Expect<MutuallyAssignable<z.infer<typeof mergeConflictNodeSchema>, MergeConflictNode>>;
type _ConflictInSync = Expect<MutuallyAssignable<z.infer<typeof mergeConflictSchema>, MergeConflict>>;
