/**
 * A local git repository as the vault's store: where its git dir is, which
 * branch HEAD names, `git init` without the git binary, and keeping the
 * checked-out working tree and `.git/index` in step with commits brainz
 * makes through plumbing.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { FsObjectStore, blobSha } from "./fs-objects.js";
import { acquireLock, FsRefStore } from "./fs-refs.js";
import { assertVaultPath, makeVaultDir, readVaultBytes, writeVaultFile } from "../vault-fs.js";
import { parseIndex, serializeIndex, statFields, type GitIndex, type IndexEntry } from "./index-file.js";

export interface GitDirs {
  /** Per-worktree git dir (HEAD, index). */
  gitDir: string;
  /** Shared git dir (objects, refs). Same as gitDir outside linked worktrees. */
  commonDir: string;
}

/**
 * Whether `gitDir` (with its shared `commonDir`) is a git directory by git's
 * own test (setup.c is_git_directory): a HEAD that names a ref or a commit,
 * plus objects/ and refs/.
 */
export function isGitDir({ gitDir, commonDir }: GitDirs): boolean {
  try {
    const head = path.join(gitDir, "HEAD");
    const lst = fs.lstatSync(head);
    if (lst.isSymbolicLink()) {
      if (!fs.readlinkSync(head).startsWith("refs/")) return false;
    } else {
      // Like git's validate_headref: "ref:" then a refs/ name, or a hex object id.
      const text = fs.readFileSync(head, "utf8");
      if (!/^ref:\s*refs\//.test(text) && !/^[0-9a-fA-F]{40}/.test(text)) return false;
    }
    // objects/ itself, not $GIT_OBJECT_DIRECTORY: FsObjectStore reads only it.
    return fs.statSync(path.join(commonDir, "objects")).isDirectory() && fs.existsSync(path.join(commonDir, "refs"));
  } catch {
    return false;
  }
}

/**
 * What `root/.git` is:
 * - `absent`: no `.git` at all;
 * - `stray`: a `.git` directory git does not treat as a repository that is
 *   empty or holds only `info/`, `hooks/` and `description` (what tools leave
 *   behind). Git's discovery walks past it, and so does brainz; migrate
 *   completes one in the vault root;
 * - `repo`: a repository git recognises ({@link isGitDir});
 * - `damaged`: anything else (repository data such as objects/, refs/,
 *   HEAD, config or index without a whole repository; a gitfile that names no
 *   git dir). Not a repository, but not safe to ignore or to
 *   `git init` over either: callers refuse it, naming `reason`.
 */
export type GitDirState =
  | { state: "absent" }
  | { state: "stray" }
  | { state: "repo"; dirs: GitDirs }
  | { state: "damaged"; dotGit: string; reason: string };

/** What a `.git` may hold and still be stray: nothing a repository's state lives in. */
const STRAY_ENTRIES = new Set(["info", "hooks", "description"]);

export function inspectGitDir(root: string): GitDirState {
  const dotGit = path.join(root, ".git");
  let st: fs.Stats;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return { state: "absent" };
  }
  let gitDir = dotGit;
  if (st.isFile()) {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
    if (!m) return { state: "damaged", dotGit, reason: "the .git file has no gitdir: line" };
    gitDir = path.resolve(root, m[1].trim());
    if (!fs.existsSync(gitDir)) return { state: "damaged", dotGit, reason: `the .git file points to ${gitDir}, which does not exist` };
  } else if (!st.isDirectory()) {
    return { state: "damaged", dotGit, reason: ".git is neither a directory nor a gitdir file" };
  }
  let commonDir = gitDir;
  try {
    commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim());
  } catch {
    /* not a linked worktree */
  }
  const dirs = { gitDir, commonDir };
  if (isGitDir(dirs)) return { state: "repo", dirs };
  if (gitDir === dotGit) {
    const data = fs.readdirSync(dotGit).filter((e) => !STRAY_ENTRIES.has(e)).sort();
    if (data.length === 0) return { state: "stray" };
    return { state: "damaged", dotGit, reason: `it holds ${data.join(", ")} but is not a whole repository (a valid HEAD, objects/ and refs/)` };
  }
  return { state: "damaged", dotGit, reason: `its git dir ${gitDir} has no valid HEAD, objects/ and refs/` };
}

/** The error that refuses a damaged `.git` ({@link inspectGitDir}). */
export function damagedGitError(s: { dotGit: string; reason: string }): Error {
  return new Error(
    `${s.dotGit} is a damaged git repository: ${s.reason}. brainz won't treat it as absent or initialise over it; repair it (git fsck, restore HEAD) or move it away`,
  );
}

/**
 * The git dirs of the repository whose working tree root is `root`, or null
 * when `root/.git` is absent or is not a repository git would recognise
 * (stray or damaged: {@link inspectGitDir}).
 */
export function findGitDirs(root: string): GitDirs | null {
  const s = inspectGitDir(root);
  return s.state === "repo" ? s.dirs : null;
}

/**
 * The nearest ancestor of `dir` (excluding `dir` itself) that is a git
 * working tree root, or null. Like git's discovery it walks past a stray
 * `.git` and stops at GIT_CEILING_DIRECTORIES. A damaged `.git` on the way
 * ({@link inspectGitDir}) throws: it may be the repository the vault is in.
 */
export function enclosingRepo(dir: string): string | null {
  // Like git, never look into or above a GIT_CEILING_DIRECTORIES entry.
  const ceilings = new Set(
    (process.env.GIT_CEILING_DIRECTORIES ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .flatMap((d) => {
        const abs = path.resolve(d);
        try {
          return [abs, fs.realpathSync(abs)];
        } catch {
          return [abs];
        }
      }),
  );
  let start = path.resolve(dir);
  try {
    start = fs.realpathSync(start);
  } catch {
    /* not created yet: walk it as given */
  }
  let cur = path.dirname(start);
  for (;;) {
    if (ceilings.has(cur)) return null;
    const s = inspectGitDir(cur);
    if (s.state === "repo") return cur;
    if (s.state === "damaged") throw damagedGitError(s);
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

let warnedNoGit = false;

/**
 * The paths among `rels` (slash-separated, relative to the repository root)
 * that git ignores, by git's own rules (nested .gitignore files,
 * .git/info/exclude, core.excludesFile): `git check-ignore` against the
 * repository at `dirs`. Tracked paths are never reported. Without a git
 * binary nothing is reported (a warning, once).
 */
export function ignoredPaths(root: string, dirs: GitDirs, rels: readonly string[]): Set<string> {
  if (rels.length === 0) return new Set();
  const res = spawnSync("git", ["-c", "core.quotePath=false", "check-ignore", "--stdin", "-z"], {
    cwd: root,
    input: `${rels.join("\0")}\0`,
    env: { ...process.env, GIT_DIR: dirs.gitDir, GIT_WORK_TREE: root, ...(dirs.commonDir !== dirs.gitDir ? { GIT_COMMON_DIR: dirs.commonDir } : {}) },
    maxBuffer: 64 * 1024 * 1024,
  });
  // 0: some ignored, 1: none ignored, anything else: git missing or failed.
  if (res.error || (res.status !== 0 && res.status !== 1)) {
    if (!warnedNoGit) {
      warnedNoGit = true;
      process.stderr.write(
        `brainz: can't run git check-ignore (${res.error?.message ?? res.stderr?.toString().trim()}); .gitignore'd notes are not skipped\n`,
      );
    }
    return new Set();
  }
  return new Set(res.stdout.toString("utf8").split("\0").filter(Boolean));
}

/** Create an empty repository at `root/.git` (like `git init -b <branch>`), or complete a stray one; through no symlink. */
export function initRepo(root: string, branch = "main"): GitDirs {
  const gitDir = path.join(root, ".git");
  const folders = ["objects/info", "objects/pack", "refs/heads", "refs/tags", "info"];
  // All of it checked before the first is created.
  for (const rel of [...folders, "HEAD", "config", "description", "info/exclude"]) assertVaultPath(root, path.join(gitDir, rel));
  for (const d of folders) makeVaultDir(root, path.join(gitDir, d));
  const write = (rel: string, text: string) => {
    try {
      writeVaultFile(root, path.join(gitDir, rel), text, "create");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; // else kept as it is
    }
  };
  write("HEAD", `ref: refs/heads/${branch}\n`);
  write(
    "config",
    "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n",
  );
  write("description", "Brainz vault\n");
  write("info/exclude", "# git ls-files --others --exclude-from=.git/info/exclude\n");
  return { gitDir, commonDir: gitDir };
}

export class GitRepo {
  readonly root: string;
  readonly dirs: GitDirs;
  readonly objects: FsObjectStore;
  readonly refs: FsRefStore;

  constructor(root: string, dirs: GitDirs) {
    this.root = root;
    this.dirs = dirs;
    this.objects = new FsObjectStore(path.join(dirs.commonDir, "objects"));
    this.refs = new FsRefStore(dirs.commonDir);
  }

  static open(root: string): GitRepo | null {
    const dirs = findGitDirs(root);
    return dirs ? new GitRepo(root, dirs) : null;
  }

  /**
   * The git operation in progress in this working tree (a merge or pull with
   * conflicts, a cherry-pick, a revert, a rebase or `git am`), or null. While
   * one is, the files hold git's work in progress.
   */
  operationInProgress(): string | null {
    const has = (name: string) => fs.existsSync(path.join(this.dirs.gitDir, name));
    if (has("MERGE_HEAD")) return "merge";
    if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
    if (has("REVERT_HEAD")) return "revert";
    if (has("rebase-merge") || has("rebase-apply")) return "rebase (or am)";
    return null;
  }

  /** The branch HEAD names (`main` for `ref: refs/heads/main`), or null when detached. */
  headBranch(): string | null {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(this.dirs.gitDir, "HEAD"), "utf8").trim();
    } catch {
      return null;
    }
    const m = /^ref: refs\/heads\/(.+)$/.exec(raw);
    return m ? m[1] : null;
  }

  /**
   * Run `fn` holding `.git/index.lock`, with the parsed index (null when it is
   * missing or a shape we don't rewrite). Writes `fn`'s returned index back.
   * Returns false when the lock could not be taken (a git command holds it).
   */
  withIndex(fn: (index: GitIndex | null) => GitIndex | null, waitMs = 2_000): boolean {
    const indexPath = path.join(this.dirs.gitDir, "index");
    const lockPath = `${indexPath}.lock`;
    const fd = acquireLock(lockPath, waitMs);
    if (fd === null) return false;
    let renamed = false;
    try {
      let current: GitIndex | null;
      try {
        current = parseIndex(fs.readFileSync(indexPath));
      } catch {
        current = fs.existsSync(indexPath) ? null : { version: 2, entries: [] };
      }
      const next = fn(current);
      if (next) {
        fs.writeSync(fd, serializeIndex(next));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.renameSync(lockPath, indexPath);
        renamed = true;
      }
      return true;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
      if (!renamed) fs.rmSync(lockPath, { force: true });
    }
  }

  /**
   * Point index entries at the branch's blobs (or drop them, sha null). With
   * `resolve`, the entry's new blob is decided under the index lock from the
   * one it holds now (null = no entry). An entry whose file holds something
   * else (a pending hand edit, a deleted file) gets no stat data, so git
   * compares the content and reports an ordinary unstaged change.
   */
  stageWorktree(changes: readonly StageChange[]): boolean {
    if (changes.length === 0) return true;
    let unreadable = false;
    const locked = this.withIndex((index) => {
      if (!index) {
        // A format we don't rewrite (index v4, split, sparse): nothing is
        // staged, so the caller keeps these paths to stage later.
        unreadable = true;
        return null;
      }
      const byPath = new Map(index.entries.filter((e) => e.stage === 0).map((e) => [e.path, e]));
      const conflicted = new Set(index.entries.filter((e) => e.stage !== 0).map((e) => e.path));
      let dirty = false;
      for (const c of changes) {
        if (conflicted.has(c.path)) continue;
        const prev = byPath.get(c.path);
        const current = stagedSha(prev);
        const sha = c.resolve ? c.resolve(current) : c.sha;
        if (sha === null) {
          if (current !== null) dirty = byPath.delete(c.path);
          continue;
        }
        // The tree's mode (an executable stays 100755), else the entry's own.
        const mode = c.mode && sha === c.sha ? Number.parseInt(c.mode, 8) : (prev?.stat[6] ?? 0o100644);
        const stat = cleanStat(this.root, path.join(this.root, c.path), sha, mode);
        if (stat === null && sha === current) continue;
        const extended = (prev?.extended ?? 0) & ~INTENT_TO_ADD;
        byPath.set(c.path, {
          path: c.path,
          stat: stat ?? [0, 0, 0, 0, 0, 0, mode, 0, 0, 0],
          sha,
          stage: 0,
          assumeValid: false,
          ...(extended !== 0 ? { extended } : {}),
        });
        dirty = true;
      }
      if (!dirty) return null;
      return {
        version: index.version,
        entries: [...byPath.values(), ...index.entries.filter((e) => e.stage !== 0)],
      };
    });
    if (unreadable) {
      process.stderr.write(
        `brainz: ${path.join(this.dirs.gitDir, "index")} uses a format brainz can't update (index v4, split or sparse); brainz's writes are not staged. Run \`git update-index --index-version 2\` (and turn off core.splitIndex / sparse index).\n`,
      );
    }
    return locked && !unreadable;
  }

  close(): void {
    this.objects.close();
  }
}

/** One path for `stageWorktree`: the branch's blob, and optionally how to treat what the index holds. */
export interface StageChange {
  path: string;
  sha: string | null;
  mode?: string | null;
  resolve?: (current: string | null) => string | null;
}

/** Index v3 flag of `git add -N`: the path is announced, its content is not staged. */
const INTENT_TO_ADD = 0x2000;

/** The blob an index entry stages, or null when it stages none (absent, or `git add -N`). */
export function stagedSha(entry: IndexEntry | undefined): string | null {
  return entry && !((entry.extended ?? 0) & INTENT_TO_ADD) ? entry.sha : null;
}

/** The file's stat fields when it holds exactly `sha`, else null. Stat first: a later write then never looks clean. */
function cleanStat(root: string, file: string, sha: string, mode: number): number[] | null {
  try {
    const stat = statFields(file, mode);
    return blobSha(readVaultBytes(root, file)) === sha ? stat : null;
  } catch {
    return null;
  }
}
