/** Walking commit history. */

import { decodeCommit, type Commit } from "./objects.js";
import { readObject, type ObjectStore } from "./store.js";

/** Read and decode a commit. */
export async function readCommit(store: ObjectStore, sha: string): Promise<Commit> {
  return decodeCommit((await readObject(store, sha, "commit")).data);
}

export interface WalkOptions {
  /** Stop before this commit (exclusive), e.g. the last indexed commit. */
  until?: string | null;
  /** Yield at most this many commits. */
  limit?: number;
}

/**
 * Walk first parents from `start` (newest first), like `git log --first-parent`:
 * on a branch that merges lanes in, this is the branch's own sequence of writes.
 */
export async function* walkFirstParent(
  store: ObjectStore,
  start: string | null,
  opts: WalkOptions = {},
): AsyncGenerator<{ sha: string; commit: Commit }> {
  let sha = start;
  let count = 0;
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  while (sha !== null && sha !== opts.until && count < limit) {
    const commit = await readCommit(store, sha);
    yield { sha, commit };
    count++;
    sha = commit.parents[0] ?? null;
  }
}
