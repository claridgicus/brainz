import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const code = (err: unknown): string => String((err as NodeJS.ErrnoException).code);

/**
 * Write a whole file: into a temporary file beside it, flushed to disk, then
 * put in place in one step. A write that fails or is cut off leaves `file` as
 * it was. Keeps the file's mode, and writes through a symlink.
 *
 * `over` says what may be replaced: undefined, anything; null, nothing (the
 * file must not exist); a content, only exactly that, compared right before
 * the swap. Returns false, with nothing written, when something else is there.
 */
export function writeFileAtomic(file: string, data: string | Uint8Array, over?: string | Uint8Array | null): boolean {
  let target = file;
  let mode: number | undefined;
  if (over !== null) {
    try {
      target = fs.realpathSync(file);
      mode = fs.statSync(target).mode & 0o7777;
    } catch (err) {
      if (code(err) !== "ENOENT") throw err;
    }
  }
  // Not `.md`, so no scan or watcher takes it for a note.
  const tmp = path.join(path.dirname(target), `.brainz-${process.pid}-${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx");
  try {
    try {
      fs.writeFileSync(fd, data);
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (over === null) return placeNew(tmp, target);
    if (over !== undefined && !holds(target, over)) return false;
    fs.renameSync(tmp, target);
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function holds(file: string, content: string | Uint8Array): boolean {
  try {
    return fs.readFileSync(file).equals(Buffer.from(content as Uint8Array));
  } catch (err) {
    if (code(err) === "ENOENT") return false;
    throw err;
  }
}

/** Put `tmp` at `target` only when nothing is there (a rename would replace it). */
function placeNew(tmp: string, target: string): boolean {
  try {
    fs.linkSync(tmp, target);
    return true;
  } catch (err) {
    if (code(err) === "EEXIST") return false;
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code(err))) throw err;
  }
  // A file system without hard links.
  try {
    fs.copyFileSync(tmp, target, fs.constants.COPYFILE_EXCL);
    return true;
  } catch (err) {
    if (code(err) === "EEXIST") return false;
    fs.rmSync(target, { force: true }); // ours: the copy created it
    throw err;
  }
}
