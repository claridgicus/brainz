/**
 * Git-backed local vaults (SPEC.md "Vault format"): `brainz migrate`, every
 * write a commit, the index and the task feed derived from commits, lanes
 * split between commits and side metadata, baseCommit merges, hand edits
 * committed, and a rebuild from history that keeps cursors valid.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import matter from "gray-matter";
import { afterEach, describe, expect, it } from "vitest";
import { MergeConflictError, Vault, enclosingRepo, findGitDirs, inspectGitDir, migrateVault } from "../src/index.js";

// These tests make git vaults under the temp dir. When TMPDIR sits inside a
// git checkout, that checkout must not count as their enclosing repository
// (brainz and git both honour the ceiling).
process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const DEMO = fileURLToPath(new URL("../../../examples/demo-vault", import.meta.url));

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmp(): string {
  // The real path: a git vault opens by its real path (macOS's /var is a symlink).
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-gitvault-")));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@h", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@h" },
  }).trim();
}

async function open(dir: string): Promise<Vault> {
  const v = await Vault.open(dir);
  cleanups.push(() => v.close());
  return v;
}

/** A fresh folder vault with embeddings off, migrated to git. */
async function gitVault(): Promise<{ dir: string; vault: Vault }> {
  const dir = tmp();
  writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  mkdirSync(path.join(dir, "concepts"));
  await migrateVault(dir);
  return { dir, vault: await open(dir) };
}

describe("brainz migrate", () => {
  it("puts the demo vault on git with the same graph (13 concepts, 54 edges)", async () => {
    const dir = tmp();
    cpSync(DEMO, dir, { recursive: true });
    rmSync(path.join(dir, ".brainz"), { recursive: true, force: true });
    const r = await migrateVault(dir);
    expect(r.status).toBe("migrated");
    expect(r.concepts).toBe(13);
    expect(r.edges).toBe(54);
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(JSON.parse(readFileSync(path.join(dir, "brainz.config.json"), "utf8")).store).toBe("git");
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toContain(".brainz/");
    const vault = await open(dir);
    expect(vault.isGit).toBe(true);
    expect(vault.stats().concepts).toBe(13);
    expect(vault.edges()).toHaveLength(54);
    // Idempotent.
    expect((await migrateVault(dir)).status).toBe("already");
    if (!hasGit) return;
    git(dir, "fsck", "--strict");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Import the vault into git");
  });

  it("replays history/task-events.jsonl as history commits, so burndown keeps it", async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    const legacy = await Vault.open(dir);
    await legacy.upsertConcept({ id: "t1", title: "T1", body: "do it", type: "task", taskStatus: "open" });
    await legacy.upsertConcept({ id: "t1", title: "T1", body: "do it", type: "task", taskStatus: "taken", takenBy: "w", takenAt: new Date().toISOString() });
    const before = legacy.taskEvents();
    legacy.close();
    expect(before.map((e) => e.kind)).toEqual(expect.arrayContaining(["created", "taken"]));

    const r = await migrateVault(dir);
    expect(r.events).toBe(before.length);
    expect(r.historyCommits).toBeGreaterThan(0);
    expect(existsSync(path.join(dir, "history", "task-events.jsonl"))).toBe(false);
    const vault = await open(dir);
    const after = vault.taskEvents();
    for (const e of before) expect(after).toContainEqual(e);
    expect(vault.getConcept("t1")?.taskStatus).toBe("taken");
  });

  it("refuses a vault inside another repository unless standalone", async () => {
    if (!hasGit) return;
    const outer = tmp();
    git(outer, "init", "-q");
    const dir = path.join(outer, "vault");
    mkdirSync(path.join(dir, "concepts"), { recursive: true });
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "v", embedding: { provider: "none" } }));
    await expect(migrateVault(dir)).rejects.toThrow(/--standalone/);
    await expect(migrateVault(dir, { embedded: true })).rejects.toThrow(/not supported yet/);
    const r = await migrateVault(dir, { standalone: true });
    expect(r.status).toBe("migrated");
    expect(existsSync(path.join(dir, ".git"))).toBe(true);
  });

  // A stray .git (no repository data, e.g. only info/) is walked past like
  // git does; a damaged one (objects/refs but no valid HEAD) is refused with
  // its path, and nothing on disk changes.
  const folderVault = (dir: string) => {
    mkdirSync(path.join(dir, "concepts"), { recursive: true });
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "v", embedding: { provider: "none" } }));
  };
  const damageGit = (root: string) => {
    mkdirSync(path.join(root, ".git", "objects", "ab"), { recursive: true });
    mkdirSync(path.join(root, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(path.join(root, ".git", "objects", "ab", "cdef"), "blob");
    writeFileSync(path.join(root, ".git", "refs", "heads", "main"), `${"1".repeat(40)}\n`);
  };
  const snapshot = (root: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          out[`${path.relative(root, p)}/`] = "";
          walk(p);
        } else out[path.relative(root, p)] = readFileSync(p, "utf8");
      }
    };
    walk(root);
    return out;
  };

  it("walks past a stray .git above the vault, like git does", async () => {
    const outer = tmp();
    mkdirSync(path.join(outer, ".git", "info"), { recursive: true });
    const dir = path.join(outer, "vault");
    folderVault(dir);
    expect(inspectGitDir(outer)).toEqual({ state: "stray" });
    expect(enclosingRepo(dir)).toBeNull();
    const r = await migrateVault(dir);
    expect(r.status).toBe("migrated");
    expect(findGitDirs(dir)).not.toBeNull();
    if (hasGit) expect(git(dir, "rev-parse", "--show-toplevel").trim()).toBe(realpathSync(dir));
  });

  it("completes a vault's own stray .git on migrate", async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
    folderVault(dir);
    expect(findGitDirs(dir)).toBeNull();
    const r = await migrateVault(dir);
    expect(r.status).toBe("migrated");
    expect(findGitDirs(dir)).not.toBeNull();
  });

  it("refuses a damaged .git above the vault, naming it, and changes nothing", async () => {
    const outer = tmp();
    damageGit(outer);
    const dir = path.join(outer, "vault");
    folderVault(dir);
    expect(inspectGitDir(outer)).toMatchObject({ state: "damaged", dotGit: path.join(outer, ".git") });
    const before = snapshot(outer);
    await expect(migrateVault(dir)).rejects.toThrow(`${path.join(outer, ".git")} is a damaged git repository`);
    await expect(migrateVault(dir, { standalone: true })).rejects.toThrow(/damaged git repository/);
    expect(snapshot(outer)).toEqual(before);
  });

  it("refuses a vault whose own .git is damaged, naming it, and changes nothing", async () => {
    const dir = tmp();
    folderVault(dir);
    damageGit(dir);
    const before = snapshot(dir);
    await expect(migrateVault(dir)).rejects.toThrow(`${path.join(dir, ".git")} is a damaged git repository`);
    expect(snapshot(dir)).toEqual(before);
    // A git-store vault whose .git got damaged is refused on open too.
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "v", store: "git", embedding: { provider: "none" } }));
    await expect(Vault.open(dir)).rejects.toThrow(/damaged git repository/);
    expect(existsSync(path.join(dir, ".git", "HEAD"))).toBe(false);
  });

  it("refuses a .git holding a lone HEAD or config instead of adopting it", async () => {
    for (const [file, text] of [
      ["HEAD", `${"1".repeat(40)}\n`],
      ["config", "[core]\n\tbare = true\n"],
    ] as const) {
      const dir = tmp();
      folderVault(dir);
      mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
      writeFileSync(path.join(dir, ".git", file), text);
      expect(inspectGitDir(dir)).toMatchObject({ state: "damaged" });
      const before = snapshot(dir);
      await expect(migrateVault(dir)).rejects.toThrow(new RegExp(`damaged git repository: it holds ${file}`));
      expect(snapshot(dir)).toEqual(before);
    }
  });

  it("opens a git-store vault whose .git is only stray with the no-repository error", async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
    mkdirSync(path.join(dir, "concepts"), { recursive: true });
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "v", store: "git", embedding: { provider: "none" } }));
    await expect(Vault.open(dir)).rejects.toThrow(/has no git repository/);
  });

  it("sees a linked worktree (a .git file plus commondir) as a repository", () => {
    if (!hasGit) return;
    const main = tmp();
    git(main, "init", "-q", "-b", "main");
    git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
    const wt = path.join(tmp(), "wt");
    git(main, "worktree", "add", "-q", wt);
    const s = inspectGitDir(wt);
    expect(s.state).toBe("repo");
    if (s.state === "repo") expect(realpathSync(s.dirs.commonDir)).toBe(realpathSync(path.join(main, ".git")));
    expect(enclosingRepo(path.join(wt, "vault"))).toBe(realpathSync(wt));
  });

  it("refuses a .git file that points to a missing git dir", async () => {
    const dir = tmp();
    folderVault(dir);
    writeFileSync(path.join(dir, ".git"), "gitdir: ../nowhere/.git\n");
    await expect(migrateVault(dir)).rejects.toThrow(/points to .*nowhere.*which does not exist/);
    expect(readFileSync(path.join(dir, ".git"), "utf8")).toBe("gitdir: ../nowhere/.git\n");
  });
});

describe("git-backed writes", () => {
  it("makes every write one commit with Brainz trailers and keeps the working tree clean", async () => {
    const { dir, vault } = await gitVault();
    const head0 = vault.rev;
    const saved = await vault.upsertConcept({ id: "auth", title: "Auth", body: "Sessions [[jwt]].", type: "feature" });
    expect(saved.filePath).toBe(path.join(dir, "feature", "auth.md"));
    expect(vault.rev).not.toBe(head0);
    expect(readFileSync(saved.filePath, "utf8")).toContain("Sessions [[jwt]].");
    await vault.link("auth", "sessions", "depends_on");
    await vault.deleteConcept("auth");
    expect(existsSync(saved.filePath)).toBe(false);
    if (!hasGit) return;
    expect(git(dir, "log", "--format=%s", "-3")).toBe("Delete auth\nLink auth depends_on sessions\nCreate auth");
    expect(git(dir, "log", "-1", "--format=%B")).toContain("Brainz-Op: delete\nBrainz-Node: auth");
    expect(git(dir, "status", "--porcelain")).toBe("");
    git(dir, "fsck", "--strict");
  });

  it("sees commits made by other writers (a human's git commit) on refresh", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "one", type: "concept" });
    writeFileSync(path.join(dir, "concept", "a.md"), "---\nid: a\ntitle: A edited\n---\n\ntwo\n");
    git(dir, "commit", "-q", "-am", "edit a by hand");
    await vault.refresh();
    expect(vault.getConcept("a")?.title).toBe("A edited");
  });

  it("commits hand edits on reindex, merging with a write that landed meanwhile", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "n", title: "N", body: "line one\nline two\nline three\n", type: "concept" });
    const file = path.join(dir, "concept", "n.md");
    // Another process (simulated: a second Vault, already open)…
    const other = await open(dir);
    // …appends at the end while a human edits the first line by hand.
    writeFileSync(file, readFileSync(file, "utf8").replace("line one", "line ONE"));
    await other.upsertConcept({ id: "n", title: "N", body: "line one\nline two\nline three\nline four\n", type: "concept" });
    await vault.reindex();
    const body = vault.getConcept("n")!.body;
    expect(body).toContain("line ONE");
    expect(body).toContain("line four");
    if (hasGit) expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it.each([true, false])("a note with JavaScript frontmatter never runs and blocks nothing else (git: %s)", async (inGit) => {
    const proof = globalThis as { __vaultRan?: boolean };
    delete proof.__vaultRan;
    const js = (id: string) => `---js\n{ id: (globalThis.__vaultRan = true, "${id}"), title: "x" }\n---\n\nbody\n`;
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    writeFileSync(path.join(dir, "concepts", "a-evil.md"), js("evil"));
    writeFileSync(path.join(dir, "concepts", "good.md"), "---\nid: good\ntitle: Good\n---\n\nbody\n");
    writeFileSync(path.join(dir, "concepts", "turns.md"), "---\nid: turns\ntitle: Turns\n---\n\n[[good]]\n");
    if (inGit) await migrateVault(dir);
    const vault = await open(dir);
    expect(vault.listConcepts().map((c) => c.id).sort()).toEqual(["good", "turns"]);

    // An indexed note turns into one by hand: its text stays as the user left it.
    writeFileSync(path.join(dir, "concepts", "turns.md"), js("turns"));
    await vault.reindex();
    await vault.upsertConcept({ id: "good", title: "Good", body: "edited [[turns]]\n", type: "concept" });
    if (inGit) {
      // No note "new" at the base: the lookup reads every note there, the bad ones included.
      await vault.upsertConcept({ id: "new", title: "New", body: "[[good]]\n", type: "concept", baseCommit: vault.rev! });
    }
    await vault.dream();
    expect(vault.getConcept("turns")).toBeNull();
    expect(vault.getConcept("good")!.body).toContain("edited");
    expect(readFileSync(path.join(dir, "concepts", "turns.md"), "utf8")).toBe(js("turns"));
    expect(proof.__vaultRan).toBeUndefined();
  });

  const JSON_NOTE = (id: string) => `---json\n{"id": "${id}"}\n---\n\nkeep me\n`;

  it.each([true, false])("creating a concept never replaces a file whose frontmatter can't be read (git: %s)", async (inGit) => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    const month = new Date().toISOString().slice(0, 7);
    const task = inGit ? `task/${month}/billing.md` : "concepts/billing.md";
    const note = inGit ? "concept/ledger.md" : "concepts/ledger.md";
    for (const [rel, text] of [
      [task, JSON_NOTE("billing")],
      [note, JSON_NOTE("ledger")],
    ]) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    }
    if (inGit) await migrateVault(dir);
    const vault = await open(dir);

    await expect(vault.upsertConcept({ id: "ledger", title: "L", body: "b\n", type: "concept" })).rejects.toThrow(
      /ledger\.md already exists and its frontmatter can't be read/,
    );
    const refused = await vault.createTask({ title: "Billing", body: "new\n" }, { allowOrphan: true });
    expect(refused).toMatchObject({ ok: false, conflict: { conflict: "exists" } });
    const forced = await vault.createTask({ title: "Billing", body: "new\n", force: true }, { allowOrphan: true });
    expect(forced).toMatchObject({ ok: true, task: { id: "billing-2" } });
    expect(readFileSync(path.join(dir, task), "utf8")).toBe(JSON_NOTE("billing"));
    expect(readFileSync(path.join(dir, note), "utf8")).toBe(JSON_NOTE("ledger"));
  });

  it.each([true, false])("a note with broken YAML is never replaced, nor quoted in the refusal (git: %s)", async (inGit) => {
    for (const secret of ["key: value: SECRET-4711", 'title: "SECRET-4711 unclosed']) {
      const broken = `---\nid: held\n${secret}\n---\n\nkeep me\n`;
      const dir = tmp();
      writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
      const rel = inGit ? "concept/held.md" : "concepts/held.md";
      mkdirSync(path.join(dir, "concepts"));
      if (inGit) await migrateVault(dir);
      const refuses = async (vault: Vault): Promise<void> => {
        const err = await vault
          .upsertConcept({ id: "held", title: "Held", body: "new\n", type: "concept" }, { allowOrphan: true })
          .then(() => null, (e: Error) => e);
        expect(err?.message).toMatch(/frontmatter can't be read/);
        expect(err?.message).not.toContain("SECRET");
        // Another create is not its business.
        const task = await vault.createTask({ title: "Held task", body: "new\n" }, { allowOrphan: true });
        expect(task).toMatchObject({ ok: true, task: { id: "held-task" } });
        expect(readFileSync(path.join(dir, rel), "utf8")).toBe(broken);
      };
      // (a) The first command that sees it, then again once the parser has met the text.
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), broken);
      const vault = await open(dir);
      expect(vault.getConcept("held")).toBeNull();
      await refuses(vault);
      // (b) Indexed while it was good, broken since.
      writeFileSync(path.join(dir, rel), "---\nid: held\ntitle: Held\n---\n\nkeep me\n");
      await vault.reindex();
      await vault.deleteConcept("held-task");
      expect(vault.getConcept("held")).not.toBeNull();
      writeFileSync(path.join(dir, rel), broken);
      await vault.reindex();
      await refuses(vault);
    }
  });

  it.each([true, false])("linking from, or merging a report into, a note broken since never quotes it (git: %s)", async (inGit) => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    if (inGit) await migrateVault(dir);
    const vault = await open(dir);
    await vault.upsertConcept({ id: "seed", title: "Seed", body: "s\n", type: "concept" });
    const task = await vault.upsertConcept({ id: "fix-held", title: "Fix held", body: "[[seed]]\n", type: "task" });
    const broken = "---\nid: fix-held\nkey: value: SECRET-4711\n---\n\nkeep me\n";
    const file = path.resolve(dir, task.filePath);
    writeFileSync(file, broken);
    await vault.reindex();
    for (const write of [
      () => vault.link("fix-held", "seed"),
      () => vault.createTask({ title: "Zebra", body: "c\n", duplicateOf: "fix-held" }),
      () => vault.createTask({ title: "Zebra", body: "c\n", duplicateOf: "fix-held", reopen: true }),
    ]) {
      const err = await write().then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/broken YAML at line 3|frontmatter can't be read/);
      expect(err?.message).not.toContain("SECRET");
    }
    expect(readFileSync(file, "utf8")).toBe(broken);
  });

  it.each([true, false])("an index built before the YAML-only rule drops what it no longer accepts (git: %s)", async (inGit) => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    const file = path.join(dir, "concepts", "old.md");
    writeFileSync(file, JSON_NOTE("old"));
    writeFileSync(path.join(dir, "concepts", "good.md"), "---\nid: good\ntitle: Good\n---\n\nbody\n");
    if (inGit) await migrateVault(dir);
    (await Vault.open(dir)).close();
    // The index as the earlier version left it: the note's row, its current hash, the older rules.
    const db = new Database(path.join(dir, ".brainz", "index.db"));
    db.prepare(
      `INSERT INTO concepts (id, title, type, status, file_path, body, hash) VALUES ('old', 'old', 'concept', 'active', ?, 'keep me', ?)`,
    ).run(file, createHash("sha256").update(JSON_NOTE("old")).digest("hex"));
    db.prepare("UPDATE git_state SET value = '2' WHERE key = 'history_rules'").run();
    db.close();
    const vault = await open(dir);
    expect(vault.listConcepts().map((c) => c.id)).toEqual(["good"]);
  });

  it("create_task never replaces a committed note with broken YAML", async () => {
    const { dir, vault } = await gitVault();
    const rel = `task/${new Date().toISOString().slice(0, 7)}/rotate-keys.md`;
    const broken = "---\nid: rotate-keys\ntype: task\ntitle: [broken\n---\n\nkeep me\n";
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), broken);
    await vault.reindex(); // commits it
    if (hasGit) expect(`${git(dir, "show", `HEAD:${rel}`)}\n`).toBe(broken);
    const head = vault.rev;
    expect(await vault.createTask({ title: "Rotate keys", body: "new\n" }, { allowOrphan: true })).toMatchObject({ ok: false });
    expect(vault.rev).toBe(head);
    const forced = await vault.createTask({ title: "Rotate keys", body: "new\n", force: true }, { allowOrphan: true });
    expect(forced).toMatchObject({ ok: true, task: { id: "rotate-keys-2" } });
    expect(readFileSync(path.join(dir, rel), "utf8")).toBe(broken);
  });

  it("an upgraded vault and a fresh one agree on a task whose YAML a later commit broke", async () => {
    const { dir, vault } = await gitVault();
    const file = path.join(dir, "concepts", "t.md");
    writeFileSync(file, "---\nid: t\ntitle: T\ntype: task\ntask_status: open\n---\n\nbody\n");
    await vault.reindex();
    writeFileSync(file, "---\nid: t\ntitle: [broken\ntype: task\n---\n\nbody\n");
    await vault.reindex();
    const pos = vault.rev!;
    vault.close();
    // What rules 2 derived: the broken note read as a plain concept, its task deleted.
    const db = new Database(path.join(dir, ".brainz", "index.db"));
    db.prepare("UPDATE concepts SET type = 'concept', task_status = NULL WHERE id = 't'").run();
    db.prepare(
      `INSERT INTO git_event (pos, n, at, task, kind, by, scope, points, backfilled, hidden, data)
       SELECT pos, 0, at, 't', 'deleted', NULL, NULL, NULL, 0, 0, '{}' FROM git_commit WHERE sha = ?`,
    ).run(pos);
    db.prepare("UPDATE git_state SET value = '2' WHERE key = 'history_rules'").run();
    db.close();
    const seen = async (at: string) => {
      const v = await open(at);
      const { events } = await v.taskFeed({});
      return { tasks: v.listConcepts({ type: "task" }).map((t) => [t.id, t.taskStatus]), events: events.map((e) => [e.task, e.kind]) };
    };
    const clone = tmp();
    cpSync(dir, clone, { recursive: true, filter: (src) => path.basename(src) !== ".brainz" });
    const fresh = await seen(clone);
    expect(fresh).toEqual({ tasks: [["t", "open"]], events: [["t", "created"]] });
    expect(await seen(dir)).toEqual(fresh);
  });

  it.each([true, false])("take_task passes over a task that can't be read, and claims by the moment of creation (git: %s)", async (inGit) => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    const save = (id: string, at: string, title = id) =>
      writeFileSync(path.join(dir, "concepts", `${id}.md`), `---\nid: ${id}\ntitle: ${title}\ntype: task\ncreatedAt: "${at}"\n---\n\nbody\n`);
    save("bad", "2025-01-01T00:00:00Z");
    save("later", "2026-01-01T18:00:00Z");
    save("earlier", "2026-01-02T01:00:00+10:00"); // 15:00Z, though its text sorts last
    if (inGit) await migrateVault(dir);
    const vault = await open(dir);
    save("bad", "2025-01-01T00:00:00Z", "[broken");
    await vault.reindex();
    expect(vault.oldestFirst(vault.listConcepts({ type: "task" })).map((t) => t.id)).toEqual(["bad", "earlier", "later"]);
    await expect(vault.takeTask({ id: "bad" })).rejects.toThrow(/broken YAML|can't be read/);
    expect((await vault.takeTask()).task.id).toBe("earlier");
    expect((await vault.takeTask()).task.id).toBe("later");
    await expect(vault.takeTask()).rejects.toThrow("no open tasks to take");
  });

  it("a file saved where a new note is about to be written is never truncated", async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    const vault = await open(dir);
    const file = path.join(dir, "concepts", "ledger.md");
    // The editor saves between the upsert's look at the path and its write.
    const view = vault.orphanView.bind(vault);
    vault.orphanView = () => {
      writeFileSync(file, JSON_NOTE("ledger"));
      return view();
    };
    await expect(vault.upsertConcept({ id: "ledger", title: "L", body: "b\n", type: "concept" })).rejects.toThrow(/is in the way/);
    expect(readFileSync(file, "utf8")).toBe(JSON_NOTE("ledger"));
  });

  it("an edit that turns the note JavaScript while it is being upserted stays", async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    const vault = await open(dir);
    await vault.upsertConcept({ id: "ledger", title: "L", body: "b\n", type: "concept" });
    const file = path.join(dir, "concepts", "ledger.md");
    const view = vault.orphanView.bind(vault);
    vault.orphanView = () => {
      writeFileSync(file, JSON_NOTE("ledger"));
      return view();
    };
    await expect(vault.upsertConcept({ id: "ledger", title: "L", body: "c\n", type: "concept" })).rejects.toThrow(/is in the way/);
    expect(readFileSync(file, "utf8")).toBe(JSON_NOTE("ledger"));
  });

  it("a create never follows a symlink out of the vault, nor quotes the file in its way", async () => {
    const outside = path.join(tmp(), "secret.md");
    const secret = "---\nid: secret-id\ntitle: Secret title\n---\n\nsecret body\n";
    writeFileSync(outside, secret);
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    symlinkSync(outside, path.join(dir, "concepts", "ledger.md"));
    writeFileSync(path.join(dir, "concepts", "other.md"), secret);
    const vault = await open(dir);
    for (const id of ["ledger", "other"]) {
      const err = await vault
        .upsertConcept({ id, title: "L", body: "[[secret-id]]\n", type: "concept" })
        .then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/can't write/);
      expect(err?.message).not.toMatch(/secret/i);
    }
    const task = await vault.createTask({ title: "Ledger", body: "new\n" }, { allowOrphan: true });
    expect(task.ok).toBe(false);
    expect(JSON.stringify(task)).not.toMatch(/secret/i);
    expect(readFileSync(outside, "utf8")).toBe(secret);
  });

  it("a git vault's create sees an unreadable file that isn't committed yet", async () => {
    const { dir, vault } = await gitVault();
    const head = vault.rev;
    const month = new Date().toISOString().slice(0, 7);
    for (const rel of ["concept/ledger.md", `task/${month}/billing.md`]) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), JSON_NOTE("x"));
    }
    await expect(vault.upsertConcept({ id: "ledger", title: "L", body: "b\n", type: "concept" })).rejects.toThrow(/can't be read/);
    expect(await vault.createTask({ title: "Billing", body: "new\n" }, { allowOrphan: true })).toMatchObject({
      ok: false,
      conflict: { conflict: "exists" },
    });
    expect(vault.rev).toBe(head);
  });

  it("a feed cursor that counted a refused note's events re-reads that commit, never skips one", async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    await migrateVault(dir);
    const vault = await open(dir);
    writeFileSync(path.join(dir, "concepts", "a.md"), `---json\n{"id": "a", "type": "task", "task_status": "open"}\n---\n`);
    writeFileSync(path.join(dir, "concepts", "b.md"), "---\nid: b\ntitle: B\ntype: task\ntask_status: open\n---\n");
    await vault.reindex();
    // The earlier rules gave this cursor after `a`'s event, the first of two.
    const { events, cursor } = await vault.taskFeed({ since: `tf2.${vault.rev}.1` });
    expect(events.map((e) => [e.task, e.kind])).toEqual([["b", "created"]]);
    expect(await vault.taskFeed({ since: cursor })).toMatchObject({ events: [], hasMore: false });
  });

  it("an index from older rules is kept while the vault's branch is missing", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "one\n", type: "concept" });
    writeFileSync(path.join(dir, "concept", "old.md"), JSON_NOTE("old"));
    await vault.reindex();
    vault.close();
    const branch = git(dir, "symbolic-ref", "--short", "HEAD");
    git(dir, "checkout", "-q", "--detach");
    git(dir, "branch", "-D", branch);
    const db = new Database(path.join(dir, ".brainz", "index.db"));
    db.prepare("UPDATE git_state SET value = '2' WHERE key = 'history_rules'").run();
    // The earlier rules indexed this one too; it goes, the rest stays.
    db.prepare(
      `INSERT INTO concepts (id, title, type, status, file_path, body, hash) VALUES ('old', 'old', 'concept', 'active', ?, 'keep me', ?)`,
    ).run(path.join(dir, "concept", "old.md"), git(dir, "rev-parse", "HEAD:concept/old.md"));
    db.close();
    expect((await open(dir)).listConcepts().map((c) => c.id)).toEqual(["a"]);
  });

  it("a hand edit to JavaScript frontmatter stays when the branch moved the same note, and other edits commit", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "one\n", type: "concept" });
    await vault.upsertConcept({ id: "b", title: "B", body: "two [[a]]\n", type: "concept" });
    const a = path.join(dir, "concept", "a.md");
    const b = path.join(dir, "concept", "b.md");
    const before = readFileSync(a, "utf8");
    // The branch moves `a` with plain git; both files are then edited by hand.
    writeFileSync(a, before.replace("one", "one on the branch"));
    git(dir, "commit", "-qam", "edit a");
    writeFileSync(a, JSON_NOTE("a"));
    writeFileSync(b, readFileSync(b, "utf8").replace("two", "two by hand"));
    await vault.reindex();
    expect(readFileSync(a, "utf8")).toBe(JSON_NOTE("a"));
    expect(git(dir, "show", "HEAD:concept/a.md")).toBe(JSON_NOTE("a").trim());
    expect(vault.getConcept("b")!.body).toContain("two by hand");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("a baseCommit lookup passes over an unreadable file named like the concept", async () => {
    const { dir, vault } = await gitVault();
    mkdirSync(path.join(dir, "archive"));
    mkdirSync(path.join(dir, "notes"));
    writeFileSync(path.join(dir, "archive", "billing.md"), JSON_NOTE("billing"));
    mkdirSync(path.join(dir, "attic"));
    writeFileSync(path.join(dir, "attic", "billing.md"), "---\ntitle: [broken\n---\nkeep me\n");
    writeFileSync(path.join(dir, "notes", "ledger.md"), "---\nid: billing\ntitle: Billing\n---\n\none\n");
    await vault.reindex();
    const base = vault.rev!;
    renameSync(path.join(dir, "notes", "ledger.md"), path.join(dir, "notes", "moved.md"));
    await vault.reindex();
    const saved = await vault.upsertConcept({ id: "billing", title: "Billing", body: "two\n", type: "concept", baseCommit: base });
    expect(saved.body).toContain("two");
  });

  it("3-way merges an upsert with a stale baseCommit, and refuses an overlapping one", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "d", title: "D", body: "alpha\nbeta\ngamma\n", type: "concept", tags: ["x"] });
    const base = vault.rev!;
    await vault.upsertConcept({ id: "d", title: "D", body: "alpha\nbeta\ngamma\n## Outcome\n\nshipped\n", type: "concept", tags: ["x"] });
    // Disjoint: the caller edits the first line from the stale base; the appended Outcome survives.
    const merged = await vault.upsertConcept({ id: "d", title: "D", body: "ALPHA\nbeta\ngamma\n", type: "concept", tags: ["x", "y"], baseCommit: base });
    expect(merged.body).toContain("ALPHA");
    expect(merged.body).toContain("shipped");
    expect(merged.tags).toEqual(["x", "y"]);
    // Overlapping: both change the same line.
    const base2 = vault.rev!;
    await vault.upsertConcept({ id: "d", title: "D", body: merged.body.replace("beta", "BETA one"), type: "concept" });
    await expect(
      vault.upsertConcept({ id: "d", title: "D", body: merged.body.replace("beta", "BETA two"), type: "concept", baseCommit: base2 }),
    ).rejects.toBeInstanceOf(MergeConflictError);
    expect(vault.getConcept("d")!.body).toContain("BETA one");
    await expect(vault.upsertConcept({ id: "d", title: "D", body: "x", baseCommit: "f".repeat(40) })).rejects.toThrow(/unknown baseCommit/);
  });

  it("keeps settings in the committed config", async () => {
    const { dir, vault } = await gitVault();
    await vault.configureTaskGuard({ similarity: false });
    expect(JSON.parse(readFileSync(path.join(dir, "brainz.config.json"), "utf8")).taskGuard.similarity).toBe(false);
    const again = await open(dir);
    expect(again.taskGuardSettings().similarity).toBe(false);
  });
});

describe("task lifecycle, lanes and the feed on git", () => {
  it("claims once, completes, and records the lifecycle in the feed and burndown", async () => {
    const { vault } = await gitVault();
    const start = (await vault.taskFeed({ since: "now" })).cursor;
    const created = await vault.createTask({ title: "Fix the importer", body: "Rows drop.", tags: ["bug"] });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.task.id : "";
    const { task } = await vault.takeTask({ id, takenBy: "w1" });
    expect(task.taskStatus).toBe("taken");
    await expect(vault.takeTask({ id, takenBy: "w2" })).rejects.toThrow(/already taken \(by w1\)/);
    await vault.completeTask(id, "Landed abc123.");
    const page = await vault.taskFeed({ since: start });
    const kinds = page.events.filter((e) => e.task === id).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["created", "taken", "done", "edited"]));
    expect(page.events.find((e) => e.kind === "taken")?.by).toBe("w1");
    expect(vault.taskEvents().filter((e) => e.task === id).map((e) => e.kind)).toEqual(
      expect.arrayContaining(["created", "taken", "done"]),
    );
    // Paging: one event at a time walks the same events.
    let cursor = start;
    const seen: string[] = [];
    for (let i = 0; i < 50; i++) {
      const p = await vault.taskFeed({ since: cursor, limit: 1 });
      seen.push(...p.events.map((e) => `${e.kind}:${e.task}`));
      cursor = p.cursor;
      if (!p.hasMore && p.events.length === 0) break;
    }
    expect(seen).toEqual(page.events.map((e) => `${e.kind}:${e.task}`));
    // Unknown or foreign cursors reset to the head.
    expect((await vault.taskFeed({ since: "tf1.do.5" })).reset).toBe(true);
    expect((await vault.taskFeed({ since: `tf2.${"e".repeat(40)}` })).reset).toBe(true);
  });

  it("commits the lane's state but keeps the heartbeat and host details out of history", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "job", title: "Job", body: "b", type: "task", taskStatus: "open" });
    const head0 = vault.rev;
    const start = (await vault.taskFeed({ since: "now" })).cursor;
    const t = await vault.setLane({ id: "job", state: "running", lane: { branch: "feat/x", runner: "herdr", machine: "box", worktree: "/w" } });
    expect(t.tags).toContain("job-running");
    expect(t.lane).toMatchObject({ branch: "feat/x", runner: "herdr", machine: "box", worktree: "/w" });
    expect(t.lane?.updatedAt).toBeDefined();
    const afterLane = vault.rev;
    expect(afterLane).not.toBe(head0);
    const raw = readFileSync(vault.getConcept("job")!.filePath, "utf8");
    expect(raw).toContain("feat/x");
    expect(raw).not.toContain("box");
    expect(raw).not.toContain("/w");
    // A heartbeat alone makes no commit.
    await new Promise((r) => setTimeout(r, 5));
    const beat = await vault.setLane({ id: "job", lane: {} });
    expect(vault.rev).toBe(afterLane);
    expect(beat.lane!.updatedAt! > t.lane!.updatedAt!).toBe(true);
    const lanes = (await vault.taskFeed({ since: start })).events.filter((e) => e.kind === "lane");
    expect(lanes).toHaveLength(1);
    expect(lanes[0].lane).toEqual({ branch: "feat/x", runner: "herdr" });
    const cleared = await vault.clearLane("job");
    expect(cleared.lane).toBeUndefined();
    expect(cleared.tags).not.toContain("job-running");
  });

  it("rebuilds the index from history with the same feed (cursors stay valid)", async () => {
    const { dir, vault } = await gitVault();
    const created = await vault.createTask({ title: "Rebuild me", body: "b" });
    const id = created.ok ? created.task.id : "";
    const mid = (await vault.taskFeed({ since: "now" })).cursor;
    await vault.takeTask({ id, takenBy: "w" });
    const tail = await vault.taskFeed({ since: mid });
    const all = await vault.taskFeed({});
    vault.close();
    cleanups.pop();
    rmSync(path.join(dir, ".brainz", "index.db"), { force: true });
    rmSync(path.join(dir, ".brainz", "index.db-wal"), { force: true });
    rmSync(path.join(dir, ".brainz", "index.db-shm"), { force: true });
    const again = await open(dir);
    expect((await again.taskFeed({})).events).toEqual(all.events);
    expect((await again.taskFeed({ since: mid })).events).toEqual(tail.events);
    expect(again.getConcept(id)?.taskStatus).toBe("taken");
  });

  it("a fresh clone derives the same feed and burndown, tasks without createdAt included", async () => {
    if (!hasGit) return;
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    const note = (id: string, extra = "") =>
      writeFileSync(path.join(dir, "concepts", `${id}.md`), `---\nid: ${id}\ntitle: ${id}\ntype: task\n${extra}---\n\nSee [[old]] and [[open]].\n`);
    note("open", "estimate: 3\n");
    note("old", "task_status: done\ntaken_by: w\ntaken_at: 2026-12-01T00:00:00.000Z\ndone_at: 2026-12-02T00:00:00.000Z\n");
    const now = new Date(Date.now() + 60_000);
    const folder = await Vault.open(dir);
    const folderBurndown = folder.burndown({}, now);
    folder.close();
    await migrateVault(dir);
    const vault = await open(dir);
    // Migrating keeps the dates the folder vault showed.
    expect(vault.burndown({}, now)).toEqual(folderBurndown);
    await vault.takeTask({ id: "open", takenBy: "w" });
    // A hand-written note without createdAt, committed after the migration.
    note("hand");
    await vault.reindex();

    const same = async (v: Vault) => {
      const clone = path.join(tmp(), "clone");
      git(dir, "clone", "-q", dir, clone);
      const c = await open(clone);
      expect(c.taskEvents()).toEqual(v.taskEvents());
      expect(await c.taskFeed({})).toEqual(await v.taskFeed({}));
      expect(c.burndown({}, now)).toEqual(v.burndown({}, now));
    };
    await same(vault);

    // The note's file being gone changes nothing either.
    const before = vault.burndown({}, now);
    rmSync(path.join(dir, "concepts", "open.md"));
    expect(vault.burndown({}, now)).toEqual(before);
  });

  it("dates tasks by the import commit when it carries no birth times, and rebuilds an index of older rules", async () => {
    if (!hasGit) return;
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    writeFileSync(path.join(dir, "concepts", "t1.md"), "---\nid: t1\ntitle: T1\ntype: task\n---\n\nx\n");
    await migrateVault(dir);
    // An import made before birth times were recorded.
    const body = git(dir, "log", "-1", "--format=%B");
    expect(body).toMatch(/^\{"at":"[^"]+","task":"t1","kind":"created","backfilled":true\}$/m);
    git(dir, "commit", "-q", "--amend", "-m", body.split("\n").filter((l) => !l.startsWith("{")).join("\n"));
    const at = new Date(Number(git(dir, "log", "-1", "--format=%ct")) * 1000).toISOString();
    const expected = [{ at, task: "t1", kind: "created", backfilled: true }];
    const vault = await open(dir);
    expect(vault.taskEvents()).toEqual(expected);
    vault.close();

    // An index that dated it by the file, before the rules were recorded.
    const db = new Database(path.join(dir, ".brainz", "index.db"));
    db.prepare("UPDATE git_event SET at = '2020-01-01T00:00:00.000Z'").run();
    db.prepare("DELETE FROM git_state WHERE key = 'history_rules'").run();
    db.close();
    expect((await open(dir)).taskEvents()).toEqual(expected);
  });

  it("refuses the feed and lanes on a folder vault with how to migrate", async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    const vault = await open(dir);
    await expect(vault.taskFeed({})).rejects.toThrow(/brainz migrate/);
    await expect(vault.setLane({ id: "x" })).rejects.toThrow(/brainz migrate/);
    await expect(vault.upsertConcept({ id: "a", title: "A", body: "", baseCommit: "a".repeat(40) })).rejects.toThrow(/git-backed/);
  });
});

describe("review regressions", () => {
  it("upsert returns the rev of its own commit", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    const saved = await vault.upsertConcept({ id: "r", title: "R", body: "x", type: "concept" });
    expect(saved.rev).toBe(git(dir, "log", "-1", "--format=%H", "--", "concept/r.md"));
  });

  it("delete with reparentTo links the neighbours in the same commit", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    await vault.upsertConcept({ id: "leaf", title: "Leaf", body: "l", type: "concept", relations: { part_of: ["hub"] } });
    await vault.upsertConcept({ id: "home", title: "Home", body: "see [[leaf]]", type: "concept" });
    await vault.upsertConcept({ id: "alone", title: "Alone", body: "only [[hub]]", type: "concept" });
    await expect(vault.deleteConcept("hub")).rejects.toThrow(/orphan/i);
    const head = vault.rev;
    const r = await vault.deleteConcept("hub", { reparentTo: "home" });
    expect(r.deleted).toBe(true);
    expect(r.reparented?.length).toBeGreaterThan(0);
    expect(vault.getConcept("hub")).toBeNull();
    for (const n of r.reparented ?? []) {
      expect(vault.edges().some((e) => e.from === n && e.to === "home")).toBe(true);
    }
    // One commit: the head moved by exactly one.
    expect(vault.rev).not.toBe(head);
  });

  it("reclaims a taken task whose claim is past the TTL", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await vault.upsertConcept({ id: "stale", title: "Stale", body: "s", type: "task", taskStatus: "taken", takenBy: "gone", takenAt: old, relations: { part_of: ["w"] } });
    const fresh = new Date().toISOString();
    await vault.upsertConcept({ id: "live", title: "Live", body: "l", type: "task", taskStatus: "taken", takenBy: "here", takenAt: fresh, relations: { part_of: ["w"] } });
    await expect(vault.takeTask({ id: "live", takenBy: "me" })).rejects.toThrow(/already taken/);
    const { task } = await vault.takeTask({ id: "stale", takenBy: "me" });
    expect(task.takenBy).toBe("me");
  });

  it("resets a cursor whose commit is no longer on the branch", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    const before = vault.rev!;
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", relations: { part_of: ["w"] } });
    const cursor = (await vault.taskFeed({ since: "now" })).cursor;
    // Rewind the branch past that commit (a rewritten history).
    writeFileSync(path.join(dir, ".git", "refs", "heads", "main"), `${before}\n`);
    const r = await vault.taskFeed({ since: cursor });
    expect(r.reset).toBe(true);
    expect(r.cursor).toBe(`tf2.${before}`);
    expect(vault.getConcept("t")).toBeNull();
  });

  it("saves one note twice across a held index.lock without undoing either save", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "line one", type: "concept" });
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await vault.upsertConcept({ id: "a", title: "A", body: "line two", type: "concept" });
    expect(existsSync(lock)).toBe(true);
    rmSync(lock);
    await vault.upsertConcept({ id: "a", title: "A", body: "line three", type: "concept" });
    await vault.reindex();
    expect(vault.getConcept("a")!.body).toBe("line three\n");
    expect(readFileSync(path.join(dir, "concept", "a.md"), "utf8")).toContain("line three");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("stages paths written while git held index.lock once it is released", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "a", type: "concept" });
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    await vault.upsertConcept({ id: "b", title: "B", body: "see [[a]]", type: "concept" });
    rmSync(lock);
    await vault.reindex();
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("breaks its own worktree lock when the process holding it is gone", async () => {
    const { dir, vault } = await gitVault();
    writeFileSync(path.join(dir, ".brainz", "worktree.lock"), `999999999 ${hostname()}\n`);
    await vault.upsertConcept({ id: "a", title: "A", body: "synced", type: "concept" });
    expect(readFileSync(path.join(dir, "concept", "a.md"), "utf8")).toContain("synced");
    expect(existsSync(path.join(dir, ".brainz", "worktree.lock"))).toBe(false);
    // The lock wait (5 s) runs before the dead holder is detected.
  }, 20_000);

  it("migrate keeps history lines it cannot replay, and finishes an interrupted run once", async () => {
    if (!hasGit) return;
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    mkdirSync(path.join(dir, "history"));
    writeFileSync(path.join(dir, "concepts", "t1.md"), "---\nid: t1\ntitle: T1\ntype: task\n---\n\nx\n");
    writeFileSync(
      path.join(dir, "history", "task-events.jsonl"),
      `${JSON.stringify({ at: "2026-12-01T00:00:00.000Z", task: "t1", kind: "created" })}\n{"torn line\n${JSON.stringify({ at: "2026-12-01T00:00:00.000Z", task: "Not A Slug", kind: "created" })}\n`,
    );
    const r = await migrateVault(dir);
    expect(r.historyCommits).toBe(1);
    const body = git(dir, "log", "-1", "--format=%B");
    expect(body).toContain("{\"torn line");
    expect(body).toContain("Not A Slug");
    // Simulate a crash after the import commit landed: the config never got "store".
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    const again = await migrateVault(dir);
    expect(again.status).toBe("migrated");
    expect(again.commit).toBe(r.commit);
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("2");
  });

  it("refuses to migrate a repository whose index it can't rewrite, changing nothing", async () => {
    if (!hasGit) return;
    const dir = tmp();
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    writeFileSync(path.join(dir, "concepts", "a.md"), "---\nid: a\ntitle: A\n---\n\na\n");
    writeFileSync(path.join(dir, "staged.txt"), "staged work\n");
    git(dir, "add", "staged.txt");
    git(dir, "update-index", "--index-version", "4");
    const before = readFileSync(path.join(dir, ".git", "index"));
    await expect(migrateVault(dir)).rejects.toThrow(/index-version 2/);
    expect(readFileSync(path.join(dir, ".git", "index")).equals(before)).toBe(true);
    expect(git(dir, "status", "--porcelain")).toContain("A  staged.txt");
  });

  it("a resumed migration keeps task events logged while it was unfinished, untracked and verbatim", async () => {
    if (!hasGit) return;
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    writeFileSync(path.join(dir, "concepts", "t1.md"), "---\nid: t1\ntitle: T1\ntype: task\n---\n\nx\n");
    const first = await migrateVault(dir);
    // Interrupted before the config was marked: the folder vault logged an event meanwhile.
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "history"), { recursive: true });
    const late = { at: "2026-12-17T01:00:00.000Z", task: "t1", kind: "taken", by: "w" };
    writeFileSync(path.join(dir, "history", "task-events.jsonl"), `${JSON.stringify(late)}\n`);
    const again = await migrateVault(dir);
    expect(again.status).toBe("migrated");
    expect(again.commit).toBe(first.commit);
    expect(existsSync(path.join(dir, "history", "task-events.jsonl"))).toBe(false);
    expect(readFileSync(path.join(dir, "history", "task-events.unmigrated.jsonl"), "utf8")).toBe(`${JSON.stringify(late)}\n`);
    // A third run is a no-op: still one import commit.
    expect((await migrateVault(dir)).status).toBe("already");
    expect(git(dir, "log", "--format=%s", "--grep=Import the vault")).toBe("Import the vault into git");
  });

  it("migrating a repository with history but no task log starts the feed empty; burndown keeps the history", async () => {
    if (!hasGit) return;
    const dir = tmp();
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    const note = (status: string, extra = "") =>
      writeFileSync(path.join(dir, "concepts", "t1.md"), `---\nid: t1\ntitle: T1\ntype: task\ntask_status: ${status}\n${extra}---\n\nx\n`);
    note("open");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "add t1");
    note("taken", "taken_by: w\ntaken_at: 2026-12-01T00:00:00.000Z\n");
    git(dir, "commit", "-q", "-am", "take t1");
    note("done", "taken_by: w\ntaken_at: 2026-12-01T00:00:00.000Z\ndone_at: 2026-12-02T00:00:00.000Z\n");
    git(dir, "commit", "-q", "-am", "finish t1");

    const r = await migrateVault(dir);
    expect(r.status).toBe("migrated");
    expect(r.historyCommits).toBe(0);
    const vault = await open(dir);
    // The repository's earlier commits are backfill: burndown counts them...
    expect(vault.taskEvents().filter((e) => e.task === "t1").map((e) => e.kind)).toEqual(
      expect.arrayContaining(["created", "done"]),
    );
    // ...but a feed read from the start begins after the migration.
    const start = await vault.taskFeed({});
    expect(start.events).toEqual([]);
    await vault.upsertConcept({ id: "t2", title: "T2", body: "Follows [[t1]].", type: "task", taskStatus: "open" });
    const next = await vault.taskFeed({});
    expect(next.events.map((e) => [e.task, e.kind])).toEqual([["t2", "created"]]);

    // A rebuilt index (from the root of the branch's history) agrees.
    vault.close();
    rmSync(path.join(dir, ".brainz", "index.db"), { force: true });
    const rebuilt = await open(dir);
    expect((await rebuilt.taskFeed({})).events.map((e) => [e.task, e.kind])).toEqual([["t2", "created"]]);
  });

  it("refuses a detached HEAD", async () => {
    if (!hasGit) return;
    const dir = tmp();
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "a");
    git(dir, "checkout", "-q", "--detach");
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    await expect(migrateVault(dir)).rejects.toThrow(/detached/);
  });

  it("migrate keeps an existing repository's staged work", async () => {
    if (!hasGit) return;
    const dir = tmp();
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "app.ts"), "one\ntwo\n");
    writeFileSync(path.join(dir, "secrets.env"), "x=1\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    writeFileSync(path.join(dir, "app.ts"), "one\nTWO\n");
    git(dir, "add", "app.ts");
    git(dir, "rm", "-q", "--cached", "secrets.env");
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    writeFileSync(path.join(dir, "concepts", "a.md"), "---\nid: a\ntitle: A\n---\n\na\n");
    await migrateVault(dir);
    const staged = git(dir, "diff", "--cached", "--name-status");
    expect(staged).toContain("M\tapp.ts");
    expect(staged).toContain("D\tsecrets.env");
    expect(staged).not.toContain("a.md");
  });

  it("keeps an executable's mode when the sync stages it", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "a", type: "concept" });
    writeFileSync(path.join(dir, "build.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    git(dir, "add", "build.sh");
    git(dir, "commit", "-q", "-m", "add script");
    await vault.upsertConcept({ id: "b", title: "B", body: "see [[a]]", type: "concept" });
    expect(git(dir, "diff", "--cached")).toBe("");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("migrate carries decision acks and access marks over to meta.db", async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    const legacy = await Vault.open(dir);
    await legacy.upsertConcept({ id: "dom", title: "Dom", body: "d", type: "domain" });
    await legacy.upsertConcept({ id: "t", title: "T", body: "t", type: "task", relations: { part_of: ["dom"] } });
    const ack = legacy.ackDecisions("t", "me");
    legacy.recordAccess(["dom"], "reader");
    legacy.close();
    await migrateVault(dir);
    const vault = await open(dir);
    expect(vault.decisionAck("t")?.at).toBe(ack.ackedAt);
    expect(vault.getConcept("dom")?.lastAccessedBy).toBe("reader");
  });

  it("keeps brainz writes to restage when git switches the index to a format brainz can't rewrite", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "one", type: "concept" });
    git(dir, "update-index", "--index-version", "4");
    await vault.upsertConcept({ id: "a", title: "A", body: "two", type: "concept" });
    // Not staged, so remembered: once the index is readable again, the next sync stages it.
    git(dir, "update-index", "--index-version", "2");
    await vault.reindex();
    expect(git(dir, "diff", "--cached")).toBe("");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "show", "HEAD:concept/a.md")).toContain("two");
  });

  it("leaves tracked .md symlinks alone on reindex", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "agents", title: "Agents", body: "a", type: "concept" });
    symlinkSync("concept/agents.md", path.join(dir, "CLAUDE.md"));
    git(dir, "add", "CLAUDE.md");
    git(dir, "commit", "-q", "-m", "link");
    const head = git(dir, "rev-parse", "HEAD");
    await vault.reindex();
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(git(dir, "ls-files", "CLAUDE.md")).toBe("CLAUDE.md");
  });

  it("never deletes a file the user untracked with git rm --cached", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "a", title: "A", body: "a", type: "concept" });
    writeFileSync(path.join(dir, "private.txt"), "keep me\n");
    git(dir, "add", "private.txt");
    git(dir, "commit", "-q", "-m", "track");
    await vault.reindex();
    git(dir, "rm", "-q", "--cached", "private.txt");
    git(dir, "commit", "-q", "-m", "untrack");
    await vault.reindex();
    await vault.upsertConcept({ id: "b", title: "B", body: "see [[a]]", type: "concept" });
    expect(readFileSync(path.join(dir, "private.txt"), "utf8")).toBe("keep me\n");
  });

  /** Deletes `x`, then checks it stays gone across a reindex and a reopen. */
  async function expectStaysDeleted(dir: string, vault: Vault, file: string): Promise<void> {
    await vault.reindex();
    expect(vault.getConcept("x")).toBeNull();
    expect(existsSync(file)).toBe(false);
    vault.close();
    cleanups.pop();
    const again = await open(dir);
    expect(again.getConcept("x")).toBeNull();
    expect(existsSync(file)).toBe(false);
    expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("x.md");
  }

  it("a delete stays a delete when git held index.lock across the note's create (scenario A)", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    const lock = path.join(dir, ".git", "index.lock");
    writeFileSync(lock, "");
    const x = await vault.upsertConcept({ id: "x", title: "X", body: "see [[hub]]", type: "concept" });
    rmSync(lock);
    await vault.deleteConcept("x");
    await expectStaysDeleted(dir, vault, x.filePath);
  });

  it("a delete stays a delete when git's index is in a format brainz can't read (scenario B)", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    const x = await vault.upsertConcept({ id: "x", title: "X", body: "see [[hub]]", type: "concept" });
    git(dir, "update-index", "--index-version", "4");
    await vault.deleteConcept("x");
    await expectStaysDeleted(dir, vault, x.filePath);
  });

  it("a note untracked with git rm --cached + commit stays deleted (scenario C)", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    const x = await vault.upsertConcept({ id: "x", title: "X", body: "see [[hub]]", type: "concept" });
    git(dir, "rm", "-q", "--cached", "concept/x.md");
    git(dir, "commit", "-q", "-m", "drop x");
    await expectStaysDeleted(dir, vault, x.filePath);
  });

  it("never commits notes git ignores: migrate, a reindex, then a read", async () => {
    if (!hasGit) return;
    const dir = tmp();
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
    mkdirSync(path.join(dir, "concepts"));
    writeFileSync(path.join(dir, "concepts", "a.md"), "---\nid: a\ntitle: A\n---\n\nkept\n");
    // An ignored folder (root .gitignore), a nested .gitignore, and info/exclude.
    writeFileSync(path.join(dir, ".gitignore"), "scratch/\n");
    mkdirSync(path.join(dir, "scratch"));
    writeFileSync(path.join(dir, "scratch", "keys.md"), "---\nid: keys\ntitle: Keys\n---\n\nSECRETTOKEN1\n");
    mkdirSync(path.join(dir, "notes"));
    writeFileSync(path.join(dir, "notes", ".gitignore"), "draft-*.md\n");
    writeFileSync(path.join(dir, "notes", "draft-plan.md"), "---\nid: draft-plan\ntitle: Draft\n---\n\nSECRETTOKEN2\n");
    await migrateVault(dir);
    writeFileSync(path.join(dir, ".git", "info", "exclude"), "local.md\n");
    writeFileSync(path.join(dir, "local.md"), "---\nid: local\ntitle: Local\n---\n\nSECRETTOKEN3\n");
    writeFileSync(path.join(dir, "scratch", "more.md"), "---\nid: more\ntitle: More\n---\n\nSECRETTOKEN4\n");
    const vault = await open(dir);
    await vault.reindex();
    const everything = git(dir, "log", "--all", "-p");
    for (const t of ["SECRETTOKEN1", "SECRETTOKEN2", "SECRETTOKEN3", "SECRETTOKEN4"]) expect(everything).not.toContain(t);
    expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD")).toContain("concepts/a.md");
    for (const q of ["SECRETTOKEN1", "SECRETTOKEN2", "SECRETTOKEN3", "SECRETTOKEN4"]) {
      expect(await vault.search({ query: q, mode: "keyword" })).toEqual([]);
    }
    for (const id of ["keys", "draft-plan", "local", "more"]) expect(vault.getConcept(id)).toBeNull();
    expect(vault.getConcept("a")).not.toBeNull();
  });

  it("on a detached HEAD: reads work, writes are refused, no ref is made; back on the branch all works", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "the hub note", type: "domain" });
    const head = vault.rev!;
    vault.close();
    cleanups.pop();
    expect(JSON.parse(readFileSync(path.join(dir, "brainz.config.json"), "utf8")).branch).toBe("main");
    const refs = git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
    git(dir, "checkout", "-q", "--detach");
    const detached = await open(dir);
    expect(detached.getConcept("hub")?.title).toBe("Hub");
    expect((await detached.search({ query: "hub", mode: "keyword" })).map((h) => h.concept.id)).toContain("hub");
    expect(detached.rev).toBe(head);
    await expect(detached.upsertConcept({ id: "n", title: "N", body: "see [[hub]]", type: "concept" })).rejects.toThrow(
      /HEAD is detached: check out main/,
    );
    await expect(detached.deleteConcept("hub")).rejects.toThrow(/HEAD is detached/);
    await expect(detached.configureTaskGuard({ similarity: false })).rejects.toThrow(/HEAD is detached/);
    await detached.reindex();
    expect(git(dir, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs);
    expect(detached.getConcept("hub")?.title).toBe("Hub");
    // Another process opening meanwhile keeps the shared index intact too.
    const other = await open(dir);
    expect(other.stats().concepts).toBe(1);
    git(dir, "switch", "-q", "main");
    const saved = await detached.upsertConcept({ id: "n", title: "N", body: "see [[hub]]", type: "concept" });
    expect(saved.rev).toBe(git(dir, "rev-parse", "main"));
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("with HEAD on another branch, writes are refused and that branch is left alone", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    git(dir, "switch", "-q", "-c", "side");
    const sideHead = git(dir, "rev-parse", "side");
    await expect(vault.upsertConcept({ id: "n", title: "N", body: "see [[hub]]", type: "concept" })).rejects.toThrow(
      /HEAD is on side, but this vault writes main/,
    );
    expect(git(dir, "rev-parse", "side")).toBe(sideHead);
    expect(vault.getConcept("hub")).not.toBeNull();
  });

  it("task workflows on a git vault: the workflow is committed, moves are checked and land as transitions", async () => {
    const { dir, vault } = await gitVault();
    await vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "triaged", bucket: "open" },
        { id: "doing", bucket: "taken" },
        { id: "done", bucket: "done" },
      ],
      transitions: { new: ["triaged"], triaged: ["doing"], doing: ["done"] },
    });
    expect(JSON.parse(readFileSync(path.join(dir, "brainz.config.json"), "utf8")).taskWorkflow.states).toHaveLength(4);
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", relations: { part_of: ["w"] } });
    const start = (await vault.taskFeed({ since: "now" })).cursor;
    await expect(vault.transitionTask({ id: "t", to: "done" })).rejects.toThrow();
    const moved = await vault.transitionTask({ id: "t", to: "triaged", by: "lead", note: "looked at it" });
    expect(moved.from).toBe("new");
    expect(moved.task.state).toBe("triaged");
    const events = (await vault.taskFeed({ since: start })).events.filter((e) => e.kind === "transition");
    expect(events).toEqual([expect.objectContaining({ task: "t", from: "new", to: "triaged", by: "lead", note: "looked at it" })]);
    if (hasGit) expect(git(dir, "log", "-1", "--format=%B")).toContain("Brainz-Note: looked at it");
  });

  it("git transitions clear stale claim and done fields on a move back to open or taken, keeping the history", async () => {
    const { vault } = await gitVault();
    await vault.configureTaskWorkflow({
      states: [
        { id: "triaged", bucket: "open" },
        { id: "in_progress", bucket: "taken" },
        { id: "needs_merchant", bucket: "taken" },
        { id: "rejected", bucket: "done" },
      ],
    });
    const start = (await vault.taskFeed({ since: "now" })).cursor;
    const note = () => matter(readFileSync(vault.getConcept("t")!.filePath, "utf8")).data;
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", state: "triaged", relations: { part_of: ["w"] } });
    await vault.transitionTask({ id: "t", to: "in_progress", by: "ops" });
    await vault.transitionTask({ id: "t", to: "needs_merchant", by: "ops" });
    const rejected = await vault.transitionTask({ id: "t", to: "rejected", by: "ops" });
    expect(rejected.task).toMatchObject({ taskStatus: "done", takenBy: "ops" });
    expect(rejected.task.takenAt).toBeTruthy();
    expect(rejected.task.doneAt).toBeTruthy();

    const triaged = await vault.transitionTask({ id: "t", to: "triaged", by: "ops" });
    expect(triaged.task).toMatchObject({ taskStatus: "open", state: "triaged" });
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(triaged.task).not.toHaveProperty(key);
    // The keys are gone from the note itself, not written as null.
    const reopened = note();
    for (const key of ["taken_by", "taken_at", "done_at"]) expect(reopened).not.toHaveProperty(key);

    await vault.transitionTask({ id: "t", to: "rejected", by: "ops" });
    const taken = await vault.transitionTask({ id: "t", to: "in_progress", by: "lane-y" });
    expect(taken.task).toMatchObject({ taskStatus: "taken", takenBy: "lane-y" });
    expect(taken.task.takenAt).toBeTruthy();
    expect(taken.task).not.toHaveProperty("doneAt");
    expect(note()).not.toHaveProperty("done_at");

    const moves = (await vault.taskFeed({ since: start })).events.filter((e) => e.kind === "transition");
    expect(moves.map((e) => `${e.from}>${e.to}:${e.by}`)).toEqual([
      "triaged>in_progress:ops",
      "in_progress>needs_merchant:ops",
      "needs_merchant>rejected:ops",
      "rejected>triaged:ops",
      "triaged>rejected:ops",
      "rejected>in_progress:lane-y",
    ]);
  });

  it("a git upsert back to open or taken clears the stale claim fields, keeping the history", async () => {
    const { vault } = await gitVault();
    await vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "triaged", bucket: "open" },
        { id: "in_progress", bucket: "taken" },
        { id: "done", bucket: "done" },
      ],
    });
    const note = () => matter(readFileSync(vault.getConcept("t")!.filePath, "utf8")).data;
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    const claim = { takenBy: "ops", takenAt: "2026-12-20T00:00:00.000Z" };
    const doneAt = "2026-12-21T00:00:00.000Z";
    const write = (fields: object) => vault.upsertConcept({ id: "t", title: "T", body: "t", ...fields });
    await write({ type: "task", state: "triaged", relations: { part_of: ["w"] } });
    const start = (await vault.taskFeed({ since: "now" })).cursor;
    // Released by bucket, by state, and by a caller that sends back the claim it read.
    for (const release of [{ taskStatus: "open" }, { state: "triaged" }, { taskStatus: "open", ...claim, doneAt }]) {
      await write({ taskStatus: "taken", ...claim });
      expect(vault.getConcept("t")).toMatchObject({ taskStatus: "taken", ...claim });
      await write(release);
      expect(vault.getConcept("t")!.taskStatus).toBe("open");
      for (const key of ["takenBy", "takenAt", "doneAt"]) expect(vault.getConcept("t")).not.toHaveProperty(key);
      // The keys are gone from the note itself, not written as null.
      for (const key of ["taken_by", "taken_at", "done_at"]) expect(note()).not.toHaveProperty(key);
    }

    // Taken → done keeps the claim; done → taken is no longer done, even when the call passes doneAt.
    for (const retake of [{ taskStatus: "taken" }, { state: "in_progress", doneAt }]) {
      await write({ taskStatus: "taken", ...claim });
      await write({ taskStatus: "done", doneAt });
      expect(vault.getConcept("t")).toMatchObject({ taskStatus: "done", ...claim, doneAt });
      await write(retake);
      expect(vault.getConcept("t")).toMatchObject({ taskStatus: "taken", ...claim });
      expect(vault.getConcept("t")).not.toHaveProperty("doneAt");
      expect(note()).not.toHaveProperty("done_at");
    }

    // Done → open clears all three; an edit inside one bucket keeps them.
    await write({ taskStatus: "done", doneAt });
    await write({ tags: ["x"] });
    expect(vault.getConcept("t")).toMatchObject({ taskStatus: "done", ...claim, doneAt });
    await write({ taskStatus: "open" });
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(vault.getConcept("t")).not.toHaveProperty(key);

    const feed = (await vault.taskFeed({ since: start })).events.map((e) => e.kind as string);
    expect(feed.filter((k) => ["taken", "released", "done", "reopened"].includes(k))).toEqual(["taken", "released", "taken", "released", "taken", "released", "taken", "done", "reopened", "taken", "done", "reopened", "taken", "done", "reopened"]);
  });

  it("take_task drops a done stamp an open task still carries (git)", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", doneAt: "2026-12-21T00:00:00.000Z", relations: { part_of: ["w"] } });
    const { task } = await vault.takeTask({ id: "t", takenBy: "ops" });
    expect(task).toMatchObject({ taskStatus: "taken", takenBy: "ops" });
    expect(task).not.toHaveProperty("doneAt");
  });

  it("a release merged from a stale baseCommit leaves no done stamp from the head", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "T", body: "t", type: "task", relations: { part_of: ["w"] } });
    const base = (await vault.upsertConcept({ id: "t", title: "T", body: "t", taskStatus: "taken", takenBy: "ops" })).rev!;
    // Someone completes it after the caller read it as taken.
    await vault.upsertConcept({ id: "t", title: "T", body: "t", taskStatus: "done", doneAt: "2026-12-21T00:00:00.000Z" });
    const released = await vault.upsertConcept({ id: "t", title: "T", body: "t", taskStatus: "open", baseCommit: base });
    expect(released.taskStatus).toBe("open");
    for (const key of ["takenBy", "takenAt", "doneAt"]) expect(released).not.toHaveProperty(key);
  });

  it("while a git merge is in progress: writes refused, nothing committed, reads work; after --abort all resumes", async () => {
    if (!hasGit) return;
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    await vault.upsertConcept({ id: "a", title: "A", body: "line\n", type: "concept", relations: { part_of: ["hub"] } });
    const file = path.join(dir, "concept", "a.md");
    git(dir, "checkout", "-q", "-b", "side");
    writeFileSync(file, readFileSync(file, "utf8").replace("line", "SIDE"));
    git(dir, "commit", "-q", "-am", "side edit");
    git(dir, "checkout", "-q", "main");
    writeFileSync(file, readFileSync(file, "utf8").replace("line", "MAIN"));
    git(dir, "commit", "-q", "-am", "main edit");
    expect(() => git(dir, "merge", "side")).toThrow();
    expect(readFileSync(file, "utf8")).toContain("<<<<<<<");
    const head = git(dir, "rev-parse", "HEAD");
    await expect(vault.upsertConcept({ id: "n", title: "N", body: "see [[hub]]", type: "concept" })).rejects.toThrow(
      /a git merge is in progress: finish or abort it/,
    );
    await vault.reindex();
    const reopened = await open(dir);
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(reopened.getConcept("a")?.body).toContain("MAIN");
    expect(reopened.getConcept("hub")).not.toBeNull();
    git(dir, "merge", "--abort");
    await vault.upsertConcept({ id: "n", title: "N", body: "see [[hub]]", type: "concept" });
    expect(git(dir, "log", "--all", "-p")).not.toContain("<<<<<<<");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("git take / complete / duplicate reopen keep the workflow state in step with the bucket", async () => {
    const { vault } = await gitVault();
    await vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "doing", bucket: "taken" },
        { id: "shipped", bucket: "done" },
        { id: "rejected", bucket: "done" },
      ],
      transitions: { new: ["doing", "rejected"], doing: ["shipped", "rejected"], rejected: ["new"] },
    });
    await vault.upsertConcept({ id: "w", title: "W", body: "w", type: "domain" });
    await vault.upsertConcept({ id: "t", title: "Fix the importer", body: "t", type: "task", relations: { part_of: ["w"] } });
    await vault.transitionTask({ id: "t", to: "rejected" });
    expect(vault.getConcept("t")!.state).toBe("rejected");
    const merged = await vault.createTask({ title: "Fix the importer again", body: "seen again", duplicateOf: "t", reopen: true });
    expect(merged.ok).toBe(true);
    expect(vault.getConcept("t")!.state).toBe("new");
    await vault.takeTask({ id: "t", takenBy: "w1" });
    expect(vault.getConcept("t")!.state).toBe("doing");
    await vault.completeTask("t", "Shipped.");
    expect(vault.getConcept("t")!.state).toBe("shipped");
  });

  it("a moved vault writes its existing notes and leaves no ghosts", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    await vault.upsertConcept({ id: "a", title: "A", body: "see [[hub]]", type: "concept" });
    await vault.upsertConcept({ id: "b", title: "B", body: "see [[hub]]", type: "concept" });
    vault.close();
    cleanups.pop();
    const moved = `${dir}-moved`;
    renameSync(dir, moved);
    cleanups.push(() => rmSync(moved, { recursive: true, force: true }));
    const v = await open(moved);
    expect(v.getConcept("a")!.filePath.startsWith(moved + path.sep)).toBe(true);
    await v.upsertConcept({ id: "a", title: "A", body: "edited after the move, see [[hub]]", type: "concept" });
    await v.link("a", "b", "related_to");
    await v.deleteConcept("b");
    expect(v.getConcept("b")).toBeNull();
    expect(v.listConcepts().map((c) => c.id).sort()).toEqual(["a", "hub"]);
    expect(readFileSync(path.join(moved, "concept", "a.md"), "utf8")).toContain("edited after the move");
  });

  it("a copied vault (cp -r, .brainz/ included) writes in both copies independently", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    await vault.upsertConcept({ id: "a", title: "A", body: "see [[hub]]", type: "concept" });
    vault.close();
    cleanups.pop();
    const copy = `${dir}-copy`;
    cpSync(dir, copy, { recursive: true });
    cleanups.push(() => rmSync(copy, { recursive: true, force: true }));
    const one = await open(dir);
    const two = await open(copy);
    await one.upsertConcept({ id: "a", title: "A", body: "one's edit, see [[hub]]", type: "concept" });
    await two.upsertConcept({ id: "a", title: "A", body: "two's edit, see [[hub]]", type: "concept" });
    await two.deleteConcept("a");
    expect(one.getConcept("a")!.body).toContain("one's edit");
    expect(one.getConcept("a")!.filePath.startsWith(dir + path.sep)).toBe(true);
    expect(two.getConcept("a")).toBeNull();
    expect(existsSync(path.join(dir, "concept", "a.md"))).toBe(true);
    expect(existsSync(path.join(copy, "concept", "a.md"))).toBe(false);
  });
});
