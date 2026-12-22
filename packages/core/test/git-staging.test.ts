/**
 * git's index while a hand edit is pending (SPEC.md "Git-backed vaults", "The
 * working tree"): a plain `git commit` of another file never reverts a brainz
 * write, the hand edit stays, and what the user staged is kept.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Vault, migrateVault } from "../src/index.js";

process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const CONFIG = "brainz.config.json";
const NOTE = "concept/a.md";
const LINES = ["one", "two", "three", "four", "five", "six", "seven"];

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.restoreAllMocks();
});

async function gitVault() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-staging-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, CONFIG), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  mkdirSync(path.join(dir, "concepts"));
  await migrateVault(dir);
  const vault = await Vault.open(dir);
  cleanups.push(() => vault.close());
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const read = (rel: string): string => readFileSync(path.join(dir, rel), "utf8");
  const write = (rel: string, text: string): void => writeFileSync(path.join(dir, rel), text);
  return {
    dir,
    vault,
    git,
    read,
    write,
    swap: (rel: string, from: string, to: string): void => {
      expect(read(rel)).toContain(from);
      write(rel, read(rel).replace(from, to));
    },
    /** A brainz write of the note: LINES with some replaced. */
    save: (changes: Record<string, string> = {}) =>
      vault.upsertConcept({ id: "a", title: "A", type: "concept", body: LINES.map((l) => changes[l] ?? l).join("\n") }),
    /** The user commits an unrelated file with plain git. */
    commitOther: (): string => {
      appendFileSync(path.join(dir, "README.md"), "hello\n");
      git("add", "README.md");
      git("commit", "-q", "-m", "readme");
      return git("show", "--name-only", "--format=", "HEAD");
    },
  };
}

/** Record a pending hand edit of `rel` based on blob `sha`, as a sync does. */
function pin(dir: string, rel: string, sha: string): void {
  const meta = new Database(path.join(dir, ".brainz", "meta.db"));
  meta.prepare("INSERT OR REPLACE INTO worktree_pin (path, base_sha) VALUES (?, ?)").run(rel, sha);
  meta.close();
}

describe("a plain git commit while a hand edit is pending", () => {
  it("keeps a brainz settings change, and the config edit is committed later", async () => {
    const { vault, git, read, write, commitOther } = await gitVault();
    write(CONFIG, `${JSON.stringify({ ...JSON.parse(read(CONFIG)), name: "renamed" }, null, 2)}\n`);
    const edited = read(CONFIG);
    await vault.configureDreaming({ cadenceHours: 72 });
    await vault.configureTaskGuard({ similarity: false });
    expect(git("status", "--porcelain")).toBe(`M ${CONFIG}`); // " M": unstaged only (trimmed)
    expect(git("diff", "--cached")).toBe("");
    expect(commitOther()).toBe("README.md");
    expect(read(CONFIG)).toBe(edited);
    await vault.reindex();
    expect(JSON.parse(git("show", `HEAD:${CONFIG}`))).toMatchObject({
      name: "renamed",
      dreaming: { cadenceHours: 72 },
      taskGuard: { similarity: false },
    });
    expect(git("status", "--porcelain")).toBe("");
  });

  it("keeps a brainz write to a note, and the note's edit is committed later", async () => {
    const { vault, git, read, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "one", "one by hand");
    await save({ seven: "seven by brainz" });
    expect(commitOther()).toBe("README.md");
    expect(git("show", `HEAD:${NOTE}`)).toContain("seven by brainz");
    expect(read(NOTE)).toContain("one by hand");
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toMatch(/one by hand[^]*seven by brainz/);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("keeps a brainz delete of a note edited or removed by hand", async () => {
    const { vault, git, read, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "one", "one by hand");
    await vault.deleteConcept("a");
    expect(commitOther()).toBe("README.md");
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toContain(NOTE);
    expect(read(NOTE)).toContain("one by hand");
  });

  it("keeps a brainz write to a note whose file was removed by hand", async () => {
    const { dir, git, save, commitOther } = await gitVault();
    await save();
    rmSync(path.join(dir, NOTE));
    await save({ seven: "seven by brainz" });
    expect(commitOther()).toBe("README.md");
    expect(git("show", `HEAD:${NOTE}`)).toContain("seven by brainz");
  });

  it("keeps a write made while git held index.lock, once a sync got the lock", async () => {
    const { dir, vault, git, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "one", "one by hand");
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await save({ seven: "seven by brainz" });
    rmSync(lock);
    await vault.upsertConcept({ id: "b", title: "B", body: "see [[a]]", type: "concept" });
    expect(git("diff", "--cached")).toBe("");
    expect(commitOther()).toBe("README.md");
    expect(git("show", `HEAD:${NOTE}`)).toContain("seven by brainz");
  }, 20_000);

  it("brings along an entry an older brainz left behind", async () => {
    const { dir, vault, git, save, read, write, commitOther } = await gitVault();
    await save();
    write(CONFIG, "{ half typed"); // never committable, so its pin stays
    const old = git("rev-parse", `HEAD:${CONFIG}`);
    await vault.configureDreaming({ cadenceHours: 72 });
    const meta = new Database(path.join(dir, ".brainz", "meta.db"));
    meta.exec("DROP TABLE worktree_unstaged; CREATE TABLE worktree_unstaged (path TEXT PRIMARY KEY)");
    meta.close();
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vault.close();
    write(CONFIG, git("show", `HEAD:${CONFIG}`)); // a mangled file does not open
    const upgraded = await Vault.open(dir);
    cleanups.push(() => upgraded.close());
    write(CONFIG, "{ half typed");
    git("update-index", "--cacheinfo", `100644,${old},${CONFIG}`);
    pin(dir, CONFIG, old);
    await upgraded.reindex();
    expect(git("diff", "--cached")).toBe("");
    expect(commitOther()).toBe("README.md");
    expect(JSON.parse(git("show", `HEAD:${CONFIG}`))).toMatchObject({ dreaming: { cadenceHours: 72 } });
    expect(read(CONFIG)).toBe("{ half typed");
  });

  it("a brainz write over a human's own commit of the note is not undone by either", async () => {
    const { vault, git, read, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "one", "one by hand");
    git("commit", "-q", "-am", "by hand");
    await save({ one: "one by brainz" });
    expect(read(NOTE)).toContain("one by brainz");
    expect(git("status", "--porcelain")).toBe("");
    commitOther();
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toContain("one by brainz");
  });
});

describe("content the user staged", () => {
  it("is kept with the brainz write merged in, and both are in the user's commit", async () => {
    const { vault, git, read, save, swap } = await gitVault();
    await save();
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    swap(NOTE, "four", "four unstaged");
    await save({ seven: "seven by brainz" });
    const staged = git("diff", "--cached", "-U0");
    expect(staged).toContain("+one staged");
    expect(staged).not.toContain("seven");
    git("commit", "-q", "-m", "mine");
    const mine = git("show", `HEAD:${NOTE}`);
    expect(mine).toMatch(/one staged[^]*seven by brainz/);
    expect(mine).not.toContain("four unstaged");
    expect(read(NOTE)).toContain("four unstaged");
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toMatch(/one staged[^]*four unstaged[^]*seven by brainz/);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("is merged setting by setting in the config", async () => {
    const { vault, git, read, write } = await gitVault();
    write(CONFIG, JSON.stringify({ ...JSON.parse(read(CONFIG)), name: "staged" }));
    git("add", CONFIG);
    await vault.configureDreaming({ cadenceHours: 72 });
    git("commit", "-q", "-m", "mine");
    expect(JSON.parse(git("show", `HEAD:${CONFIG}`))).toMatchObject({ name: "staged", dreaming: { cadenceHours: 72 } });
  });

  it("is kept when the file itself was put back", async () => {
    const { git, read, save, swap, write } = await gitVault();
    await save();
    const before = read(NOTE);
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    write(NOTE, before);
    await save({ seven: "seven by brainz" });
    expect(git("show", `:${NOTE}`)).toMatch(/one staged[^]*seven by brainz/);
    expect(read(NOTE)).not.toContain("one staged");
  });

  it("wins where it overlaps the brainz write, and the rest of that write is kept", async () => {
    const { git, save, swap } = await gitVault();
    await save();
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await save({ one: "one by brainz", seven: "seven by brainz" });
    expect(git("show", `:${NOTE}`)).toMatch(/one staged[^]*seven by brainz/);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("keeping what you staged"));
  });

  it("stays staged when it is a removal (git rm --cached)", async () => {
    const { git, save } = await gitVault();
    await save();
    git("rm", "-q", "--cached", NOTE);
    await save({ seven: "seven by brainz" });
    expect(git("diff", "--cached", "--name-status")).toBe(`D\t${NOTE}`);
  });

  it("stays exactly as staged when it can't be parsed, and gives way to a committed hand edit", async () => {
    const { vault, git, read, write, save } = await gitVault();
    await save();
    const good = read(NOTE);
    write(NOTE, "---\ntitle: [broken\n---\nbody\n");
    git("add", NOTE);
    const staged = git("rev-parse", `:${NOTE}`);
    write(NOTE, good);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await save({ seven: "seven by brainz" });
    expect(git("rev-parse", `:${NOTE}`)).toBe(staged);
    expect(stderr).toHaveBeenLastCalledWith(expect.stringContaining("can't be parsed; keeping it"));
    write(NOTE, read(NOTE).replace("one", "one by hand"));
    await vault.reindex();
    expect(stderr).toHaveBeenLastCalledWith(expect.stringContaining("can't be parsed; staging the file's"));
    expect(git("status", "--porcelain")).toBe("");
  });

  it.each([false, true])("an older staged setting gives way to the file's (brainz write between: %s)", async (between) => {
    const { vault, git, read, write, commitOther } = await gitVault();
    const set = (values: object): void => write(CONFIG, JSON.stringify({ ...JSON.parse(read(CONFIG)), ...values }));
    set({ name: "staged", stagedOnly: 1 });
    git("add", CONFIG);
    const { stagedOnly: _, ...rest } = JSON.parse(read(CONFIG));
    write(CONFIG, JSON.stringify({ ...rest, name: "final" }));
    if (between) await vault.configureDreaming({ cadenceHours: 72 });
    await vault.reindex();
    expect(JSON.parse(git("show", `:${CONFIG}`))).toMatchObject({ name: "final", stagedOnly: 1 });
    commitOther();
    await vault.reindex();
    const head = JSON.parse(git("show", `HEAD:${CONFIG}`));
    expect(head).toMatchObject({ name: "final", stagedOnly: 1 });
    if (between) expect(head.dreaming.cadenceHours).toBe(72);
    expect(JSON.parse(read(CONFIG))).toEqual(head);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("an older staged frontmatter field and line give way to the file's; a staged-only line stays", async () => {
    const { vault, git, read, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "title: A", "title: Staged");
    swap(NOTE, "one", "one staged");
    swap(NOTE, "four", "four index only");
    git("add", NOTE);
    swap(NOTE, "title: Staged", "title: Final");
    swap(NOTE, "one staged", "one final");
    swap(NOTE, "four index only", "four");
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toMatch(/title: Final[^]*one final[^]*four\n/);
    expect(git("show", `:${NOTE}`)).toMatch(/title: Final[^]*one final[^]*four index only/);
    commitOther();
    await vault.reindex();
    expect(read(NOTE)).toMatch(/title: Final[^]*one final[^]*four index only/);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("a staged field that is all the file changed too leaves nothing staged", async () => {
    const { vault, git, read, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "title: A", "title: Staged");
    git("add", NOTE);
    swap(NOTE, "title: Staged", "title: Final");
    await vault.reindex();
    expect(git("status", "--porcelain")).toBe("");
    expect(commitOther()).toBe("README.md");
    await vault.reindex();
    expect(read(NOTE)).toContain("title: Final");
  });

  it("the file still wins when git held index.lock as the hand edit was committed", async () => {
    const { dir, vault, git, save, swap } = await gitVault();
    await save();
    swap(NOTE, "title: A", "title: Staged");
    git("add", NOTE);
    swap(NOTE, "title: Staged", "title: Final");
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await vault.reindex();
    rmSync(lock);
    await vault.reindex();
    expect(git("status", "--porcelain")).toBe("");
  }, 20_000);

  it("a write made while git held index.lock survives the next write to the same note", async () => {
    const { dir, git, save, swap } = await gitVault();
    await save();
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await save({ seven: "seven by brainz" });
    rmSync(lock);
    await save({ seven: "seven by brainz", four: "four by brainz" });
    git("commit", "-q", "-m", "mine");
    expect(git("show", `HEAD:${NOTE}`)).toMatch(/one staged[^]*four by brainz[^]*seven by brainz/);
  }, 20_000);

  it("so does a hand edit committed while git held index.lock", async () => {
    const { dir, vault, git, read, save, swap, commitOther } = await gitVault();
    await save();
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    swap(NOTE, "one staged", "one final");
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await vault.reindex();
    rmSync(lock);
    await save({ one: "one final", seven: "seven by brainz" });
    expect(commitOther()).toBe("README.md");
    await vault.reindex();
    expect(read(NOTE)).toMatch(/one final[^]*seven by brainz/);
    expect(git("status", "--porcelain")).toBe("");
  }, 20_000);

  it("a pending edit alone doesn't make every sync take git's index lock", async () => {
    const { dir, vault, git, write } = await gitVault();
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    write(CONFIG, "{ half typed");
    await vault.configureDreaming({ cadenceHours: 72 });
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await vault.reindex();
    rmSync(lock);
    const meta = new Database(path.join(dir, ".brainz", "meta.db"));
    // A sync that wanted the lock and missed it leaves its paths here.
    expect(meta.prepare("SELECT path FROM worktree_unstaged").all()).toEqual([]);
    meta.close();
    expect(git("diff", "--cached")).toBe("");
  }, 20_000);

  it("a staged removal gives way when a hand edit to the note is committed", async () => {
    const { vault, git, save, swap } = await gitVault();
    await save();
    git("rm", "-q", "--cached", NOTE);
    swap(NOTE, "one", "one by hand");
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toContain("one by hand");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("git add -N stages nothing: a brainz write to that path takes the entry", async () => {
    const { dir, git, save, write, commitOther } = await gitVault();
    mkdirSync(path.join(dir, "concept"), { recursive: true });
    write(NOTE, "mine\n");
    git("add", "-N", NOTE);
    await save();
    expect(git("diff", "--cached")).toBe("");
    expect(git("ls-files", "--stage", NOTE)).toContain(git("rev-parse", `HEAD:${NOTE}`));
    expect(commitOther()).toBe("README.md");
  });

  it("gives way to the file once the hand edit is committed, unless only the index has it", async () => {
    const { vault, git, save, swap } = await gitVault();
    await save();
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    swap(NOTE, "one staged", "one final");
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toContain("one final");
    expect(git("status", "--porcelain")).toBe("");

    swap(NOTE, "one final", "one index only");
    git("add", NOTE);
    swap(NOTE, "one index only", "one final");
    swap(NOTE, "seven", "seven by hand");
    await vault.reindex();
    expect(git("show", `HEAD:${NOTE}`)).toMatch(/one final[^]*seven by hand/);
    expect(git("show", `:${NOTE}`)).toMatch(/one index only[^]*seven by hand/);
  });

  it("does not bring back a note whose file was then deleted by hand", async () => {
    const { dir, vault, git, save, swap } = await gitVault();
    await save();
    swap(NOTE, "one", "one staged");
    git("add", NOTE);
    rmSync(path.join(dir, NOTE));
    await vault.reindex();
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toContain(NOTE);
    expect(git("status", "--porcelain")).toBe("");
  });
});
