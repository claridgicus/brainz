/**
 * The storage seams. The git core reads and writes objects through an
 * `ObjectStore` and moves branches through a `RefStore`; the cloud backs
 * them with VaultDO SQLite tables and the local vault with a real `.git`.
 * The in-memory implementations here are for tests and scratch work.
 */

import { isSha } from "./bytes.js";
import { hashObject, type RawObject } from "./objects.js";

/** Content-addressed object storage. */
export interface ObjectStore {
  /** The object with this id, or undefined when absent. */
  get(sha: string): Promise<RawObject | undefined>;
  /** Store an object under its id (`hashObject(obj)`). Idempotent. */
  put(sha: string, obj: RawObject): Promise<void>;
  has(sha: string): Promise<boolean>;
}

/** The outcome of a ref compare-and-swap. */
export type CasResult = { ok: true } | { ok: false; current: string | null };

/** Named pointers to commits (`main`, `lane/<x>`, `dream/<id>`). */
export interface RefStore {
  /** The commit a ref points at, or null when the ref does not exist. */
  read(name: string): Promise<string | null>;
  /**
   * Move `name` to `next` only if it still points at `expectedOld` (null:
   * only if the ref does not exist yet). `next` null deletes the ref. A
   * stale `expectedOld` is refused with the ref's current value, never
   * applied: that single atomic step is what serializes writers.
   */
  cas(name: string, expectedOld: string | null, next: string | null): Promise<CasResult>;
  /** Every ref name, sorted. */
  list(): Promise<string[]>;
}

/** A ref name git would accept, kept to what Brainz writes: `main`, `lane/<slug>`, `dream/<id>`. */
export function isValidRefName(name: string): boolean {
  if (!name || name.length > 255) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".lock") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  return name.split("/").every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part));
}

/** Hash an object and store it; returns its id. */
export async function writeObject(store: ObjectStore, obj: RawObject): Promise<string> {
  const sha = hashObject(obj);
  if (!(await store.has(sha))) await store.put(sha, obj);
  return sha;
}

/** Read an object, throwing when it is missing or of another type. */
export async function readObject<T extends RawObject["type"]>(
  store: ObjectStore,
  sha: string,
  type: T,
): Promise<RawObject & { type: T }> {
  const obj = await store.get(sha);
  if (!obj) throw new Error(`git: object ${sha} not found`);
  if (obj.type !== type) throw new Error(`git: object ${sha} is a ${obj.type}, expected a ${type}`);
  return obj as RawObject & { type: T };
}

/** In-memory `ObjectStore`. `put` checks the id matches the content. */
export class MemoryObjectStore implements ObjectStore {
  readonly #objects = new Map<string, RawObject>();

  async get(sha: string): Promise<RawObject | undefined> {
    const obj = this.#objects.get(sha);
    return obj ? { type: obj.type, data: obj.data.slice() } : undefined;
  }

  async put(sha: string, obj: RawObject): Promise<void> {
    const actual = hashObject(obj);
    if (actual !== sha) throw new Error(`git: object id ${sha} does not match its content (${actual})`);
    if (!this.#objects.has(sha)) this.#objects.set(sha, { type: obj.type, data: obj.data.slice() });
  }

  async has(sha: string): Promise<boolean> {
    return this.#objects.has(sha);
  }

  /** Number of stored objects. */
  get size(): number {
    return this.#objects.size;
  }
}

/** In-memory `RefStore`. */
export class MemoryRefStore implements RefStore {
  readonly #refs = new Map<string, string>();

  async read(name: string): Promise<string | null> {
    return this.#refs.get(name) ?? null;
  }

  async cas(name: string, expectedOld: string | null, next: string | null): Promise<CasResult> {
    if (!isValidRefName(name)) throw new Error(`git: invalid ref name ${JSON.stringify(name)}`);
    if (next !== null && !isSha(next)) throw new Error(`git: invalid ref target ${JSON.stringify(next)}`);
    const current = this.#refs.get(name) ?? null;
    if (current !== expectedOld) return { ok: false, current };
    if (next === null) this.#refs.delete(name);
    else this.#refs.set(name, next);
    return { ok: true };
  }

  async list(): Promise<string[]> {
    return [...this.#refs.keys()].sort();
  }
}
