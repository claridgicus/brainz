/**
 * The local git store's plumbing against the real git binary: objects we
 * write are objects git reads (and back), packed objects with deltas still
 * read after `git gc`, refs move by lockfile CAS exactly like
 * `git update-ref <new> <old>`, and the `.git/index` we write is one git
 * accepts.
 */
import { encodeCommit, encodeTree, signatureAt, textBlob, MODE } from "@brainz/engine";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FsObjectStore, FsRefStore, GitRepo, blobSha, initRepo, parseIndex } from "../src/index.js";

// These tests make git vaults under the temp dir. When TMPDIR sits inside a
// git checkout, that checkout must not count as their enclosing repository
// (brainz and git both honour the ceiling).
process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "brainz-gitfs-"));
  dirs.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

describe("FsObjectStore", () => {
  it("writes loose objects git reads, and reads objects git wrote", () => {
    const root = tmp();
    initRepo(root);
    const store = new FsObjectStore(path.join(root, ".git", "objects"));
    const blob = store.writeSync(textBlob("hello\n"));
    expect(blob).toBe(blobSha("hello\n"));
    const tree = store.writeSync(encodeTree([{ mode: MODE.file, name: "a.md", sha: blob }]));
    const sig = signatureAt("brainz", "brainz@localhost", new Date("2026-12-01T00:00:00Z"));
    const commit = store.writeSync(encodeCommit({ tree, parents: [], author: sig, committer: sig, message: "first\n" }));
    expect(store.hasSync(commit)).toBe(true);
    if (!hasGit) return;
    expect(git(root, "cat-file", "-p", blob)).toBe("hello");
    expect(git(root, "cat-file", "-t", commit)).toBe("commit");
    expect(git(root, "ls-tree", tree)).toContain("a.md");
    const theirs = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "from git\n", encoding: "utf8" }).trim();
    expect(Buffer.from(store.getSync(theirs)!.data).toString()).toBe("from git\n");
  });

  it.skipIf(!hasGit)("reads packed objects, deltas included, after git gc", () => {
    const root = tmp();
    git(root, "init", "-q", "-b", "main");
    // Similar versions of one file: gc stores most of them as deltas.
    const big = Array.from({ length: 200 }, (_, i) => `line ${i} of a long note body that deltas well`).join("\n");
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(root, "note.md"), `${big}\nversion ${i}\n`);
      git(root, "add", "note.md");
      git(root, "commit", "-q", "-m", `v${i}`);
    }
    const shas = git(root, "rev-list", "--objects", "--all").split("\n").map((l) => l.slice(0, 40));
    git(root, "gc", "-q", "--aggressive", "--prune=now");
    expect(existsSync(path.join(root, ".git", "objects", "pack"))).toBe(true);
    const store = new FsObjectStore(path.join(root, ".git", "objects"));
    for (const sha of shas) {
      const obj = store.getSync(sha);
      expect(obj, sha).toBeDefined();
      const expected = execFileSync("git", ["cat-file", obj!.type, sha], { cwd: root });
      expect(Buffer.from(obj!.data).equals(expected)).toBe(true);
    }
    store.close();
  });
});

describe("FsRefStore", () => {
  it("compare-and-swaps through the lock file", () => {
    const root = tmp();
    initRepo(root);
    const refs = new FsRefStore(path.join(root, ".git"));
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    expect(refs.casSync("main", null, a)).toEqual({ ok: true });
    expect(refs.readSync("main")).toBe(a);
    // A stale expected value is refused with the current one, never applied.
    expect(refs.casSync("main", null, b)).toEqual({ ok: false, current: a });
    expect(refs.casSync("main", b, b)).toEqual({ ok: false, current: a });
    expect(refs.casSync("main", a, b, { name: "t", email: "t@t", message: "move" })).toEqual({ ok: true });
    expect(refs.readSync("main")).toBe(b);
    expect(readFileSync(path.join(root, ".git", "logs", "refs", "heads", "main"), "utf8")).toContain(`${a} ${b} t <t@t>`);
    expect(existsSync(path.join(root, ".git", "refs", "heads", "main.lock"))).toBe(false);
  });

  it("never breaks a held lock, however old (git holds index.lock while its editor is open)", () => {
    const root = tmp();
    initRepo(root);
    const refs = new FsRefStore(path.join(root, ".git"), 50);
    const lock = path.join(root, ".git", "refs", "heads", "main.lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 600_000);
    utimesSync(lock, old, old);
    expect(() => refs.casSync("main", null, "c".repeat(40))).toThrow(/locked by another writer.*main\.lock.*delete that file/);
    expect(existsSync(lock)).toBe(true);
    expect(refs.readSync("main")).toBeNull();
    rmSync(lock);
    expect(refs.casSync("main", null, "c".repeat(40))).toEqual({ ok: true });
  });

  it.skipIf(!hasGit)("reads packed refs and agrees with git update-ref", () => {
    const root = tmp();
    git(root, "init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.md"), "a\n");
    git(root, "add", "a.md");
    git(root, "commit", "-q", "-m", "a");
    const head = git(root, "rev-parse", "HEAD");
    git(root, "pack-refs", "--all");
    expect(existsSync(path.join(root, ".git", "refs", "heads", "main"))).toBe(false);
    const repo = GitRepo.open(root)!;
    expect(repo.headBranch()).toBe("main");
    expect(repo.refs.readSync("main")).toBe(head);
    expect(repo.refs.casSync("main", head, head)).toEqual({ ok: true });
    expect(git(root, "rev-parse", "main")).toBe(head);
    // The index git wrote parses.
    expect(parseIndex(readFileSync(path.join(root, ".git", "index")))?.entries.map((e) => e.path)).toEqual(["a.md"]);
  });
});
