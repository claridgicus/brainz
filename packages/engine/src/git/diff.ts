/**
 * Tree diff: the files that differ between two trees. Subtrees with the
 * same sha on both sides are skipped without being read, so the cost is
 * proportional to what changed, not to the size of the vault.
 */

import { isTreeMode, type TreeEntry } from "./objects.js";
import type { ObjectStore } from "./store.js";
import { listFiles, readTree } from "./tree.js";

export type TreeChangeStatus = "added" | "deleted" | "modified";

/** One changed file. A path that turned from a file into a directory (or back) is a delete plus adds. */
export interface TreeChange {
  path: string;
  status: TreeChangeStatus;
  oldSha: string | null;
  newSha: string | null;
  oldMode: string | null;
  newMode: string | null;
}

function join(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name;
}

async function sideFiles(
  store: ObjectStore,
  entry: TreeEntry,
  path: string,
  status: "added" | "deleted",
  out: TreeChange[],
): Promise<void> {
  const files = isTreeMode(entry.mode)
    ? await listFiles(store, entry.sha, path)
    : [{ path, mode: entry.mode, sha: entry.sha }];
  for (const f of files) {
    out.push(
      status === "added"
        ? { path: f.path, status, oldSha: null, newSha: f.sha, oldMode: null, newMode: f.mode }
        : { path: f.path, status, oldSha: f.sha, newSha: null, oldMode: f.mode, newMode: null },
    );
  }
}

async function diffInto(
  store: ObjectStore,
  a: string | null,
  b: string | null,
  prefix: string,
  out: TreeChange[],
): Promise<void> {
  if (a === b) return;
  const left = new Map((await readTree(store, a)).map((e) => [e.name, e]));
  const right = new Map((await readTree(store, b)).map((e) => [e.name, e]));
  const names = new Set([...left.keys(), ...right.keys()]);
  for (const name of names) {
    const path = join(prefix, name);
    const l = left.get(name);
    const r = right.get(name);
    if (!r) {
      await sideFiles(store, l!, path, "deleted", out);
      continue;
    }
    if (!l) {
      await sideFiles(store, r, path, "added", out);
      continue;
    }
    if (l.sha === r.sha && l.mode === r.mode) continue;
    const lt = isTreeMode(l.mode);
    const rt = isTreeMode(r.mode);
    if (lt && rt) {
      await diffInto(store, l.sha, r.sha, path, out);
    } else if (!lt && !rt) {
      out.push({ path, status: "modified", oldSha: l.sha, newSha: r.sha, oldMode: l.mode, newMode: r.mode });
    } else {
      await sideFiles(store, l, path, "deleted", out);
      await sideFiles(store, r, path, "added", out);
    }
  }
}

function byPath(x: TreeChange, y: TreeChange): number {
  if (x.path !== y.path) return x.path < y.path ? -1 : 1;
  // A deletion sorts before an addition at the same path (file <-> directory swaps).
  return x.status === y.status ? 0 : x.status === "deleted" ? -1 : 1;
}

/** Files changed from tree `a` to tree `b` (null: the empty tree), sorted by path. */
export async function diffTrees(store: ObjectStore, a: string | null, b: string | null): Promise<TreeChange[]> {
  const out: TreeChange[] = [];
  await diffInto(store, a, b, "", out);
  return out.sort(byPath);
}
