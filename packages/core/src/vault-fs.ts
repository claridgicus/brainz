/**
 * File access inside a vault that never follows a symlink (SPEC.md "Vault
 * format"). A vault can come from someone else (a clone, an archive), and a
 * link in it may point at any file this user can write. So every path below
 * the vault root is checked component by component before it is used, and the
 * file itself is opened without following a link. The root itself may be
 * reached through one: that is the caller's own choice of directory.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** A vault path that leads through a symlink, or out of the vault. Names the path only, never where it points. */
export class VaultPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultPathError";
  }
}

const slashed = (root: string, file: string): string => path.relative(root, file).split(path.sep).join("/");

const symlinkError = (root: string, file: string, link: string): VaultPathError => {
  const rel = slashed(root, file);
  return new VaultPathError(
    `can't use ${rel}: ${link === rel ? "it" : link} is a symlink, and brainz follows none inside a vault; put the real file or folder there`,
  );
};

/** The names from `root` down to `file` (`.` and `..` resolved); throws when `file` is not below `root`. */
function segments(root: string, file: string): string[] {
  const rel = path.relative(root, file);
  const parts = rel.split(path.sep);
  if (rel === "" || parts[0] === ".." || path.isAbsolute(rel)) {
    throw new VaultPathError(`path escapes the vault: ${file}`);
  }
  return parts;
}

/**
 * The first symlink between `root` and `file` (`file` included), relative to
 * `root` and slash-separated, or null when there is none. What does not exist
 * yet is no symlink.
 */
export function symlinkOnPath(root: string, file: string): string | null {
  let cur = root;
  for (const part of segments(root, file)) {
    cur = path.join(cur, part);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(cur, { throwIfNoEntry: false });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
      throw err;
    }
    if (!st) return null;
    if (st.isSymbolicLink()) return slashed(root, cur);
  }
  return null;
}

/**
 * Throw unless `file` is below `root` with no symlink on the way or in its
 * place. Returns the path that was checked: `file` with `..` resolved by
 * name, where the file system would step up from wherever a link leads. Use
 * that one, never `file` itself.
 */
export function assertVaultPath(root: string, file: string): string {
  const link = symlinkOnPath(root, file);
  if (link !== null) throw symlinkError(root, file, link);
  return path.resolve(file);
}

// Windows has neither flag; the checks around each step still apply there.
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
/** Linux names an open directory's entries as /proc/self/fd/<fd>/<name>, whatever its path leads to by then. */
const FD_PATHS = process.platform === "linux" && fs.existsSync("/proc/self/fd");

const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats | undefined): boolean => a.ino === b?.ino && a.dev === b.dev;

/**
 * Run `fn` on a path for `file` bound to the directory that was checked: one
 * swapped for a symlink after the check is not followed. Where the platform
 * has no such path (not Linux) `fn` gets the checked path itself.
 */
function inVaultDir<R>(root: string, file: string, fn: (at: string) => R): R {
  segments(root, file);
  const real = path.resolve(file);
  const dir = path.dirname(real);
  const isRoot = dir === path.resolve(root);
  const check = (): void => {
    const link = isRoot ? null : symlinkOnPath(root, dir);
    if (link !== null) throw symlinkError(root, real, link);
  };
  check();
  if (!FD_PATHS) return fn(real);
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | DIRECTORY);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    check();
    if (!sameFile(opened, fs.statSync(dir, { bigint: true, throwIfNoEntry: false }))) {
      throw new VaultPathError(`can't use ${slashed(root, real)}: its folder was replaced meanwhile; retry`);
    }
    const at = `/proc/self/fd/${fd}`;
    try {
      return fn(`${at}/${path.basename(real)}`);
    } catch (err) {
      // Errors name the file, not the descriptor.
      if (err instanceof Error && err.message.includes(at)) err.message = err.message.replaceAll(at, dir);
      throw err;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Open a regular file of the vault, through no symlink, and run `fn` on it. */
function withFile<R>(root: string, file: string, flags: number, fn: (fd: number) => R): R {
  return inVaultDir(root, file, (at) => {
    // O_EXCL never follows a link in the file's place: that is EEXIST, like any file there.
    const before = flags & fs.constants.O_EXCL ? undefined : fs.lstatSync(at, { throwIfNoEntry: false });
    if (before?.isSymbolicLink()) throw symlinkError(root, file, slashed(root, file));
    // Checked before the open, which would block on a FIFO.
    if (before && !before.isFile()) throw new VaultPathError(`can't use ${slashed(root, file)}: it is not a regular file`);
    let fd: number;
    try {
      fd = fs.openSync(at, flags | NOFOLLOW, 0o666);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ELOOP") throw symlinkError(root, file, slashed(root, file));
      throw err;
    }
    try {
      // Where the open could not be bound to the folder: still the file the checked path names.
      const named = fs.lstatSync(assertVaultPath(root, file), { bigint: true, throwIfNoEntry: false });
      if (!sameFile(fs.fstatSync(fd, { bigint: true }), named)) {
        throw new VaultPathError(`can't use ${slashed(root, file)}: it was replaced while it was being opened; retry`);
      }
      return fn(fd);
    } finally {
      fs.closeSync(fd);
    }
  });
}

/** The bytes of a vault file. Throws like readFileSync when there is none, and VaultPathError for a symlink. */
export function readVaultBytes(root: string, file: string): Buffer {
  return withFile(root, file, fs.constants.O_RDONLY, (fd) => fs.readFileSync(fd));
}

/** {@link readVaultBytes} as text. */
export function readVaultText(root: string, file: string): string {
  return readVaultBytes(root, file).toString("utf8");
}

/** Create a directory of the vault (and its parents, one by one), through no symlink. */
export function makeVaultDir(root: string, dir: string): void {
  if (path.resolve(dir) === path.resolve(root)) return;
  assertVaultPath(root, dir);
  let cur = path.resolve(root);
  for (const part of segments(root, dir)) {
    cur = path.join(cur, part);
    inVaultDir(root, cur, (at) => {
      try {
        fs.mkdirSync(at);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    });
  }
}

/**
 * Write a vault file, creating its directories. `create` refuses (EEXIST)
 * when anything is there already, a symlink included; `append` adds to the
 * end. `perm` sets the file's permissions.
 */
export function writeVaultFile(
  root: string,
  file: string,
  data: string | Uint8Array,
  mode: "replace" | "create" | "append" = "replace",
  perm?: number,
): void {
  makeVaultDir(root, path.dirname(path.resolve(file)));
  const { O_WRONLY, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  const flags = O_WRONLY | O_CREAT | (mode === "create" ? O_EXCL : mode === "append" ? O_APPEND : 0);
  withFile(root, file, flags, (fd) => {
    // Emptied only now that it is known to be the vault's own file.
    if (mode === "replace") fs.ftruncateSync(fd);
    fs.writeFileSync(fd, data);
    if (perm !== undefined) fs.fchmodSync(fd, perm);
  });
}

/** Remove a vault file, if there is one; never a symlink, nor a file reached through one. */
export function removeVaultFile(root: string, file: string): void {
  try {
    inVaultDir(root, file, (at) => {
      const named = fs.lstatSync(at, { bigint: true });
      if (named.isSymbolicLink()) throw symlinkError(root, file, slashed(root, file));
      if (FD_PATHS) fs.unlinkSync(at);
      else removeMoved(root, file, at, named);
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/**
 * Delete where a path can't be bound to the folder that was checked: take the
 * file out of it by a rename, and delete only what proves to be the file that
 * was checked. Anything else came through a folder swapped for a symlink
 * meanwhile, and is put back.
 */
function removeMoved(root: string, file: string, at: string, named: fs.BigIntStats): void {
  assertVaultPath(root, file);
  const aside = path.join(path.resolve(root), `.brainz-removing-${randomUUID()}`);
  fs.renameSync(at, aside);
  if (sameFile(named, fs.lstatSync(aside, { bigint: true }))) {
    fs.unlinkSync(aside);
    return;
  }
  try {
    fs.linkSync(aside, at); // never over a file that took its place
    fs.unlinkSync(aside);
  } catch {
    throw new VaultPathError(`${slashed(root, file)} was replaced while it was being deleted; what was there is kept in ${aside}`);
  }
  throw new VaultPathError(`can't delete ${slashed(root, file)}: it was replaced meanwhile; retry`);
}

/** Throw when a SQLite database of the vault, or a file SQLite keeps beside it, is a symlink: SQLite would follow it. */
export function assertVaultDb(root: string, file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) assertVaultPath(root, file + suffix);
}
