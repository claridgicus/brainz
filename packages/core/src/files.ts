/** A vault folder's note files: what counts as one, and the id it gets. One scan for the index and for `brainz validate`. */
import { parseNote } from "@brainz/engine";
import * as fs from "node:fs";
import * as path from "node:path";

/** Every note file under `dir` (absolute paths, sorted): `.md` files outside dot-dirs and node_modules. */
export function scanMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

/** The id a note file gets when its frontmatter has none (parseNote slugifies it). */
export function fallbackIdFor(filePath: string): string {
  return path.basename(filePath).replace(/\.md$/i, "");
}

/** One note file as the index sees it: its concept id, or why it is not indexed. */
export type VaultFile = { file: string; id: string } | { file: string; error: string };

/**
 * Every note file under `dir` with the id it is indexed under. The index skips
 * a file it can't read or parse, and the last of two files with one id wins;
 * this reports both cases.
 */
export function inspectVaultFiles(dir: string): VaultFile[] {
  return scanMarkdownFiles(dir).map((file) => {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (e) {
      return { file, error: `unreadable file: ${(e as Error).message}` };
    }
    try {
      return { file, id: parseNote(raw, { fallbackId: fallbackIdFor(file) }).meta.id };
    } catch (e) {
      return { file, error: `unparseable frontmatter: ${(e as Error).message.split("\n")[0]}` };
    }
  });
}
