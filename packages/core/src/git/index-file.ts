/**
 * `.git/index` (the staging area), read and written so a vault that brainz
 * commits to stays clean in `git status`: after a commit lands, the files it
 * changed are written to the working tree and their index entries point at
 * the new blobs. Otherwise the index would still hold the old blobs, and a
 * human's `git commit -a` would quietly revert brainz's writes.
 *
 * Supports index versions 2 and 3 (what git writes by default). Optional
 * extensions (the tree cache, untracked cache, …) are dropped on write; git
 * rebuilds them. An index with a required extension (split index, sparse
 * directories) or version 4 is left alone.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";

export interface IndexEntry {
  path: string;
  /** Raw stat + mode fields: ctime s/ns, mtime s/ns, dev, ino, mode, uid, gid, size. */
  stat: number[];
  sha: string;
  /** Merge stage (0 = normal). */
  stage: number;
  /** v3 extended flags, when set. */
  extended?: number;
  assumeValid: boolean;
}

export interface GitIndex {
  version: number;
  entries: IndexEntry[];
}

/** Parse an index file; null when it is a shape this module does not rewrite. */
export function parseIndex(buf: Buffer): GitIndex | null {
  if (buf.length < 32 || buf.toString("latin1", 0, 4) !== "DIRC") return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = buf.readUInt32BE(8);
  const entries: IndexEntry[] = [];
  let p = 12;
  for (let i = 0; i < count; i++) {
    const start = p;
    const stat: number[] = [];
    for (let k = 0; k < 10; k++) stat.push(buf.readUInt32BE(p + k * 4));
    p += 40;
    const sha = buf.toString("hex", p, p + 20);
    p += 20;
    const flags = buf.readUInt16BE(p);
    p += 2;
    let extended: number | undefined;
    if (flags & 0x4000) {
      extended = buf.readUInt16BE(p);
      p += 2;
    }
    const nul = buf.indexOf(0, p);
    if (nul < 0) return null;
    const entryPath = buf.toString("utf8", p, nul);
    p = nul;
    // Padding: 1–8 NULs so the entry length is a multiple of 8.
    const len = p - start;
    p = start + Math.ceil((len + 1) / 8) * 8;
    entries.push({
      path: entryPath,
      stat,
      sha,
      stage: (flags >> 12) & 3,
      assumeValid: (flags & 0x8000) !== 0,
      ...(extended !== undefined ? { extended } : {}),
    });
  }
  // Extensions: refuse to rewrite an index carrying a required one (lowercase signature).
  const end = buf.length - 20;
  while (p + 8 <= end) {
    const sig = buf.toString("latin1", p, p + 4);
    const size = buf.readUInt32BE(p + 4);
    if (sig[0] >= "a" && sig[0] <= "z") return null;
    p += 8 + size;
  }
  return { version, entries };
}

function byPath(a: IndexEntry, b: IndexEntry): number {
  const c = Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
  return c !== 0 ? c : a.stage - b.stage;
}

/** Serialize an index (entries sorted by path then stage), checksum included. */
export function serializeIndex(index: GitIndex): Buffer {
  const entries = [...index.entries].sort(byPath);
  const version = entries.some((e) => e.extended !== undefined) ? 3 : 2;
  const parts: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "latin1");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(entries.length, 8);
  parts.push(header);
  for (const e of entries) {
    const name = Buffer.from(e.path, "utf8");
    const fixed = 62 + (e.extended !== undefined ? 2 : 0);
    const total = Math.ceil((fixed + name.length + 1) / 8) * 8;
    const b = Buffer.alloc(total);
    for (let k = 0; k < 10; k++) b.writeUInt32BE(e.stat[k] >>> 0, k * 4);
    b.write(e.sha, 40, "hex");
    let flags = Math.min(name.length, 0xfff) | ((e.stage & 3) << 12);
    if (e.assumeValid) flags |= 0x8000;
    if (e.extended !== undefined) flags |= 0x4000;
    b.writeUInt16BE(flags, 60);
    if (e.extended !== undefined) b.writeUInt16BE(e.extended, 62);
    name.copy(b, fixed);
    parts.push(b);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

/** Index stat fields for a file just written (truncated to 32 bits, as git does). */
export function statFields(file: string, mode = 0o100644): number[] {
  const st = fs.statSync(file, { bigint: true });
  const lo = (n: bigint) => Number(n & 0xffffffffn);
  const sec = (ns: bigint) => lo(ns / 1_000_000_000n);
  const nsec = (ns: bigint) => Number(ns % 1_000_000_000n);
  return [
    sec(st.ctimeNs),
    nsec(st.ctimeNs),
    sec(st.mtimeNs),
    nsec(st.mtimeNs),
    lo(st.dev),
    lo(st.ino),
    mode,
    lo(st.uid),
    lo(st.gid),
    lo(st.size),
  ];
}
