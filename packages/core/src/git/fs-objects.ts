/**
 * The local `ObjectStore`: git's own object database under `.git/objects`.
 * Writes are loose objects (zlib of the framed object, written to a temp
 * file and renamed into place, so a reader never sees half an object).
 * Reads also find packed objects (`objects/pack/*.idx` + `.pack`, deltas
 * included), so a vault keeps working after a human runs `git gc`.
 *
 * Every method has a synchronous twin: the commit pipeline and the index
 * sync read objects between a SQLite check and its write.
 */

import {
  frameObject,
  hashObject,
  isObjectType,
  unframeObject,
  type ObjectStore,
  type ObjectType,
  type RawObject,
} from "@brainz/engine";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

/** A pack index (`.idx` v2) and its pack, opened lazily. */
interface Pack {
  idxPath: string;
  packPath: string;
  /** Sorted 20-byte shas, concatenated. */
  shas: Buffer;
  offsets: number[];
  count: number;
  fanout: Uint32Array;
  fd: number | null;
}

const PACK_TYPES: Record<number, ObjectType | "ofs-delta" | "ref-delta"> = {
  1: "commit",
  2: "tree",
  3: "blob",
  4: "tag",
  6: "ofs-delta",
  7: "ref-delta",
};

function readIdx(idxPath: string): Pack {
  const buf = fs.readFileSync(idxPath);
  if (buf.readUInt32BE(0) !== 0xff744f63 || buf.readUInt32BE(4) !== 2) {
    throw new Error(`git: unsupported pack index ${idxPath} (only v2)`);
  }
  const fanout = new Uint32Array(256);
  for (let i = 0; i < 256; i++) fanout[i] = buf.readUInt32BE(8 + i * 4);
  const count = fanout[255];
  const shaStart = 8 + 256 * 4;
  const crcStart = shaStart + count * 20;
  const offStart = crcStart + count * 4;
  const largeStart = offStart + count * 4;
  const offsets: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const o = buf.readUInt32BE(offStart + i * 4);
    if (o & 0x80000000) {
      const j = o & 0x7fffffff;
      offsets[i] = Number(buf.readBigUInt64BE(largeStart + j * 8));
    } else {
      offsets[i] = o;
    }
  }
  return {
    idxPath,
    packPath: idxPath.replace(/\.idx$/, ".pack"),
    shas: buf.subarray(shaStart, crcStart),
    offsets,
    count,
    fanout,
    fd: null,
  };
}

function findInPack(pack: Pack, sha: Buffer): number | undefined {
  let lo = sha[0] === 0 ? 0 : pack.fanout[sha[0] - 1];
  let hi = pack.fanout[sha[0]];
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = pack.shas.compare(sha, 0, 20, mid * 20, mid * 20 + 20);
    if (cmp === 0) return pack.offsets[mid];
    if (cmp > 0) hi = mid;
    else lo = mid + 1;
  }
  return undefined;
}

/** Apply a git delta to `base`. */
function applyDelta(base: Buffer, delta: Buffer): Buffer {
  let p = 0;
  const varint = (): number => {
    let n = 0;
    let shift = 0;
    for (;;) {
      const c = delta[p++];
      n += (c & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(c & 0x80)) return n;
    }
  };
  const srcSize = varint();
  if (srcSize !== base.length) throw new Error("git: delta base size mismatch");
  const out = Buffer.alloc(varint());
  let o = 0;
  while (p < delta.length) {
    const cmd = delta[p++];
    if (cmd & 0x80) {
      let off = 0;
      let size = 0;
      for (let i = 0; i < 4; i++) if (cmd & (1 << i)) off |= delta[p++] << (8 * i);
      for (let i = 0; i < 3; i++) if (cmd & (0x10 << i)) size |= delta[p++] << (8 * i);
      if (size === 0) size = 0x10000;
      base.copy(out, o, off >>> 0, (off >>> 0) + size);
      o += size;
    } else if (cmd > 0) {
      delta.copy(out, o, p, p + cmd);
      o += cmd;
      p += cmd;
    } else {
      throw new Error("git: bad delta opcode 0");
    }
  }
  if (o !== out.length) throw new Error("git: delta result size mismatch");
  return out;
}

export class FsObjectStore implements ObjectStore {
  readonly objectsDir: string;
  #packs: Pack[] | null = null;
  #packsKey = "";

  constructor(objectsDir: string) {
    this.objectsDir = objectsDir;
  }

  #loosePath(sha: string): string {
    return path.join(this.objectsDir, sha.slice(0, 2), sha.slice(2));
  }

  /** The pack list, rescanned when the pack directory changed (a gc or a fetch). */
  #loadPacks(force: boolean): Pack[] {
    if (this.#packs && !force) return this.#packs;
    const dir = path.join(this.objectsDir, "pack");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".idx")).sort();
    } catch {
      names = [];
    }
    const key = names.join(",");
    if (this.#packs && key === this.#packsKey) return this.#packs;
    for (const p of this.#packs ?? []) if (p.fd !== null) fs.closeSync(p.fd);
    this.#packs = [];
    for (const n of names) {
      try {
        this.#packs.push(readIdx(path.join(dir, n)));
      } catch {
        /* an unreadable or half-written index: skip it */
      }
    }
    this.#packsKey = key;
    return this.#packs;
  }

  #readPacked(pack: Pack, offset: number, depth = 0): RawObject {
    if (depth > 64) throw new Error("git: delta chain too deep");
    pack.fd ??= fs.openSync(pack.packPath, "r");
    const head = Buffer.alloc(32);
    fs.readSync(pack.fd, head, 0, 32, offset);
    let p = 0;
    let c = head[p++];
    const typeNum = (c >> 4) & 7;
    let size = c & 15;
    let shift = 4;
    while (c & 0x80) {
      c = head[p++];
      size += (c & 0x7f) * 2 ** shift;
      shift += 7;
    }
    const kind = PACK_TYPES[typeNum];
    if (!kind) throw new Error(`git: bad pack object type ${typeNum}`);
    let baseOffset: number | undefined;
    let baseSha: string | undefined;
    if (kind === "ofs-delta") {
      c = head[p++];
      let ofs = c & 0x7f;
      while (c & 0x80) {
        c = head[p++];
        ofs = (ofs + 1) * 128 + (c & 0x7f);
      }
      baseOffset = offset - ofs;
    } else if (kind === "ref-delta") {
      const b = Buffer.alloc(20);
      fs.readSync(pack.fd, b, 0, 20, offset + p);
      baseSha = b.toString("hex");
      p += 20;
    }
    // The compressed length isn't stored: read generously and let zlib stop
    // at the end of its stream (it ignores what follows).
    let want = Math.max(256, size * 2 + 64);
    let data: Buffer | undefined;
    for (;;) {
      const chunk = Buffer.alloc(want);
      const n = fs.readSync(pack.fd, chunk, 0, want, offset + p);
      try {
        data = inflateSync(chunk.subarray(0, n));
        break;
      } catch (err) {
        if (n < want) throw err;
        want *= 4;
      }
    }
    if (data.length !== size) throw new Error("git: packed object size mismatch");
    if (kind === "ofs-delta" || kind === "ref-delta") {
      const base =
        baseOffset !== undefined ? this.#readPacked(pack, baseOffset, depth + 1) : this.getSync(baseSha!);
      if (!base) throw new Error(`git: missing delta base ${baseSha}`);
      return { type: base.type, data: new Uint8Array(applyDelta(Buffer.from(base.data), data)) };
    }
    return { type: kind, data: new Uint8Array(data) };
  }

  #findPacked(sha: string): RawObject | undefined {
    const key = Buffer.from(sha, "hex");
    for (const force of [false, true]) {
      for (const pack of this.#loadPacks(force)) {
        const off = findInPack(pack, key);
        if (off !== undefined) return this.#readPacked(pack, off);
      }
    }
    return undefined;
  }

  getSync(sha: string): RawObject | undefined {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.#loosePath(sha));
    } catch {
      return this.#findPacked(sha);
    }
    const obj = unframeObject(new Uint8Array(inflateSync(bytes)));
    if (!isObjectType(obj.type)) throw new Error(`git: object ${sha} has a bad type`);
    return obj;
  }

  hasSync(sha: string): boolean {
    if (fs.existsSync(this.#loosePath(sha))) return true;
    const key = Buffer.from(sha, "hex");
    for (const force of [false, true]) {
      for (const pack of this.#loadPacks(force)) if (findInPack(pack, key) !== undefined) return true;
    }
    return false;
  }

  /** Write a loose object (temp file + rename). Idempotent; checks the id matches the content. */
  putSync(sha: string, obj: RawObject): void {
    const framed = frameObject(obj);
    const actual = createHash("sha1").update(framed).digest("hex");
    if (actual !== sha) throw new Error(`git: object id ${sha} does not match its content (${actual})`);
    const file = this.#loosePath(sha);
    if (fs.existsSync(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), `tmp_obj_${randomBytes(6).toString("hex")}`);
    fs.writeFileSync(tmp, deflateSync(framed), { mode: 0o444 });
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(file)) throw err;
    }
  }

  /** Hash and store; returns the id. */
  writeSync(obj: RawObject): string {
    const sha = hashObject(obj);
    this.putSync(sha, obj);
    return sha;
  }

  async get(sha: string): Promise<RawObject | undefined> {
    return this.getSync(sha);
  }

  async put(sha: string, obj: RawObject): Promise<void> {
    this.putSync(sha, obj);
  }

  async has(sha: string): Promise<boolean> {
    return this.hasSync(sha);
  }

  close(): void {
    for (const p of this.#packs ?? []) if (p.fd !== null) fs.closeSync(p.fd);
    this.#packs = null;
  }
}

/** The git blob id of some bytes (what `git hash-object` prints), via node's SHA-1. */
export function blobSha(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
  return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}
