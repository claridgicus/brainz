/**
 * Write a file without ever truncating the live copy: the text goes to a
 * sibling temp file (`.<name>.<pid>-<random>.tmp`, which the vault scan and
 * watcher ignore: not `.md`), is fsynced, then renamed over the target. A full
 * disk or a crash mid-write leaves the previous note intact.
 *
 * The replacement keeps the original's access: the temp file is created with
 * the original's mode and chmod-ed to it exactly BEFORE any content is
 * written (a 0600 note is never readable by others, even briefly), and is
 * chown-ed to the original's owner and group. When the owner can't be kept
 * (another user's note we may write), the note is rewritten in place
 * instead, which keeps its inode, owner and mode. Creation dates are kept by
 * the caller (Vault stamps `createdAt` before replacing).
 */
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export async function writeFileAtomic(filePath: string, text: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  let orig: Stats | null = null;
  try {
    orig = await fsp.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const mode = orig ? orig.mode & 0o7777 : 0o666;
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  let ownerKept = true;
  try {
    const fh = await fsp.open(tmp, "wx", mode);
    try {
      if (orig) {
        await fh.chmod(mode);
        const uid = process.getuid?.();
        const gid = process.getgid?.();
        if (uid !== undefined && (orig.uid !== uid || orig.gid !== gid)) {
          try {
            await fh.chown(orig.uid, orig.gid);
          } catch {
            ownerKept = false;
          }
        }
      }
      if (ownerKept) {
        await fh.writeFile(text);
        await fh.sync();
      }
    } finally {
      await fh.close();
    }
    if (!ownerKept) {
      await fsp.rm(tmp, { force: true });
      await fsp.writeFile(filePath, text);
      return;
    }
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}
