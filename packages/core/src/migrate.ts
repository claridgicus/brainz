/**
 * `brainz migrate`: put a folder vault on git (SPEC.md "Git-backed vaults",
 * spec-git-native-datamodel section 9, local half).
 *
 *   1. `git init` the vault directory (unless it already is a repository's root);
 *   2. replay `history/task-events.jsonl` as an orphan chain of history
 *      commits, one per task event group (author = who, date = when): each
 *      carries its events verbatim in the message, and rewrites only that
 *      task's frontmatter, so `git log -p` shows the task's life;
 *   3. one import commit on top: every note as-is (no re-layout), the config
 *      with `"store": "git"`, and a `.gitignore` for the derived dirs. Its
 *      first parent is the history chain, its second the repository's
 *      previous head, if any;
 *   4. remove the JSONL, write `.git/index`, and reopen the vault on git.
 *
 * A vault inside another repository needs `standalone` (its own nested
 * repository); embedded mode (committing into the enclosing repository) is
 * a later phase.
 */

import {
  brainzTrailers,
  canonicalNote,
  encodeCommit,
  formatCommitMessage,
  diffTrees,
  listFiles,
  parseTrailers,
  readCommit,
  signatureAt,
  sortTaskEvents,
  textBlob,
  updateTree,
  type BrainzOp,
  type PathChange,
  type TaskEvent,
} from "@brainz/engine";
import * as fs from "node:fs";
import * as path from "node:path";
import { blobSha } from "./git/fs-objects.js";
import { parseIndex, statFields } from "./git/index-file.js";
import { GitRepo, damagedGitError, enclosingRepo, ignoredPaths, initRepo, inspectGitDir } from "./git/repo.js";
import { openMetaDb, stateSet } from "./meta-db.js";
import { assertVaultDb, assertVaultPath, readVaultBytes, readVaultText, removeVaultFile, writeVaultFile } from "./vault-fs.js";
import { Vault, fileBirth, isNodePath } from "./vault.js";

export interface MigrateOptions {
  /** Give a vault that sits inside another repository its own repository. */
  standalone?: boolean;
  /** Commit into the enclosing repository instead (not supported yet). */
  embedded?: boolean;
}

export interface MigrateResult {
  status: "migrated" | "already";
  dir: string;
  branch: string;
  /** The import commit (the branch head after migrating). */
  commit: string | null;
  /** History commits replayed from history/task-events.jsonl. */
  historyCommits: number;
  /** Legacy task events those commits carry. */
  events: number;
  concepts: number;
  edges: number;
}

const HISTORY_FILE = path.join("history", "task-events.jsonl");
const UNMIGRATED_FILE = path.join("history", "task-events.unmigrated.jsonl");
const IGNORED = [".brainz/", ".dreams/"];

const OP_OF: Record<string, BrainzOp> = {
  created: "create",
  taken: "take",
  done: "complete",
  deleted: "delete",
};

function scanNodes(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.isFile() && isNodePath(rel)) out.push(rel);
    }
  };
  walk(root, "");
  return out.sort();
}

/** One task's frontmatter after a legacy event (the replay keeps only lifecycle fields). */
function applyEvent(fm: Record<string, unknown> | undefined, e: TaskEvent, title: string): Record<string, unknown> | null {
  if (e.kind === "deleted") return null;
  const next: Record<string, unknown> = fm
    ? { ...fm }
    : { id: e.task, title, type: "task", status: "active", task_status: "open", createdAt: e.at };
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  switch (e.kind) {
    case "created":
      next.task_status ??= "open";
      next.createdAt ??= e.at;
      break;
    case "taken":
      next.task_status = "taken";
      if (e.by) next.taken_by = e.by;
      next.taken_at = e.at;
      break;
    case "released":
      next.task_status = "open";
      delete next.taken_by;
      delete next.taken_at;
      break;
    case "done":
      next.task_status = "done";
      next.done_at = e.at;
      if (e.by) next.taken_by = e.by;
      break;
    case "reopened":
      next.task_status = "open";
      delete next.done_at;
      break;
    case "scope_added":
    case "scope_removed": {
      if (!e.scope) break;
      const add = e.kind === "scope_added";
      if (e.scope.startsWith("tag:")) {
        const tag = e.scope.slice(4);
        const tags = list(next.tags).filter((t) => t !== tag);
        if (add) tags.push(tag);
        if (tags.length > 0) next.tags = tags;
        else delete next.tags;
      } else {
        const relations = { ...((next.relations as Record<string, unknown>) ?? {}) };
        const partOf = list(relations.part_of).filter((t) => t !== e.scope);
        if (add) partOf.push(e.scope);
        if (partOf.length > 0) relations.part_of = partOf;
        else delete relations.part_of;
        if (Object.keys(relations).length > 0) next.relations = relations;
        else delete next.relations;
      }
      break;
    }
    case "estimated":
      if (e.points === null || e.points === undefined) delete next.estimate;
      else next.estimate = e.points;
      break;
  }
  return next;
}

/** Put the folder vault at `dir` on git. Idempotent: an already migrated vault answers `already`. */
export async function migrateVault(dir: string, opts: MigrateOptions = {}): Promise<MigrateResult> {
  // The real path, as Vault.open uses: paths are computed relative to it.
  const abs = fs.realpathSync(path.resolve(dir));
  const configPath = path.join(abs, "brainz.config.json");
  assertVaultPath(abs, configPath);
  // Looked at before it is followed: it may lead to another repository.
  assertVaultPath(abs, path.join(abs, ".git"));
  let config: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) config = JSON.parse(readVaultText(abs, configPath)) as Record<string, unknown>;
  // A damaged .git (repository data without a valid HEAD) is refused before
  // anything changes: initialising over it could lose what it still holds.
  const own = inspectGitDir(abs);
  if (own.state === "damaged") throw damagedGitError(own);
  const ownDirs = own.state === "repo" ? own.dirs : null;
  if (config.store === "git" && ownDirs) {
    const vault = await Vault.open(abs);
    try {
      const stats = vault.stats();
      return {
        status: "already",
        dir: abs,
        branch: vault.branch ?? "main",
        commit: vault.rev,
        historyCommits: 0,
        events: 0,
        concepts: stats.concepts,
        edges: stats.edges,
      };
    } finally {
      vault.close();
    }
  }
  // What the migration reads and rewrites besides the notes: refused before
  // anything changes when a symlink leads to it, so nothing is half migrated.
  for (const rel of [".gitignore", ".brainz", HISTORY_FILE, UNMIGRATED_FILE]) assertVaultPath(abs, path.join(abs, rel));
  for (const db of ["index.db", "meta.db"]) assertVaultDb(abs, path.join(abs, ".brainz", db));
  if (opts.embedded) {
    throw new Error(
      "embedded vaults (committing into the enclosing repository) are not supported yet; use --standalone to give the vault its own repository",
    );
  }
  const outer = ownDirs ? null : enclosingRepo(abs);
  if (outer && !opts.standalone) {
    throw new Error(
      `${abs} is inside the git repository at ${outer}: pass --standalone to give the vault its own repository there (embedded mode is not supported yet)`,
    );
  }

  // Read the folder vault as it is (concepts and its task history).
  const legacy = await Vault.open(abs);
  let events: TaskEvent[];
  let rawHistory = "";
  const titles = new Map<string, string>();
  const paths = new Map<string, string>();
  // Task notes without `createdAt` are dated by their file's birth time in a
  // folder vault. Commits don't keep that, so the import commit records it.
  const births = new Map<string, string>();
  try {
    events = sortTaskEvents(legacy.taskEvents()).filter((e) => !Number.isNaN(Date.parse(e.at)));
    rawHistory = fs.existsSync(path.join(abs, HISTORY_FILE)) ? readVaultText(abs, path.join(abs, HISTORY_FILE)) : "";
    for (const m of legacy.listConcepts()) {
      titles.set(m.id, m.title);
      paths.set(m.id, path.relative(legacy.dir, m.filePath).split(path.sep).join("/"));
      const born = m.type === "task" && !m.createdAt ? fileBirth(m.filePath) : undefined;
      if (born !== undefined) births.set(m.id, born);
    }
  } finally {
    legacy.close();
  }

  // An existing repository's index we can't rewrite faithfully (version 4,
  // a split index, sparse directories) is refused before anything changes:
  // rewriting it would drop the user's staged work.
  if (ownDirs) {
    if (new GitRepo(abs, ownDirs).headBranch() === null) {
      throw new Error(`${abs}: HEAD is detached; check out the branch the vault should write (git switch <branch>), then brainz migrate again`);
    }
    const indexPath = path.join(ownDirs.gitDir, "index");
    const parsed = fs.existsSync(indexPath) ? parseIndex(fs.readFileSync(indexPath)) : undefined;
    if (parsed?.entries.some((e) => e.stage !== 0)) {
      throw new Error(`${abs} has an unfinished merge (conflicted index entries): finish or abort it, then brainz migrate again`);
    }
    if (parsed === null) {
      throw new Error(
        `${indexPath} uses a format brainz can't update safely (index version 4, a split index or sparse directories): run \`git update-index --index-version 2\` (and \`git config feature.manyFiles false\` / \`git config core.splitIndex false\`), then brainz migrate again`,
      );
    }
  }
  const dirs = ownDirs ?? initRepo(abs);
  const repo = new GitRepo(abs, dirs);
  try {
    const branch = repo.headBranch() ?? "main";
    const objects = repo.objects;
    const previousHead = repo.refs.readSync(branch);
    // A migration that crashed after its import commit landed: finish it
    // rather than import (and replay the history) a second time.
    const resumed =
      previousHead !== null && parseTrailers((await readCommit(objects, previousHead)).message).some(([k]) => k === "Brainz-Import");

    // 1. The legacy history as an orphan chain, one commit per (task, instant).
    let historyTip: string | null = null;
    let historyTree: string | null = null;
    let historyCommits = 0;
    const state = new Map<string, Record<string, unknown> | null>();
    const replayed = new Set<string>();
    for (let i = 0; i < (resumed ? 0 : events.length); ) {
      const first = events[i];
      let j = i + 1;
      while (j < events.length && events[j].task === first.task && events[j].at === first.at) j++;
      const group = events.slice(i, j);
      i = j;
      const id = first.task;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) continue;
      for (const e of group) replayed.add(JSON.stringify(e));
      let fm = state.get(id) ?? undefined;
      for (const e of group) fm = applyEvent(fm ?? undefined, e, titles.get(id) ?? id) ?? undefined;
      const next = fm ?? null;
      state.set(id, next);
      const file = paths.get(id) ?? `concepts/${id}.md`;
      const changes: PathChange[] = [
        { path: file, sha: next ? objects.writeSync(textBlob(canonicalNote(next, ""))) : null },
      ];
      historyTree = await updateTree(objects, historyTree, changes);
      const by = (group.find((e) => e.by)?.by ?? "brainz").replace(/[\s<>]+/g, " ").trim() || "brainz";
      const sig = signatureAt(by, "brainz@localhost", new Date(first.at));
      const kinds = group.map((e) => e.kind).join(", ");
      const message = formatCommitMessage(
        `History: ${kinds} ${id}`,
        [...brainzTrailers({ actor: by, op: OP_OF[first.kind] ?? "edit", nodes: [id] }), ["Brainz-History", "legacy"]],
        group.map((e) => JSON.stringify(e)).join("\n"),
      );
      historyTip = objects.writeSync(
        encodeCommit({ tree: historyTree, parents: historyTip ? [historyTip] : [], author: sig, committer: sig, message }),
      );
      historyCommits++;
    }

    // 2. The import commit: every note as-is, the config marked, the derived dirs ignored.
    config = { ...config, name: typeof config.name === "string" && config.name ? config.name : path.basename(abs) };
    if (config.embedding === undefined) config.embedding = { provider: "cloudflare" };
    config.store = "git";
    config.branch = branch;
    const configText = `${JSON.stringify(config, null, 2)}\n`;
    const gitignorePath = path.join(abs, ".gitignore");
    const ignoreLines = fs.existsSync(gitignorePath) ? readVaultText(abs, gitignorePath) : "";
    const missing = IGNORED.filter((l) => !ignoreLines.split(/\r?\n/).includes(l));
    const gitignore = missing.length > 0 ? `${ignoreLines}${ignoreLines && !ignoreLines.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n` : ignoreLines;

    const files = new Map<string, Buffer>();
    // Notes git ignores (.gitignore, info/exclude, core.excludesFile) stay out of the import.
    const candidates = scanNodes(abs);
    const ignored = ignoredPaths(abs, dirs, candidates);
    for (const rel of candidates) {
      if (!ignored.has(rel)) files.set(rel, readVaultBytes(abs, path.join(abs, ...rel.split("/"))));
    }
    files.set("brainz.config.json", Buffer.from(configText));
    files.set(".gitignore", Buffer.from(gitignore));
    const baseTree = previousHead ? (await readCommit(objects, previousHead)).tree : null;
    const changes: PathChange[] = [...files].map(([rel, bytes]) => ({
      path: rel,
      sha: objects.writeSync({ type: "blob", data: new Uint8Array(bytes) }),
    }));
    changes.push({ path: "history/task-events.jsonl", sha: null });
    const importTree = await updateTree(objects, baseTree, changes);
    const sig = signatureAt("brainz migrate", "brainz@localhost", new Date());
    const parents = [historyTip, previousHead].filter((p): p is string => p !== null);
    // History lines the replay could not use (a bad time or task id, a torn
    // line) are kept verbatim in the import commit, so nothing is dropped.
    const unreplayed = rawHistory
      .split("\n")
      .filter((line) => line.trim())
      .filter((line) => {
        try {
          return !replayed.has(JSON.stringify(JSON.parse(line)));
        } catch {
          return true;
        }
      });
    // Only for notes the import carries (never the id of an ignored one).
    const birthLines = [...births]
      .filter(([id]) => files.has(paths.get(id)!))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([task, at]) => JSON.stringify({ at, task, kind: "created", backfilled: true }));
    const message = formatCommitMessage(
      "Import the vault into git",
      [...brainzTrailers({ actor: "brainz migrate", op: "edit", nodes: [] }), ["Brainz-Import", "legacy"]],
      [
        historyCommits > 0
          ? `Notes imported as they were. ${historyCommits} history commit(s) replay history/task-events.jsonl (${events.length} event(s)).`
          : "Notes imported as they were.",
        ...(unreplayed.length > 0
          ? [`Lines of history/task-events.jsonl not replayed (kept verbatim):\n${unreplayed.map((l) => `> ${l}`).join("\n")}`]
          : []),
        ...(birthLines.length > 0
          ? [`Task notes without createdAt, dated by their files:\n${birthLines.join("\n")}`]
          : []),
      ].join("\n\n"),
    );
    let importSha: string;
    let unmigrated: string[] = [];
    if (resumed) {
      // Task events the folder vault logged after the import landed (it kept
      // opening as a folder vault until the config was marked) are not
      // replayed into history: they stay, verbatim, in an untracked
      // history/task-events.unmigrated.jsonl, so nothing is lost or doubled
      // (the notes they changed are committed as hand edits).
      const logged = new Set<string>();
      let walk: string | null = (await readCommit(objects, previousHead!)).parents[0] ?? null;
      while (walk) {
        const c = await readCommit(objects, walk);
        if (!parseTrailers(c.message).some(([k]) => k === "Brainz-History")) break;
        for (const line of c.message.split("\n")) if (line.startsWith("{")) logged.add(line);
        walk = c.parents[0] ?? null;
      }
      unmigrated = events.map((e) => JSON.stringify(e)).filter((line) => !logged.has(line));
      importSha = previousHead!;
    } else {
      importSha = objects.writeSync(encodeCommit({ tree: importTree, parents, author: sig, committer: sig, message }));
      const cas = repo.refs.casSync(branch, previousHead, importSha, {
        name: sig.name,
        email: sig.email,
        message: "brainz migrate: import the vault",
      });
      if (!cas.ok) throw new Error(`the ${branch} branch moved while the vault was migrated; run brainz migrate again`);
    }

    // 3. The working tree matches the import: .gitignore, no JSONL, the index,
    // and the config last: "store": "git" marks a migration that finished,
    // so a run interrupted before it resumes (above) instead of stopping short.
    writeVaultFile(abs, gitignorePath, gitignore);
    // Index entries change only for the paths the import changed against the
    // tree the index was based on (the repository's previous head, if any):
    // everything else the index holds (staged hunks, a `git rm --cached`) is kept.
    const importCommit = await readCommit(objects, importSha);
    let priorTree: string | null = null;
    for (const parent of importCommit.parents) {
      const c = await readCommit(objects, parent);
      if (!parseTrailers(c.message).some(([k]) => k === "Brainz-History")) {
        priorTree = c.tree;
        break;
      }
    }
    const changedPaths = new Set((await diffTrees(objects, priorTree, importCommit.tree)).map((c) => c.path));
    const tracked = (await listFiles(objects, importCommit.tree)).filter((f) => changedPaths.has(f.path));
    const trackedPaths = changedPaths;
    const indexed = repo.withIndex((current) => {
      if (current === null) throw new Error(`${path.join(dirs.gitDir, "index")} changed to a format brainz can't update; run brainz migrate again`);
      return {
      version: current?.version ?? 2,
      entries: [
        ...(current?.entries ?? []).filter(
          (e) => e.path !== "history/task-events.jsonl" && !trackedPaths.has(e.path),
        ),
        ...tracked.map((f) => {
        const file = path.join(abs, ...f.path.split("/"));
        let stat = [0, 0, 0, 0, 0, 0, Number.parseInt(f.mode, 8), 0, 0, 0];
        try {
          if (blobSha(readVaultBytes(abs, file)) === f.sha) stat = statFields(file, Number.parseInt(f.mode, 8));
        } catch {
          /* tracked but not on disk: git compares the content */
        }
        return { path: f.path, stat, sha: f.sha, stage: 0, assumeValid: false };
      }),
      ],
    };
    });
    if (!indexed) {
      throw new Error(
        `git holds ${path.join(dirs.gitDir, "index.lock")} (a git command is running): the import commit is in, but .git/index is not updated yet. Run brainz migrate again when git is done.`,
      );
    }
    fs.mkdirSync(path.join(abs, ".brainz"), { recursive: true });
    const meta = openMetaDb(path.join(abs, ".brainz", "meta.db"));
    try {
      stateSet(meta, "store_state", "worktree_commit", importSha);
      // Side metadata a folder vault kept in its index moves to meta.db, so
      // decision acks and access marks survive the switch.
      const indexDb = path.join(abs, ".brainz", "index.db");
      if (fs.existsSync(indexDb)) {
        meta.prepare("ATTACH DATABASE ? AS legacy").run(indexDb);
        try {
          for (const table of ["concept_access", "decision_ack"]) {
            const has = meta.prepare("SELECT 1 FROM legacy.sqlite_master WHERE type = 'table' AND name = ?").get(table);
            if (has) meta.exec(`INSERT OR IGNORE INTO main.${table} SELECT * FROM legacy.${table}`);
          }
        } finally {
          meta.exec("DETACH DATABASE legacy");
        }
      }
    } finally {
      meta.close();
    }
    writeVaultFile(abs, configPath, configText);
    // Only now that the vault opens on git: nothing writes the JSONL anymore.
    if (unmigrated.length > 0) {
      writeVaultFile(abs, path.join(abs, UNMIGRATED_FILE), `${unmigrated.join("\n")}\n`);
    }
    removeVaultFile(abs, path.join(abs, HISTORY_FILE));
    try {
      fs.rmdirSync(path.join(abs, "history"));
    } catch {
      /* not empty, or absent */
    }

    const vault = await Vault.open(abs);
    try {
      const stats = vault.stats();
      return {
        status: "migrated",
        dir: abs,
        branch,
        commit: vault.rev,
        historyCommits,
        events: events.length,
        concepts: stats.concepts,
        edges: stats.edges,
      };
    } finally {
      vault.close();
    }
  } finally {
    repo.close();
  }
}
