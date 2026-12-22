/**
 * Settings of a git-backed vault (SPEC.md "Git-backed vaults", "Settings are
 * the committed config"): a change committed by one process holds in the
 * others from their next call, and hand edits to brainz.config.json are
 * committed like a note's. Two Vault instances on one directory stand in for
 * two processes: they share the index and nothing in memory.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeConfig, parseConfigText } from "../src/config.js";
import { Vault, migrateVault } from "../src/index.js";

process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", ...args], { cwd, encoding: "utf8" }).trim();
}

async function open(dir: string): Promise<Vault> {
  const v = await Vault.open(dir);
  cleanups.push(() => v.close());
  return v;
}

async function gitVault(): Promise<{ dir: string; vault: Vault; file: string }> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-gitconfig-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "brainz.config.json");
  writeFileSync(file, JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  mkdirSync(path.join(dir, "concepts"));
  await migrateVault(dir);
  return { dir, file, vault: await open(dir) };
}

type Config = Record<string, any>;
const read = (file: string): Config => JSON.parse(readFileSync(file, "utf8")) as Config;
const committed = (dir: string): Config => JSON.parse(git(dir, "show", "HEAD:brainz.config.json")) as Config;
function edit(file: string, change: (config: Config) => void): void {
  const config = read(file);
  change(config);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}

describe("a committed settings change reaches every process", () => {
  it("on the next refresh, though the writer already indexed the commit", async () => {
    const { dir, vault: writer } = await gitVault();
    const reader = await open(dir);
    await writer.configureTaskGuard({ similarity: false });
    await writer.configureDreaming({ cadenceHours: 48 });
    await writer.configureTaskWorkflow({
      states: [
        { id: "todo", bucket: "open" },
        { id: "doing", bucket: "taken" },
        { id: "shipped", bucket: "done" },
      ],
    });
    // The index is shared: it is at the head before the reader looks.
    expect(reader.rev).toBe(git(dir, "rev-parse", "HEAD"));
    await reader.refresh();
    expect(reader.taskGuardSettings().similarity).toBe(false);
    expect(reader.dreamConfig().cadenceHours).toBe(48);
    expect(reader.taskWorkflow().states.map((s) => s.id)).toEqual(["todo", "doing", "shipped"]);
  });

  it("before a write plans, without a refresh", async () => {
    const { dir, vault: writer } = await gitVault();
    const other = await open(dir);
    await writer.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    await writer.setTypeSchema("feature", {
      fields: { type: "object", required: ["owner"], properties: { owner: { type: "string" } } },
    });
    await expect(
      other.upsertConcept({ id: "f", title: "F", body: "see [[hub]]", type: "feature" }),
    ).rejects.toThrow();
    expect(other.getConcept("f")).toBeNull();
  });

  it("follows a human's git commit of the config", async () => {
    const { dir, file, vault } = await gitVault();
    edit(file, (c) => (c.taskGuard = { similarity: false }));
    git(dir, "commit", "-q", "-am", "settings");
    await vault.refresh();
    expect(vault.taskGuardSettings().similarity).toBe(false);
  });

  it("switches the embedding provider in a running process", async () => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const fetchSpy = vi.fn(async (_url: string, init: RequestInit) => {
      const n = (JSON.parse(init.body as string) as { text: string[] }).text.length;
      return new Response(JSON.stringify({ success: true, result: { data: Array.from({ length: n }, () => [1, 0]) } }));
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { dir, file, vault } = await gitVault();
    const reader = await open(dir);
    const setProvider = async (provider: string): Promise<void> => {
      edit(file, (c) => (c.embedding = { provider }));
      await vault.reindex();
      await reader.refresh();
    };
    expect(reader.embeddingStatus).toBe("unavailable");
    await setProvider("cloudflare");
    expect(reader.embeddingStatus).toBe("ready");
    await reader.search({ query: "x", mode: "semantic" });
    expect(fetchSpy).toHaveBeenCalled();
    await setProvider("none");
    expect(reader.embeddingStatus).toBe("unavailable");
    fetchSpy.mockClear();
    await reader.search({ query: "x", mode: "semantic" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("tells a watcher, though the writer already indexed the commit", async () => {
    const { dir, vault: writer } = await gitVault();
    const web = await open(dir);
    const onChange = vi.fn();
    cleanups.push(web.watch(onChange));
    await writer.configureTaskGuard({ similarity: false });
    await vi.waitFor(() => expect(web.taskGuardSettings().similarity).toBe(false), { timeout: 10_000 });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 10_000 });
  });
});

describe("hand edits to brainz.config.json", () => {
  it("are committed by reindex and leave git status clean", async () => {
    const { dir, file, vault } = await gitVault();
    const other = await open(dir);
    edit(file, (c) => (c.taskGuard = { similarity: false }));
    const before = git(dir, "rev-list", "--count", "HEAD");
    // Until it is committed the edit is nobody's setting.
    await other.refresh();
    expect(other.taskGuardSettings().similarity).toBe(true);
    await vault.reindex();
    expect(Number(git(dir, "rev-list", "--count", "HEAD"))).toBe(Number(before) + 1);
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Commit hand edits to the vault settings");
    expect(committed(dir).taskGuard).toEqual({ similarity: false });
    expect(git(dir, "status", "--porcelain")).toBe("");
    await other.refresh();
    expect(other.taskGuardSettings().similarity).toBe(false);
  });

  it("are committed when the vault opens, in one commit with edited notes", async () => {
    const { dir, file, vault } = await gitVault();
    await vault.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    const note = vault.getConcept("hub")!.filePath;
    writeFileSync(note, readFileSync(note, "utf8").replace(/h\n$/, "changed\n"));
    edit(file, (c) => (c.dreaming = { enabled: false }));
    const fresh = await open(dir);
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Commit hand edits to 1 note and the vault settings");
    expect(fresh.dreamConfig().enabled).toBe(false);
    expect(fresh.getConcept("hub")!.body).toContain("changed");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("are committed by a watcher", async () => {
    const { dir, file, vault } = await gitVault();
    cleanups.push(vault.watch());
    await new Promise((r) => setTimeout(r, 500)); // chokidar's initial scan
    edit(file, (c) => (c.taskGuard = { similarity: false }));
    await vi.waitFor(() => expect(committed(dir).taskGuard).toEqual({ similarity: false }), { timeout: 10_000 });
  });

  it("survive a settings commit made meanwhile, and so does that commit", async () => {
    const { dir, file, vault } = await gitVault();
    await vault.configureTaskGuard({ lexicalThreshold: 0.6 });
    edit(file, (c) => {
      c.name = "renamed";
      c.taskGuard.similarity = false;
    });
    await vault.configureTaskGuard({ lexicalThreshold: 0.8 });
    await vault.setLastSyncedAt("2026-12-22T00:00:00.000Z");
    expect(read(file).name).toBe("renamed"); // the edit is still there
    await vault.reindex();
    const config = committed(dir);
    expect(config.name).toBe("renamed");
    expect(config.taskGuard).toMatchObject({ similarity: false, lexicalThreshold: 0.8 });
    expect(config.lastSyncedAt).toBe("2026-12-22T00:00:00.000Z");
    expect(read(file)).toEqual(config);
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(vault.taskGuardSettings()).toMatchObject({ similarity: false, lexicalThreshold: 0.8 });
  });

  it("put back as they were are brought up to the head, not committed", async () => {
    const { dir, file, vault } = await gitVault();
    const original = readFileSync(file, "utf8");
    edit(file, (c) => (c.name = "renamed"));
    await vault.configureTaskGuard({ similarity: false });
    writeFileSync(file, original);
    const head = git(dir, "rev-parse", "HEAD");
    await vault.reindex();
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(read(file).taskGuard.similarity).toBe(false);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("that are mangled, deleted or drop the git store are left alone and never committed", async () => {
    const { dir, file, vault } = await gitVault();
    await vault.configureTaskGuard({ similarity: false });
    const good = readFileSync(file, "utf8");
    const head = git(dir, "rev-parse", "HEAD");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    for (const bad of ['{ "name": ', "[]", JSON.stringify({ name: "t", embedding: { provider: "none" } }), null]) {
      if (bad === null) rmSync(file);
      else writeFileSync(file, bad);
      stderr.mockClear();
      await vault.reindex();
      await vault.reindex();
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
      expect(existsSync(file) ? readFileSync(file, "utf8") : null).toBe(bad);
      expect(vault.taskGuardSettings().similarity).toBe(false);
      expect(stderr).toHaveBeenCalledTimes(1); // said once, not on every pass
    }
    // Fixed: committed, along with a settings change that landed meanwhile.
    await vault.configureDreaming({ cadenceHours: 48 });
    writeFileSync(file, good.replace('"name": "t"', '"name": "fixed"'));
    await vault.reindex();
    expect(committed(dir)).toMatchObject({ name: "fixed", store: "git", dreaming: { cadenceHours: 48 } });
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("wait while HEAD is elsewhere, with the committed settings in use", async () => {
    const { dir, file } = await gitVault();
    git(dir, "checkout", "-q", "--detach");
    edit(file, (c) => (c.taskGuard = { similarity: false }));
    const detached = await open(dir);
    expect(detached.taskGuardSettings().similarity).toBe(true);
    git(dir, "switch", "-q", "main");
    await detached.reindex();
    expect(detached.taskGuardSettings().similarity).toBe(false);
    expect(committed(dir).taskGuard).toEqual({ similarity: false });
  });
});

describe("a config edited under a brainz that never committed it", () => {
  /** That state: the file differs, the synced commit is the head, no pin and no marker. */
  function asLeftByOldBrainz(dir: string): void {
    const meta = new Database(path.join(dir, ".brainz", "meta.db"));
    meta.prepare("DELETE FROM worktree_pin").run();
    meta.prepare("DELETE FROM store_state WHERE key = 'config_base_known'").run();
    expect(meta.prepare("SELECT value FROM store_state WHERE key = 'worktree_commit'").pluck().get()).toBe(git(dir, "rev-parse", "HEAD"));
    meta.close();
  }

  it("is merged onto the settings committed since, never over them", async () => {
    const { dir, file, vault } = await gitVault();
    await vault.configureTaskGuard({ similarity: false });
    edit(file, (c) => (c.name = "renamed"));
    await vault.configureDreaming({ cadenceHours: 48 });
    await vault.setTypeSchema("feature", { fields: { type: "object", properties: {} } });
    await vault.setLastSyncedAt("2026-12-22T00:00:00.000Z");
    asLeftByOldBrainz(dir);
    const before = committed(dir);
    vault.close();
    const upgraded = await open(dir);
    expect(committed(dir)).toEqual({ ...before, name: "renamed" });
    expect(before.typeSchemaVersions).toEqual({ feature: 1 });
    expect(upgraded.dreamConfig().cadenceHours).toBe(48);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("that is only an old committed version is brought up to date, not committed", async () => {
    const { dir, file, vault } = await gitVault();
    const old = readFileSync(file, "utf8");
    await vault.configureTaskGuard({ similarity: false });
    writeFileSync(file, old);
    asLeftByOldBrainz(dir);
    const head = git(dir, "rev-parse", "HEAD");
    await vault.reindex();
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(read(file).taskGuard.similarity).toBe(false);
  });

  it("after that, setting a value back to an earlier one is an ordinary edit", async () => {
    const { dir, file, vault } = await gitVault();
    const old = readFileSync(file, "utf8");
    await vault.reindex();
    await vault.configureTaskGuard({ similarity: false });
    writeFileSync(file, old);
    await vault.reindex();
    expect(committed(dir).taskGuard).toBeUndefined();
  });
});

describe("a commit without a readable config", () => {
  it("leaves the last good settings in use", async () => {
    const { dir, file, vault } = await gitVault();
    await vault.configureTaskGuard({ similarity: false });
    writeFileSync(file, "[]\n");
    git(dir, "commit", "-q", "-am", "not a config");
    await vault.refresh();
    expect(vault.taskGuardSettings().similarity).toBe(false);
    git(dir, "rm", "-q", "brainz.config.json");
    git(dir, "commit", "-q", "-m", "no config");
    await vault.refresh();
    expect(vault.taskGuardSettings().similarity).toBe(false);
  });
});

describe("mergeConfig", () => {
  it("merges setting by setting; the hand edit wins an overlap", () => {
    const base = { name: "a", gone: 1, dreaming: { cadenceHours: 24, caps: { x: 1, y: 1 } }, taskWorkflow: { states: [1], transitions: { a: [] } } };
    const ours = { name: "b", gone: 1, added: 1, dreaming: { cadenceHours: 12, caps: { x: 2, y: 1 } }, taskWorkflow: { states: [1, 2], transitions: { a: [] } } };
    const theirs = { name: "c", dreaming: { cadenceHours: 24, caps: { x: 1, y: 3 } }, taskWorkflow: { states: [1], transitions: { b: [] } } };
    expect(mergeConfig(base, ours, theirs)).toEqual({
      name: "c",
      added: 1,
      dreaming: { cadenceHours: 12, caps: { x: 2, y: 3 } },
      taskWorkflow: { states: [1], transitions: { b: [] } }, // one setting, never spliced
    });
  });

  it("keeps the highest schema version seen", () => {
    expect(
      mergeConfig({ typeSchemaVersions: { task: 1 } }, { typeSchemaVersions: { task: 3 } }, { typeSchemaVersions: { task: 2 } }),
    ).toEqual({ typeSchemaVersions: { task: 3 } });
  });

  it("keeps a schema version counter the hand edit dropped", () => {
    expect(mergeConfig({ typeSchemaVersions: { task: 1 } }, { typeSchemaVersions: { task: 2 } }, {})).toEqual({
      typeSchemaVersions: { task: 2 },
    });
  });

  it("reads only a JSON object as a config", () => {
    expect(parseConfigText('{"a":1}')).toEqual({ a: 1 });
    for (const bad of [null, "", "{", "null", "[]", '"x"']) expect(parseConfigText(bad)).toBeNull();
  });
});
