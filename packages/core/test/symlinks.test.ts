/**
 * brainz follows no symlink inside a vault (SPEC.md "No symlinks inside a
 * vault"): every write path, in folder and git-backed vaults, against a link
 * to a file outside, a link to a file inside, and a symlinked directory.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dreamId, nodePath } from "@brainz/engine";
import { Vault, migrateVault } from "../src/index.js";
import { assertVaultPath, readVaultText, removeVaultFile, symlinkOnPath, writeVaultFile } from "../src/vault-fs.js";

process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const SECRET = "---\nid: secret-id\ntitle: Secret title\n---\n\nsecret body\n";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-symlink-")));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

async function open(dir: string): Promise<Vault> {
  const v = await Vault.open(dir);
  cleanups.push(() => v.close());
  return v;
}

function folder(): string {
  const dir = tmp();
  writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  mkdirSync(path.join(dir, "concepts"));
  return dir;
}

async function make(kind: "folder" | "git"): Promise<{ dir: string; vault: Vault }> {
  const dir = folder();
  if (kind === "git") await migrateVault(dir);
  return { dir, vault: await open(dir) };
}

/** A file outside every vault, holding `text`. */
function outsideFile(text = SECRET): string {
  const file = path.join(tmp(), "outside.md");
  writeFileSync(file, text);
  return file;
}

/** What a promise rejected with; fails the test when it resolved. */
async function refusal(p: Promise<unknown>): Promise<string> {
  const err = await p.then(() => null, (e: Error) => e);
  expect(err).not.toBeNull();
  expect(err!.message).not.toMatch(/secret/i);
  return err!.message;
}

const concept = (id: string, body = "b\n") => ({ id, title: id.toUpperCase(), body, type: "concept" as const });

describe("vault-fs", () => {
  it("finds the first symlink below the root, and refuses a path outside it", () => {
    const root = tmp();
    mkdirSync(path.join(root, "a"));
    writeFileSync(path.join(root, "a", "f"), "x");
    symlinkSync("a", path.join(root, "l"));
    expect(symlinkOnPath(root, path.join(root, "a", "f"))).toBeNull();
    expect(symlinkOnPath(root, path.join(root, "nope", "f"))).toBeNull();
    expect(symlinkOnPath(root, path.join(root, "l", "f"))).toBe("l");
    expect(() => assertVaultPath(root, path.join(root, "..", "x"))).toThrow(/escapes the vault/);
    expect(() => assertVaultPath(root, root)).toThrow(/escapes the vault/);
  });

  it("uses the path it checked: `..` after a symlinked directory leads nowhere else", () => {
    const root = tmp();
    const away = tmp();
    mkdirSync(path.join(away, "sub"));
    writeFileSync(path.join(away, "f.md"), SECRET);
    symlinkSync(path.join(away, "sub"), path.join(root, "l"));
    const sneaky = `${root}/l/../f.md`; // <away>/f.md to the file system
    expect(readFileSync(sneaky, "utf8")).toBe(SECRET);
    expect(() => readVaultText(root, sneaky)).toThrow(/ENOENT/);
    removeVaultFile(root, sneaky);
    writeVaultFile(root, sneaky, "mine");
    expect(readFileSync(path.join(away, "f.md"), "utf8")).toBe(SECRET);
    expect(readFileSync(path.join(root, "f.md"), "utf8")).toBe("mine");
  });

  it("errors name the file, not a descriptor", () => {
    const root = tmp();
    expect(() => readVaultText(root, path.join(root, "nope.md"))).toThrow(path.join(root, "nope.md"));
  });

  it("reads, writes, appends, creates and removes only through real paths", () => {
    const root = tmp();
    const outside = outsideFile();
    const link = path.join(root, "link.md");
    symlinkSync(outside, link);
    expect(() => readVaultText(root, link)).toThrow(/is a symlink/);
    expect(() => writeVaultFile(root, link, "x")).toThrow(/is a symlink/);
    expect(() => writeVaultFile(root, link, "x", "append")).toThrow(/is a symlink/);
    expect(() => writeVaultFile(root, link, "x", "create")).toThrow(/EEXIST/);
    expect(() => removeVaultFile(root, link)).toThrow(/is a symlink/);
    expect(readFileSync(outside, "utf8")).toBe(SECRET);

    const file = path.join(root, "d", "f.md");
    writeVaultFile(root, file, "a longer text", "create");
    writeVaultFile(root, file, "short");
    writeVaultFile(root, file, "!", "append");
    expect(readVaultText(root, file)).toBe("short!");
    removeVaultFile(root, file);
    removeVaultFile(root, file);
    expect(existsSync(file)).toBe(false);
  });
});

describe.each(["folder", "git"] as const)("a %s vault", (kind) => {
  const dirOf = (type: string, id: string): string =>
    kind === "folder" ? `concepts/${id}.md` : nodePath({ id, type, createdAt: new Date().toISOString() });

  it.each(["outside", "inside", "dangling"] as const)("refuses to create a note over a symlink (%s), now and on the next open", async (where) => {
    const { dir, vault } = await make(kind);
    await vault.upsertConcept(concept("seed"));
    const target =
      where === "outside" ? outsideFile() : where === "inside" ? path.join(dir, dirOf("concept", "seed")) : path.join(tmp(), "absent.md");
    const before = where === "dangling" ? null : readFileSync(target, "utf8");
    const link = path.join(dir, dirOf("concept", "linked"));
    symlinkSync(target, link);
    const head = vault.rev;
    await refusal(vault.upsertConcept(concept("linked", "see [[seed]]\n")));
    expect(vault.rev).toBe(head);
    const again = await open(dir);
    await again.search({ query: "linked" });
    await again.reindex();
    expect(again.getConcept("linked")).toBeNull();
    expect(again.getConcept("secret-id")).toBeNull();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    if (before === null) expect(existsSync(target)).toBe(false);
    else expect(readFileSync(target, "utf8")).toBe(before);
  });

  it("create_task never writes over a symlink: exists, or the next free id", async () => {
    const { dir, vault } = await make(kind);
    const outside = outsideFile();
    const link = path.join(dir, dirOf("task", "billing"));
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(outside, link);
    const r = await vault.createTask({ title: "Billing", body: "new\n" }, { allowOrphan: true });
    expect(r).toMatchObject({ ok: false, conflict: { conflict: "exists" } });
    expect(JSON.stringify(r)).not.toMatch(/secret/i);
    const next = await vault.createTask({ title: "Billing", body: "new\n", force: true }, { allowOrphan: true });
    expect(next).toMatchObject({ ok: true, task: { id: "billing-2" } });
    await vault.reindex();
    expect(readFileSync(outside, "utf8")).toBe(SECRET);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("refuses every write to a note replaced by a symlink", async () => {
    const { vault } = await make(kind);
    await vault.upsertConcept(concept("seed"));
    await vault.upsertConcept({ ...concept("job", "see [[seed]]\n"), type: "task" });
    const file = vault.getConcept("job")!.filePath;
    const note = readFileSync(file, "utf8");
    const outside = outsideFile(note);
    rmSync(file);
    symlinkSync(outside, file);
    for (const write of [
      () => vault.upsertConcept({ ...concept("job", "changed [[seed]]\n"), type: "task" }),
      () => vault.link("job", "seed", "depends_on"),
      () => vault.takeTask({ id: "job", takenBy: "w" }),
      () => vault.completeTask("job", "done"),
      () => vault.transitionTask({ id: "job", to: "taken" }),
      () => vault.deleteConcept("job"),
    ]) {
      expect(await refusal(write())).toMatch(/is a symlink/);
    }
    await vault.reindex();
    expect(readFileSync(outside, "utf8")).toBe(note);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it.each(["before the update", "while the update runs"])("an indexed note swapped for a symlink %s is not written through", async (when) => {
    const { vault } = await make(kind);
    await vault.upsertConcept(concept("ledger"));
    const file = vault.getConcept("ledger")!.filePath;
    const outside = outsideFile(readFileSync(file, "utf8")); // same text, so only the link gives it away
    const held = readFileSync(outside, "utf8");
    const swap = (): void => {
      rmSync(file);
      symlinkSync(outside, file);
    };
    if (when === "before the update") swap();
    else {
      // The orphan check runs between the update's read of the note and its write.
      const view = vault.orphanView.bind(vault);
      vault.orphanView = () => {
        vault.orphanView = view;
        swap();
        return view();
      };
    }
    expect(await refusal(vault.upsertConcept(concept("ledger", "changed\n")))).toMatch(/is in the way|is a symlink/);
    expect(readFileSync(outside, "utf8")).toBe(held);
    await vault.reindex();
    expect(readFileSync(outside, "utf8")).toBe(held);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it("refuses writes and deletes through a symlinked directory", async () => {
    const { dir, vault } = await make(kind);
    await vault.upsertConcept(concept("seed"));
    await vault.upsertConcept(concept("other", "see [[seed]]\n"));
    const notes = path.dirname(vault.getConcept("seed")!.filePath);
    const away = path.join(tmp(), "away");
    renameSync(notes, away);
    symlinkSync(away, notes);
    const held = readdirSync(away).map((n) => [n, readFileSync(path.join(away, n), "utf8")]);
    expect(await refusal(vault.upsertConcept(concept("fresh", "see [[seed]]\n")))).toMatch(/is a symlink/);
    expect(await refusal(vault.upsertConcept(concept("seed", "changed\n")))).toMatch(/is a symlink/);
    expect(await refusal(vault.deleteConcept("other"))).toMatch(/is a symlink|orphan/);
    const again = await open(dir);
    await again.reindex();
    expect(readdirSync(away).map((n) => [n, readFileSync(path.join(away, n), "utf8")])).toEqual(held);
  });

  it("does not open through a symlinked config or .brainz, nor quote the file behind it", async () => {
    const { dir, vault } = await make(kind);
    vault.close();
    const config = path.join(dir, "brainz.config.json");
    const text = readFileSync(config, "utf8");
    const outside = outsideFile();
    rmSync(config);
    symlinkSync(outside, config);
    expect(await refusal(Vault.open(dir))).toMatch(/brainz\.config\.json: it is a symlink/);
    expect(readFileSync(outside, "utf8")).toBe(SECRET);
    rmSync(config);
    writeFileSync(config, text);

    const index = path.join(dir, ".brainz", "index.db");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(index + suffix, { force: true });
      symlinkSync(outside, index + suffix);
      expect(await refusal(Vault.open(dir))).toMatch(/index\.db-[a-z]+: it is a symlink/);
      expect(readFileSync(outside, "utf8")).toBe(SECRET);
      rmSync(index + suffix);
    }
    rmSync(index);
    symlinkSync(path.join(tmp(), "other.db"), index);
    expect(await refusal(Vault.open(dir))).toMatch(/index\.db: it is a symlink/);
    rmSync(path.join(dir, ".brainz"), { recursive: true });
    const away = tmp();
    symlinkSync(away, path.join(dir, ".brainz"));
    expect(await refusal(Vault.open(dir))).toMatch(/\.brainz is a symlink/);
    expect(readdirSync(away)).toEqual([]);
  });

  it("refuses a settings change through a symlinked config", async () => {
    const { dir, vault } = await make(kind);
    const config = path.join(dir, "brainz.config.json");
    const outside = outsideFile("{}\n");
    rmSync(config);
    symlinkSync(outside, config);
    const before = vault.dreamSettings();
    expect(await refusal(vault.configureDreaming({ enabled: !before.enabled }))).toMatch(/is a symlink/);
    expect(vault.dreamSettings()).toEqual(before);
    expect(readFileSync(outside, "utf8")).toBe("{}\n");
  });

  it("refuses to dream into a symlinked .dreams, before it changes a note", async () => {
    const { dir, vault } = await make(kind);
    await vault.upsertConcept(concept("seed"));
    const away = tmp();
    symlinkSync(away, path.join(dir, ".dreams"));
    expect(await refusal(vault.dream())).toMatch(/\.dreams: it is a symlink/);
    expect(readdirSync(away)).toEqual([]);
    rmSync(path.join(dir, ".dreams"));
    // Nor when its baseline could not be saved after.
    rmSync(path.join(dir, "brainz.config.json"));
    symlinkSync(outsideFile(), path.join(dir, "brainz.config.json"));
    expect(await refusal(vault.dream())).toMatch(/brainz\.config\.json: it is a symlink/);
    expect(existsSync(path.join(dir, ".dreams"))).toBe(false);
  });

  it("a dangling symlink at the dream's diary name is passed over, so the dream stays revertible", async () => {
    const { dir, vault } = await make(kind);
    await vault.upsertConcept(concept("seed"));
    const absent = path.join(tmp(), "absent.json");
    const now = new Date();
    vi.useFakeTimers({ now, toFake: ["Date"] });
    cleanups.push(() => void vi.useRealTimers());
    mkdirSync(path.join(dir, ".dreams"));
    symlinkSync(absent, path.join(dir, ".dreams", `${dreamId(now.toISOString())}.json`));
    const r = await vault.dream();
    expect(r.status).toBe("done");
    expect(r.id).toMatch(/-2$/);
    expect((await vault.dreamDiary()).map((e) => e.id)).toEqual([r.id]);
    expect(existsSync(absent)).toBe(false);
  });

  it("still opens when the vault root itself is reached through a symlink", async () => {
    const { dir, vault } = await make(kind);
    vault.close();
    const link = path.join(tmp(), "vault");
    symlinkSync(dir, link);
    const v = await open(link);
    await v.upsertConcept(concept("a"));
    expect(readFileSync(path.join(dir, dirOf("concept", "a")), "utf8")).toContain("title: A");
  });
});

describe("a folder vault's own files", () => {
  it.each(["history", "history/task-events.jsonl"])("a symlinked %s refuses the write before the note changes", async (rel) => {
    const { dir, vault } = await make("folder");
    const away = rel === "history" ? tmp() : outsideFile("");
    if (rel !== "history") mkdirSync(path.join(dir, "history"));
    symlinkSync(away, path.join(dir, rel));
    expect(await refusal(vault.upsertConcept({ ...concept("job"), type: "task" }))).toMatch(/is a symlink/);
    expect(await refusal(vault.createTask({ title: "Two", body: "b\n" }, { allowOrphan: true }))).toMatch(/is a symlink/);
    expect(readdirSync(path.join(dir, "concepts"))).toEqual([]);
    if (rel === "history") expect(readdirSync(away)).toEqual([]);
    else expect(readFileSync(away, "utf8")).toBe("");
  });

  it("a delete refused for a symlink leaves the notes it would re-parent unchanged", async () => {
    const { vault } = await make("folder");
    for (const c of [concept("hub"), concept("stays", "see [[hub]]\n"), concept("old", "see [[hub]]\n"), concept("child", "see [[old]]\n")]) await vault.upsertConcept(c);
    const old = vault.getConcept("old")!.filePath;
    const child = vault.getConcept("child")!.filePath;
    const before = readFileSync(child, "utf8");
    const outside = outsideFile();
    rmSync(old);
    symlinkSync(outside, old);
    expect(await refusal(vault.deleteConcept("old", { reparentTo: "hub" }))).toMatch(/is a symlink/);
    expect(readFileSync(child, "utf8")).toBe(before);
    expect(readFileSync(outside, "utf8")).toBe(SECRET);
  });

  it("the watcher does not watch behind a symlinked directory", async () => {
    const { dir, vault } = await make("folder");
    const away = tmp();
    symlinkSync(away, path.join(dir, "linked"));
    let calls = 0;
    cleanups.push(vault.watch(() => void calls++));
    await new Promise((r) => setTimeout(r, 400));
    writeFileSync(path.join(away, "a.md"), SECRET);
    await new Promise((r) => setTimeout(r, 800));
    expect(calls).toBe(0);
    writeFileSync(path.join(dir, "concepts", "real.md"), "---\nid: real\ntitle: Real\n---\n\nx\n");
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0), 5_000); // it was watching
  });

  it.each(["file", "folder"])("the watcher drops a note whose %s was replaced by a symlink", async (what) => {
    const { dir, vault } = await make("folder");
    mkdirSync(path.join(dir, "concepts", "sub"));
    const note = path.join(dir, "concepts", "sub", "a.md");
    writeFileSync(note, "---\nid: a\ntitle: A\n---\n\nx\n");
    await vault.reindex();
    expect(vault.getConcept("a")).not.toBeNull();
    cleanups.push(vault.watch());
    await new Promise((r) => setTimeout(r, 400));
    const gone = what === "file" ? note : path.dirname(note);
    rmSync(gone, { recursive: true });
    symlinkSync(path.join(tmp(), "absent"), gone);
    await vi.waitFor(() => expect(vault.getConcept("a")).toBeNull(), 5_000);
  });

  it("the watcher does not index a symlink that appears", async () => {
    const { dir, vault } = await make("folder");
    let seen!: () => void;
    const changed = new Promise<void>((r) => (seen = r));
    const stop = vault.watch(() => {
      if (vault.getConcept("real")) seen();
    });
    cleanups.push(stop);
    await new Promise((r) => setTimeout(r, 300));
    symlinkSync(outsideFile(), path.join(dir, "concepts", "linked.md"));
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(path.join(dir, "concepts", "real.md"), "---\nid: real\ntitle: Real\n---\n\nx\n");
    await changed;
    expect(vault.getConcept("secret-id")).toBeNull();
  });

  it("reverting a dream never writes where its record points outside the vault", async () => {
    const { dir, vault } = await make("folder");
    const outside = outsideFile();
    mkdirSync(path.join(dir, ".dreams"));
    const op = { id: "x", filePath: outside, beforeRaw: "overwritten", afterRaw: SECRET };
    writeFileSync(path.join(dir, ".dreams", "d1.json"), JSON.stringify({ entry: { id: "d1", status: "applied" }, ops: [op] }));
    expect(await vault.revertDream("d1")).toMatchObject({ reverted: false, conflicts: ["x"] });
    expect(readFileSync(outside, "utf8")).toBe(SECRET);
  });
});

describe("brainz migrate", () => {
  it.each(["brainz.config.json", ".gitignore", "history/task-events.jsonl"])("refuses a symlinked %s before anything changes", async (rel) => {
    const dir = folder();
    const outside = outsideFile();
    mkdirSync(path.join(dir, "history"));
    rmSync(path.join(dir, rel), { force: true });
    symlinkSync(outside, path.join(dir, rel));
    expect(await refusal(migrateVault(dir))).toMatch(/is a symlink/);
    expect(readFileSync(outside, "utf8")).toBe(SECRET);
    expect(existsSync(path.join(dir, ".git"))).toBe(false);
  });
});

describe("brainz migrate and .git", () => {
  it("does not initialise a repository through a symlinked .git", async () => {
    const dir = folder();
    const away = tmp();
    symlinkSync(away, path.join(dir, ".git"));
    expect(await refusal(migrateVault(dir))).toMatch(/\.git: it is a symlink/);
    expect(readdirSync(away)).toEqual([]);
  });

  it("refuses a .git linked to another repository, or to a private folder, and says nothing of it", async () => {
    const { dir: other } = await make("git");
    const secrets = tmp();
    writeFileSync(path.join(secrets, "secret.txt"), "x");
    const ref = path.join(other, ".git", "refs", "heads", "main");
    const before = readFileSync(ref, "utf8");
    for (const target of [path.join(other, ".git"), secrets]) {
      const dir = folder();
      symlinkSync(target, path.join(dir, ".git"));
      expect(await refusal(migrateVault(dir))).toMatch(/\.git: it is a symlink/);
      writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", store: "git", embedding: { provider: "none" } }));
      expect(await refusal(Vault.open(dir))).toMatch(/\.git: it is a symlink/);
    }
    expect(readFileSync(ref, "utf8")).toBe(before);
    expect(readdirSync(secrets)).toEqual(["secret.txt"]);
  });

  it.each(["description", "info"])("completes no stray .git through a symlinked %s", async (rel) => {
    const dir = folder();
    const away = tmp();
    mkdirSync(path.join(dir, ".git"));
    symlinkSync(rel === "info" ? away : path.join(away, "new"), path.join(dir, ".git", rel));
    expect(await refusal(migrateVault(dir))).toMatch(/is a symlink/);
    expect(readdirSync(away)).toEqual([]);
    expect(readdirSync(path.join(dir, ".git"))).toEqual([rel]);
  });

  it("still answers `already` with an unused symlink where the folder vault's history was", async () => {
    const { dir } = await make("git");
    mkdirSync(path.join(dir, "history"));
    symlinkSync(outsideFile(), path.join(dir, "history", "task-events.jsonl"));
    expect((await migrateVault(dir)).status).toBe("already");
  });
});

describe("a git vault's working tree", () => {
  /** A second clone of the vault's branch, whose writes reach `dir` by moving its ref. */
  function pull(dir: string, from: string): void {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("fetch", "-q", from, "HEAD");
    // The ref only, as another brainz process moves it: no checkout.
    git("update-ref", "HEAD", "FETCH_HEAD");
  }

  async function pair(): Promise<{ dir: string; vault: Vault; other: string; remote: Vault }> {
    const { dir, vault } = await make("git");
    await vault.upsertConcept(concept("seed"));
    const other = path.join(tmp(), "clone");
    execFileSync("git", ["clone", "-q", dir, other]);
    return { dir, vault, other, remote: await open(other) };
  }

  it("a symlink tracked in git is no note, wherever it points", async () => {
    const { dir, vault } = await make("git");
    await vault.upsertConcept(concept("seed"));
    symlinkSync("../../etc/passwd", path.join(dir, "concept", "link.md"));
    const as = { ...process.env, GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@h", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@h" };
    execFileSync("git", ["add", "concept/link.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "link"], { cwd: dir, env: as });
    await vault.reindex();
    expect(vault.getConcept("link")).toBeNull();
    expect(await vault.search({ query: "passwd" })).toEqual([]);
    expect(await refusal(vault.upsertConcept(concept("link", "see [[seed]]\n")))).toMatch(/is a symlink/);
    expect(vault.getConcept("seed")).not.toBeNull();
  });

  it("a note that arrives where a symlink is never goes through it, and lands once the link is gone", async () => {
    const { dir, vault, other, remote } = await pair();
    const outside = outsideFile();
    const link = path.join(dir, "concept", "linked.md");
    symlinkSync(outside, link);
    await remote.upsertConcept(concept("linked", "see [[seed]]\n"));
    pull(dir, other);
    for (let i = 0; i < 3; i++) await vault.reindex();
    await (await open(dir)).search({ query: "linked" });
    expect(readFileSync(outside, "utf8")).toBe(SECRET);
    expect(vault.getConcept("linked")?.body).toContain("see [[seed]]");
    rmSync(link);
    await vault.reindex();
    expect(readFileSync(link, "utf8")).toContain("see [[seed]]");
    expect(vault.rev).toBe(remote.rev);
  });

  it("a delete that arrives under a symlinked directory removes nothing outside", async () => {
    const { dir, vault, other, remote } = await pair();
    await remote.upsertConcept(concept("gone", "see [[seed]]\n"));
    await remote.upsertConcept(concept("kept", "see [[seed]]\n"));
    pull(dir, other);
    await vault.reindex();
    const away = path.join(tmp(), "away");
    renameSync(path.join(dir, "concept"), away);
    symlinkSync(away, path.join(dir, "concept"));
    await remote.deleteConcept("gone");
    pull(dir, other);
    await vault.reindex();
    await vault.reindex();
    expect(readdirSync(away).sort()).toEqual(["gone.md", "kept.md", "seed.md"]);
    // The notes behind the link are not committed as deleted.
    expect(vault.getConcept("kept")).not.toBeNull();
    expect(vault.rev).toBe(remote.rev);
    // The folder put back: the branch's delete is applied, nothing else moves.
    rmSync(path.join(dir, "concept"));
    renameSync(away, path.join(dir, "concept"));
    await vault.reindex();
    expect(readdirSync(path.join(dir, "concept")).sort()).toEqual(["kept.md", "seed.md"]);
    expect(vault.rev).toBe(remote.rev);
  });
});
