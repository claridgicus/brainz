/**
 * Git objects (blob, tree, commit), encoded and decoded byte-identically to
 * git. An object's id is the SHA-1 of `<type> <size>\0<data>`.
 */

import { concatBytes, fromHex, fromUtf8, isSha, toHex, utf8 } from "./bytes.js";
import { sha1Hex } from "./sha1.js";

export type ObjectType = "blob" | "tree" | "commit" | "tag";

/** An object's type and its raw (uncompressed, unframed) content. */
export interface RawObject {
  type: ObjectType;
  data: Uint8Array;
}

const OBJECT_TYPES: readonly ObjectType[] = ["blob", "tree", "commit", "tag"];

/** `<type> <size>\0<data>`: the bytes git hashes (and zlib-compresses for loose objects). */
export function frameObject(obj: RawObject): Uint8Array {
  return concatBytes([utf8(`${obj.type} ${obj.data.length}\0`), obj.data]);
}

/** Split framed bytes (`<type> <size>\0<data>`) back into type and data. */
export function unframeObject(framed: Uint8Array): RawObject {
  const nul = framed.indexOf(0);
  if (nul < 0) throw new Error("git object: missing header terminator");
  const header = fromUtf8(framed.subarray(0, nul));
  const m = /^(blob|tree|commit|tag) (\d+)$/.exec(header);
  if (!m) throw new Error(`git object: bad header ${JSON.stringify(header)}`);
  const data = framed.slice(nul + 1);
  if (data.length !== Number(m[2])) {
    throw new Error(`git object: size ${m[2]} in header, ${data.length} bytes of data`);
  }
  return { type: m[1] as ObjectType, data };
}

/** The object id: SHA-1 (hex) of the framed object, as `git hash-object` prints it. */
export function hashObject(obj: RawObject): string {
  return sha1Hex(frameObject(obj));
}

export function isObjectType(value: string): value is ObjectType {
  return (OBJECT_TYPES as readonly string[]).includes(value);
}

// ------------------------------------------------------------------- blobs

/** A blob holding UTF-8 text. */
export function textBlob(text: string): RawObject {
  return { type: "blob", data: utf8(text) };
}

// ------------------------------------------------------------------- trees

/** Tree entry modes as git writes them (a directory is `40000`, no leading zero). */
export const MODE = {
  file: "100644",
  executable: "100755",
  symlink: "120000",
  tree: "40000",
  gitlink: "160000",
} as const;

export interface TreeEntry {
  /** Octal mode string as stored (`100644`, `100755`, `120000`, `40000`, `160000`). */
  mode: string;
  /** One path segment: no `/`, no NUL, not empty. */
  name: string;
  sha: string;
}

/** True for a subtree entry. */
export function isTreeMode(mode: string): boolean {
  return mode === MODE.tree || mode === "040000";
}

/**
 * Git's tree order: byte-wise by name, where a subtree's name compares as if
 * it ended in `/` (so `a.md` sorts before directory `a`, which sorts before `a0`).
 */
export function compareTreeEntries(a: TreeEntry, b: TreeEntry): number {
  const ka = utf8(isTreeMode(a.mode) ? `${a.name}/` : a.name);
  const kb = utf8(isTreeMode(b.mode) ? `${b.name}/` : b.name);
  const n = Math.min(ka.length, kb.length);
  for (let i = 0; i < n; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  return ka.length - kb.length;
}

function checkEntry(e: TreeEntry): void {
  if (!e.name || e.name.includes("/") || e.name.includes("\0") || e.name === "." || e.name === "..") {
    throw new Error(`tree entry: invalid name ${JSON.stringify(e.name)}`);
  }
  if (!/^[0-7]{5,6}$/.test(e.mode)) throw new Error(`tree entry: invalid mode ${JSON.stringify(e.mode)}`);
  if (!isSha(e.sha)) throw new Error(`tree entry: invalid sha ${JSON.stringify(e.sha)}`);
}

/** Encode a tree. Entries are sorted into git's order; duplicate names throw. */
export function encodeTree(entries: readonly TreeEntry[]): RawObject {
  const sorted = [...entries].sort(compareTreeEntries);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    checkEntry(e);
    if (i > 0 && sorted[i - 1].name === e.name) {
      throw new Error(`tree entry: duplicate name ${JSON.stringify(e.name)}`);
    }
    parts.push(utf8(`${e.mode} ${e.name}\0`), fromHex(e.sha));
  }
  return { type: "tree", data: concatBytes(parts) };
}

/** Decode a tree's data into its entries (in stored order). */
export function decodeTree(data: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    const nul = data.indexOf(0, i);
    if (space < 0 || nul < 0 || space > nul || nul + 21 > data.length) {
      throw new Error("tree: truncated entry");
    }
    const mode = fromUtf8(data.subarray(i, space));
    const name = fromUtf8(data.subarray(space + 1, nul));
    const sha = toHex(data.subarray(nul + 1, nul + 21));
    entries.push({ mode, name, sha });
    i = nul + 21;
  }
  return entries;
}

// ----------------------------------------------------------------- commits

/** An author or committer line: `Name <email> <unix seconds> <+hhmm>`. */
export interface Signature {
  name: string;
  email: string;
  /** Seconds since the epoch. */
  timestamp: number;
  /** Offset as git writes it, e.g. `+0000`, `-0730`. */
  timezone: string;
}

export interface Commit {
  tree: string;
  parents: string[];
  author: Signature;
  committer: Signature;
  /**
   * Any other headers in stored order (`encoding`, `gpgsig`, `mergetag`, …),
   * kept so a decoded commit re-encodes to the same bytes. Multi-line values
   * are stored without the continuation-line leading space.
   */
  extraHeaders?: [string, string][];
  /** The message, usually ending in a newline. */
  message: string;
}

/** Format a signature line value. */
export function formatSignature(s: Signature): string {
  if (/[<>\n]/.test(s.name) || /[<>\n]/.test(s.email)) {
    throw new Error("signature: name and email must not contain <, > or newlines");
  }
  if (!/^[+-]\d{4}$/.test(s.timezone)) throw new Error(`signature: bad timezone ${s.timezone}`);
  return `${s.name} <${s.email}> ${Math.floor(s.timestamp)} ${s.timezone}`;
}

/** Parse a signature line value (`Name <email> 1700000000 +0000`). */
export function parseSignature(value: string): Signature {
  const m = /^(.*?) ?<([^<>]*)> (-?\d+) ([+-]\d{4})$/.exec(value);
  if (!m) throw new Error(`signature: cannot parse ${JSON.stringify(value)}`);
  return { name: m[1], email: m[2], timestamp: Number(m[3]), timezone: m[4] };
}

/** A signature for a Date, in UTC. */
export function signatureAt(name: string, email: string, at: Date): Signature {
  return { name, email, timestamp: Math.floor(at.getTime() / 1000), timezone: "+0000" };
}

/** Encode a commit object. */
export function encodeCommit(c: Commit): RawObject {
  if (!isSha(c.tree)) throw new Error(`commit: invalid tree ${c.tree}`);
  let text = `tree ${c.tree}\n`;
  for (const p of c.parents) {
    if (!isSha(p)) throw new Error(`commit: invalid parent ${p}`);
    text += `parent ${p}\n`;
  }
  text += `author ${formatSignature(c.author)}\n`;
  text += `committer ${formatSignature(c.committer)}\n`;
  for (const [key, value] of c.extraHeaders ?? []) {
    text += `${key} ${value.split("\n").join("\n ")}\n`;
  }
  text += `\n${c.message}`;
  return { type: "commit", data: utf8(text) };
}

/** Decode a commit object's data. */
export function decodeCommit(data: Uint8Array): Commit {
  const text = fromUtf8(data);
  const split = text.indexOf("\n\n");
  const head = split < 0 ? text : text.slice(0, split);
  const message = split < 0 ? "" : text.slice(split + 2);
  const headers: [string, string][] = [];
  for (const line of head.split("\n")) {
    if (line.startsWith(" ") && headers.length > 0) {
      headers[headers.length - 1][1] += `\n${line.slice(1)}`;
      continue;
    }
    const sp = line.indexOf(" ");
    if (sp < 0) throw new Error(`commit: bad header line ${JSON.stringify(line)}`);
    headers.push([line.slice(0, sp), line.slice(sp + 1)]);
  }
  let tree: string | undefined;
  const parents: string[] = [];
  let author: Signature | undefined;
  let committer: Signature | undefined;
  const extraHeaders: [string, string][] = [];
  for (const [key, value] of headers) {
    if (key === "tree" && tree === undefined) tree = value;
    else if (key === "parent") parents.push(value);
    else if (key === "author" && !author) author = parseSignature(value);
    else if (key === "committer" && !committer) committer = parseSignature(value);
    else extraHeaders.push([key, value]);
  }
  if (!tree || !author || !committer) throw new Error("commit: missing tree, author or committer");
  return {
    tree,
    parents,
    author,
    committer,
    ...(extraHeaders.length > 0 ? { extraHeaders } : {}),
    message,
  };
}
