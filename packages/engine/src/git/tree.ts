/**
 * Building and reading trees by path. Writes rewrite only the directories on
 * the changed paths; every other subtree keeps its sha, which is what makes
 * a one-node commit cheap and a tree diff able to skip whole directories.
 */

import { decodeTree, encodeTree, isTreeMode, MODE, type TreeEntry } from "./objects.js";
import { readObject, writeObject, type ObjectStore } from "./store.js";

/** The sha of the empty tree (the same in every git repository). */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Set (`sha`) or remove (`sha: null`) the file at `path`. */
export interface PathChange {
  /** Slash-separated path, e.g. `task/2026-12/my-task.md`. */
  path: string;
  /** Blob sha, or null to delete the path (and any directory it leaves empty). */
  sha: string | null;
  /** File mode, default `100644`. */
  mode?: string;
}

/** A file in a tree, by full path. */
export interface TreeFile {
  path: string;
  mode: string;
  sha: string;
}

/** Split a path into segments, refusing empty, `.` and `..` segments. */
export function splitPath(path: string): string[] {
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.includes("\0"))) {
    throw new Error(`git: invalid path ${JSON.stringify(path)}`);
  }
  return parts;
}

/** The entries of a tree (none for a null root). */
export async function readTree(store: ObjectStore, sha: string | null): Promise<TreeEntry[]> {
  if (sha === null) return [];
  return decodeTree((await readObject(store, sha, "tree")).data);
}

interface Pending {
  parts: string[];
  sha: string | null;
  mode: string;
}

async function applyChanges(store: ObjectStore, entries: TreeEntry[], changes: Pending[]): Promise<TreeEntry[]> {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const nested = new Map<string, Pending[]>();
  const direct = new Set<string>();
  for (const c of changes) {
    const [head, ...rest] = c.parts;
    if (rest.length === 0) {
      direct.add(head);
      if (c.sha === null) byName.delete(head);
      else byName.set(head, { mode: c.mode, name: head, sha: c.sha });
    } else {
      const group = nested.get(head) ?? [];
      group.push({ ...c, parts: rest });
      nested.set(head, group);
    }
  }
  for (const [name, group] of nested) {
    if (direct.has(name)) throw new Error(`git: conflicting changes to ${JSON.stringify(name)} and paths under it`);
    const existing = byName.get(name);
    const sub = existing && isTreeMode(existing.mode) ? await readTree(store, existing.sha) : [];
    const next = await applyChanges(store, sub, group);
    if (next.length === 0) {
      // Deleting the last file drops the directory; deleting under a file that
      // is not a directory leaves that file alone.
      if (existing && isTreeMode(existing.mode)) byName.delete(name);
      continue;
    }
    byName.set(name, { mode: MODE.tree, name, sha: await writeObject(store, encodeTree(next)) });
  }
  return [...byName.values()];
}

/**
 * Apply path changes to the tree `root` (null: start empty), writing the new
 * trees to `store`, and return the new root sha. Unchanged subtrees are
 * reused as-is. When the same path appears twice, the last change wins.
 */
export async function updateTree(
  store: ObjectStore,
  root: string | null,
  changes: readonly PathChange[],
): Promise<string> {
  const latest = new Map<string, Pending>();
  for (const c of changes) {
    latest.delete(c.path);
    latest.set(c.path, { parts: splitPath(c.path), sha: c.sha, mode: c.mode ?? MODE.file });
  }
  const entries = await applyChanges(store, await readTree(store, root), [...latest.values()]);
  return writeObject(store, encodeTree(entries));
}

/** Build a tree from scratch out of `path -> blob sha` pairs; returns the root sha. */
export function buildTree(store: ObjectStore, files: Iterable<readonly [string, string]>): Promise<string> {
  return updateTree(
    store,
    null,
    [...files].map(([path, sha]) => ({ path, sha })),
  );
}

/** The entry at `path` under `root` (a file or a subtree), or undefined. */
export async function readPath(store: ObjectStore, root: string, path: string): Promise<TreeEntry | undefined> {
  let entries = await readTree(store, root);
  const parts = splitPath(path);
  for (let i = 0; i < parts.length; i++) {
    const entry = entries.find((e) => e.name === parts[i]);
    if (!entry) return undefined;
    if (i === parts.length - 1) return entry;
    if (!isTreeMode(entry.mode)) return undefined;
    entries = await readTree(store, entry.sha);
  }
  return undefined;
}

/** Every file (non-tree entry) under `root`, depth-first in tree order. */
export async function listFiles(store: ObjectStore, root: string | null, prefix = ""): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  for (const e of await readTree(store, root)) {
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    if (isTreeMode(e.mode)) out.push(...(await listFiles(store, e.sha, path)));
    else out.push({ path, mode: e.mode, sha: e.sha });
  }
  return out;
}

/**
 * Find a node's file by id wherever it lives (`<type>/<id>.md`,
 * `task/<YYYY-MM>/<id>.md`, a legacy `concepts/**` path, …): the first file
 * named `<id>.md`, breadth-first in tree order. Identity is the frontmatter
 * `id`; this lookup relies on the convention that the file is named after
 * it, and a store with an index should look the path up there instead.
 */
export async function findNodePath(store: ObjectStore, root: string, id: string): Promise<TreeFile | undefined> {
  const name = `${id}.md`;
  let level: { prefix: string; sha: string }[] = [{ prefix: "", sha: root }];
  while (level.length > 0) {
    const next: { prefix: string; sha: string }[] = [];
    for (const dir of level) {
      for (const e of await readTree(store, dir.sha)) {
        const path = dir.prefix ? `${dir.prefix}/${e.name}` : e.name;
        if (isTreeMode(e.mode)) next.push({ prefix: path, sha: e.sha });
        else if (e.name === name) return { path, mode: e.mode, sha: e.sha };
      }
    }
    level = next;
  }
  return undefined;
}
