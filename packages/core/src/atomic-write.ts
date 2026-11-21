/**
 * Write a file without ever truncating the live copy: the text goes to a
 * sibling temp file (`.<name>.<pid>-<random>.tmp`, which the vault scan and
 * watcher ignore: not `.md`), is fsynced, then renamed over the target. A full
 * disk or a crash mid-write leaves the previous note intact.
 */
import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export async function writeFileAtomic(filePath: string, text: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fh = await fsp.open(tmp, "w");
    try {
      await fh.writeFile(text);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}
