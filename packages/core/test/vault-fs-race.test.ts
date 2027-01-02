/** A vault folder swapped for a symlink between vault-fs's check and its file operation is not followed. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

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
    renameSync: (from: string, to: string) => (fire(from), actual.renameSync(from, to)),
    mkdirSync: (dir: string, opts?: object) => {
      if (String(dir).endsWith("/new")) fire("n.md");
      return actual.mkdirSync(dir, opts);
    },
    openSync: (file: string, ...rest: [string | number, number?]) => (fire(file), actual.openSync(file, ...rest)),
  };
});

const platform = process.platform;
/** vault-fs as it runs on `as`: only Linux can bind an operation to the folder that was checked. */
async function load(as: string): Promise<typeof import("../src/vault-fs.js")> {
  Object.defineProperty(process, "platform", { value: as });
  vi.resetModules();
  return import("../src/vault-fs.js");
}

const dirs: string[] = [];
afterEach(() => {
  hook.before = null;
  Object.defineProperty(process, "platform", { value: platform });
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A vault with concepts/n.md, a folder outside with its own n.md, and a swap of concepts/ for a link to it on the next call. */
function setup(withFile = true): { root: string; away: string; file: string } {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-race-")));
  dirs.push(base);
  const [root, away] = [path.join(base, "vault"), path.join(base, "away")];
  const notes = path.join(root, "concepts");
  mkdirSync(notes, { recursive: true });
  mkdirSync(away);
  if (withFile) {
    writeFileSync(path.join(notes, "n.md"), "note");
    writeFileSync(path.join(away, "n.md"), "outside");
  }
  hook.before = () => {
    renameSync(notes, `${notes}-moved`);
    symlinkSync(away, notes);
  };
  return { root, away, file: path.join(notes, "n.md") };
}

const linux = platform === "linux";

it.runIf(linux)("remove: only the vault's own file goes", async () => {
  const { removeVaultFile } = await load("linux");
  const { root, away, file } = setup();
  removeVaultFile(root, file);
  expect(hook.before).toBeNull(); // the swap happened
  expect(readFileSync(path.join(away, "n.md"), "utf8")).toBe("outside");
  expect(readdirSync(path.join(root, "concepts-moved"))).toEqual([]);
});

it("remove, where the folder can't be bound: the outside file is put back", async () => {
  const { removeVaultFile } = await load("darwin");
  const { root, away, file } = setup();
  expect(() => removeVaultFile(root, file)).toThrow(/replaced meanwhile/);
  expect(hook.before).toBeNull();
  expect(readFileSync(path.join(away, "n.md"), "utf8")).toBe("outside");
  expect(readdirSync(root).sort()).toEqual(["concepts", "concepts-moved"]);
});

it("remove without a swap, where the folder can't be bound", async () => {
  const { removeVaultFile } = await load("darwin");
  const { root, file } = setup();
  hook.before = null;
  removeVaultFile(root, file);
  removeVaultFile(root, file);
  expect(readdirSync(root)).toEqual(["concepts"]);
  expect(readdirSync(path.join(root, "concepts"))).toEqual([]);
});

it.each(linux ? ["linux", "darwin"] : ["darwin"])("replace (%s): the outside file keeps its text", async (as) => {
  const { writeVaultFile } = await load(as);
  const { root, away, file } = setup();
  expect(() => writeVaultFile(root, file, "new")).toThrow(/is a symlink/);
  expect(hook.before).toBeNull();
  expect(readFileSync(path.join(away, "n.md"), "utf8")).toBe("outside");
});

it.runIf(linux)("create: nothing appears outside, neither file nor folder", async () => {
  const { makeVaultDir, writeVaultFile } = await load("linux");
  const one = setup(false);
  expect(() => writeVaultFile(one.root, one.file, "new", "create")).toThrow(/is a symlink/);
  expect(hook.before).toBeNull();
  expect(readdirSync(one.away)).toEqual([]);
  const two = setup(false);
  expect(() => makeVaultDir(two.root, path.join(two.root, "concepts", "new", "deep"))).toThrow(/is a symlink/);
  expect(hook.before).toBeNull();
  expect(readdirSync(two.away)).toEqual([]);
});
