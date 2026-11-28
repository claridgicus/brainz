/**
 * Write a note, replacing it atomically when that provably keeps its access.
 *
 * Atomic path: the text goes to a sibling temp file
 * (`.<name>.<pid>-<random>.tmp`, ignored by the vault scan and watcher: not
 * `.md`), is fsynced, then renamed over the note, so a full disk or a crash
 * leaves the previous note intact. It is taken only when the replacement
 * provably matches the original: the writer owns the note, and the temp
 * file, after `fchmod` to the original mode and (if needed) `fchown` to the
 * original group, shows exactly the original's mode, owner and group, checked
 * with `fstat` BEFORE any content is written. A setgid directory that hands
 * the temp file another group, a note owned by someone else, or a mode that
 * can't be reproduced all fall back.
 *
 * Fallback: write in place (`writeFile` on the note itself), as Brainz always
 * has: the inode, owner, group, mode and any ACL stay, at the old risk that a
 * crash mid-write leaves a partial note.
 *
 * Known gap: POSIX ACLs can't be read without a native xattr call, so a note
 * whose access comes from a file-specific ACL (not its mode bits) loses that
 * ACL on an atomic replace. Vaults that rely on per-file ACLs should not do
 * so (directory default ACLs are inherited by the replacement normally).
 */
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

/** How a note was written. */
export type WriteMode = "atomic" | "in-place";

export async function writeNoteFile(filePath: string, text: string): Promise<WriteMode> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  let orig: Stats | null = null;
  try {
    orig = await fsp.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const uid = process.getuid?.();
  if (orig && uid !== undefined && orig.uid !== uid) {
    await fsp.writeFile(filePath, text);
    return "in-place";
  }
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  const mode = orig ? orig.mode & 0o7777 : 0o666;
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(tmp, "wx", mode);
    if (orig) {
      await fh.chmod(mode);
      let st = await fh.stat();
      if (uid !== undefined && st.gid !== orig.gid) {
        try {
          await fh.chown(uid, orig.gid);
        } catch {
          /* not a member of that group: checked below */
        }
        st = await fh.stat();
      }
      const same = (st.mode & 0o7777) === mode && st.uid === orig.uid && st.gid === orig.gid;
      if (!same) {
        await fh.close();
        fh = null;
        await fsp.rm(tmp, { force: true });
        await fsp.writeFile(filePath, text);
        return "in-place";
      }
    }
    await fh.writeFile(text);
    await fh.sync();
    await fh.close();
    fh = null;
    await fsp.rename(tmp, filePath);
    return "atomic";
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}
