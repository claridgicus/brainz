/** A vault folder swapped for a symlink between vault-fs's check and its file operation is not followed. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeVaultFile, writeVaultFile } from "../src/vault-fs.js";

/** Runs once, right before the real call on `n.md`. */
const hook = vi.hoisted(() => ({ before: null as null | (() => void) }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fire = (file: unknown): void => {
    if (!hook.before || !String(file).endsWith("n.md")) return;
    const run = hook.before;
    hook.before = null;
    run();
  };
  return {
    ...actual,
    unlinkSync: (file: string) => (fire(file), actual.unlinkSync(file)),
    openSync: (file: string, ...rest: [string | number, number?]) => (fire(file), actual.openSync(file, ...rest)),
  };
});

const dirs: string[] = [];
afterEach(() => {
  hook.before = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Only Linux can bind the operation to the folder that was checked.
it.runIf(process.platform === "linux").each(["remove", "replace", "create"] as const)("%s", (op) => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-race-")));
  dirs.push(base);
  const [root, away] = [path.join(base, "vault"), path.join(base, "away")];
  const notes = path.join(root, "concepts");
  mkdirSync(notes, { recursive: true });
  mkdirSync(away);
  if (op !== "create") {
    writeFileSync(path.join(notes, "n.md"), "note");
    writeFileSync(path.join(away, "n.md"), "outside");
  }
  hook.before = () => {
    renameSync(notes, `${notes}-moved`);
    symlinkSync(away, notes);
  };
  const file = path.join(notes, "n.md");
  if (op === "remove") removeVaultFile(root, file);
  else expect(() => writeVaultFile(root, file, "new", op)).toThrow(/is a symlink/);
  expect(hook.before).toBeNull(); // the swap happened
  if (op === "create") expect(readdirSync(away)).toEqual([]);
  else expect(readFileSync(path.join(away, "n.md"), "utf8")).toBe("outside");
});
