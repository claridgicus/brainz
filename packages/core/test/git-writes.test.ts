/**
 * Git-backed vaults (SPEC.md "Vault format"): the write paths not covered by
 * git-vault.test.ts. A dream is applied as one `dream` commit planned against
 * the head (all or nothing: a note it touches that changed since the plan
 * aborts it), a dream revert is one `revert` commit that restores the tree
 * (refused over later edits), and create_task's duplicateOf merge commits
 * onto the note at the head. The near-duplicate check re-runs when the head
 * moves under it (one process here; two in git-multiprocess.test.ts).
 */
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import matter from "gray-matter";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vault, migrateVault, type DreamLlm } from "../src/index.js";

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

const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()!();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@h", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@h" },
  }).trim();
}

const note = (fm: Record<string, unknown>, body: string): string => matter.stringify(body, fm);

/** Seeded duplicates + a done task with an outcome (the folder dream tests' vault). */
const DREAM_FILES = {
  "auth.md": note({ id: "auth", title: "Auth", type: "domain" }, "Authentication domain.\n"),
  "session-refresh.md": note(
    { id: "session-refresh", title: "Session refresh", type: "feature", relations: { part_of: ["auth"] } },
    "Session tokens rotate every 15 minutes.\n",
  ),
  "session-refreshing.md": note(
    { id: "session-refreshing", title: "Session Refresh", type: "feature", code_areas: ["src/session.ts"], custom: "kept" },
    "Tokens rotate on a 15 minute schedule.\n",
  ),
  "login-flow.md": note(
    { id: "login-flow", title: "Login flow", type: "workflow", relations: { depends_on: ["session-refreshing"] } },
    "Sign in, then [[session-refreshing]] keeps you in.\n",
  ),
  "task-rate-limit.md": note(
    { id: "task-rate-limit", title: "Rate limit signups", type: "task", task_status: "done", done_at: "2026-10-20T00:00:00.000Z" },
    "Add a rate limit.\n\n## Outcome\n\nSignups are capped at 5 per IP per hour.\n",
  ),
};

const llm: DreamLlm = {
  name: "fake",
  async complete() {
    return JSON.stringify({
      merges: [{ keep: "session-refresh", drop: "session-refreshing", confidence: 0.95 }],
      promotions: [
        {
          task: "task-rate-limit",
          title: "Signup rate limit",
          type: "constraint",
          body: "Signups are capped at 5 per IP per hour.",
          confidence: 0.9,
        },
      ],
      themes: ["session lifetime"],
    });
  },
};

/** A folder vault with `files` in concepts/ (embeddings off by default), migrated to git and opened. */
async function gitVault(files: Record<string, string> = {}, provider = "none"): Promise<{ dir: string; vault: Vault }> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-gitwrites-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider } }));
  mkdirSync(path.join(dir, "concepts"));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, "concepts", name), content);
  await migrateVault(dir);
  const vault = await Vault.open(dir);
  cleanups.push(() => vault.close());
  return { dir, vault };
}

/** Each note file at the head: path → content, read through git (the store's truth). */
function headNotes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of git(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n")) {
    if (p.endsWith(".md")) out[p] = git(dir, "show", `HEAD:${p}`);
  }
  return out;
}

/** Commit subjects carrying `Brainz-Op: <op>`, newest first. */
function opCommits(dir: string, op: string): string[] {
  const log = git(dir, "log", "--format=%s", `--grep=^Brainz-Op: ${op}$`);
  return log ? log.split("\n") : [];
}

describe("dreams on a git vault", () => {
  it("applies a dream as one `dream` commit, then reverts it as one `revert` commit that restores every note", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES);
    const edgesBefore = vault.edges();
    const notesBefore = hasGit ? headNotes(dir) : {};
    const headBefore = vault.rev;

    const run = await vault.dream({ llm });
    expect(run.entry?.status).toBe("applied");
    expect(run.entry?.deep).toMatchObject({ merged: 1, promoted: 1 });
    expect(vault.rev).not.toBe(headBefore);
    expect(vault.getConcept("session-refreshing")).toBeNull();
    expect(vault.edges()).toContainEqual({ from: "login-flow", to: "session-refresh", relation: "depends_on" });
    expect(vault.getConcept("signup-rate-limit")?.type).toBe("constraint");
    if (hasGit) {
      // Every change of the sweep is in one commit, by the dream.
      expect(opCommits(dir, "dream")).toEqual(["Dream: 4 changes"]);
      const dreamCommit = git(dir, "log", "-1", "--format=%H", "--grep=^Brainz-Op: dream$");
      const touched = git(dir, "show", "--name-status", "--format=", dreamCommit).split("\n").sort();
      expect(touched).toHaveLength(4);
      expect(touched.some((l) => l.startsWith("D\t") && l.includes("session-refreshing"))).toBe(true);
      expect(touched.some((l) => l.startsWith("A\t") && l.includes("signup-rate-limit"))).toBe(true);
      expect(git(dir, "status", "--porcelain")).toBe("");
      git(dir, "fsck", "--strict");
    }

    const reverted = await vault.revertDream(run.id!);
    expect(reverted).toMatchObject({ reverted: true, restored: 4, conflicts: [] });
    expect(vault.edges()).toEqual(edgesBefore);
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
    expect(vault.getConcept("signup-rate-limit")).toBeNull();
    expect((await vault.dreamDiary())[0].status).toBe("reverted");
    if (hasGit) {
      expect(opCommits(dir, "revert")).toEqual([`Revert dream ${run.id}`]);
      // The revert is a new commit (history kept), and the notes are byte-for-byte as before the dream.
      expect(opCommits(dir, "dream")).toHaveLength(1);
      expect(headNotes(dir)).toEqual(notesBefore);
      expect(git(dir, "status", "--porcelain")).toBe("");
    }
    await expect(vault.revertDream(run.id!)).rejects.toThrow(/already reverted/);
  });

  it("aborts, committing nothing, when a note the dream touches changed at the head since it planned", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vault.beforeDreamApply = async () => {
      // The merge's survivor is edited between planning and apply.
      await vault.upsertConcept({ id: "session-refresh", title: "Session refresh", type: "feature", body: "Edited meanwhile.", relations: { part_of: ["auth"] } });
    };
    const run = await vault.dream({ llm });
    expect(run.entry?.status).toBe("nothing-applied");
    expect(run.entry?.applied).toEqual([]);
    expect(run.entry?.rejected).toMatchObject({ changed: 1 });
    expect(vault.getConcept("session-refresh")!.body).toContain("Edited meanwhile.");
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
    expect(vault.edges()).toContainEqual({ from: "login-flow", to: "session-refreshing", relation: "depends_on" });
    // The baseline did not move: the next sweep plans again.
    expect(vault.lastDreamAt).toBeNull();
    if (hasGit) {
      expect(opCommits(dir, "dream")).toEqual([]);
      expect(git(dir, "log", "-1", "--format=%B")).toContain("Brainz-Node: session-refresh");
      expect(git(dir, "status", "--porcelain")).toBe("");
    }
  });

  it("a write to a note the dream doesn't touch lands meanwhile and the dream commits on top of it", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES);
    vault.beforeDreamApply = async () => {
      await vault.upsertConcept({ id: "billing", title: "Billing", type: "domain", body: "Written meanwhile.", relations: { related_to: ["auth"] } });
    };
    const run = await vault.dream({ llm });
    expect(run.entry?.status).toBe("applied");
    expect(vault.getConcept("billing")?.body).toContain("Written meanwhile.");
    expect(vault.getConcept("session-refreshing")).toBeNull();
    if (hasGit) {
      // The dream's commit sits on top of the upsert's: neither erased the other.
      const subjects = git(dir, "log", "--format=%s").split("\n");
      expect(subjects.indexOf("Dream: 4 changes")).toBeLessThan(subjects.findIndex((s) => s.includes("billing")));
      expect(git(dir, "show", "HEAD:" + git(dir, "ls-files", "*billing.md"))).toContain("Written meanwhile.");
    }
    // Revert undoes the dream only: the meanwhile write stays.
    expect(await vault.revertDream(run.id!)).toMatchObject({ reverted: true });
    expect(vault.getConcept("billing")?.body).toContain("Written meanwhile.");
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
  });

  it("keeps the merged-away note when a concept written meanwhile links only to it (no orphan)", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vault.beforeDreamApply = async () => {
      await vault.upsertConcept({
        id: "late-flow",
        title: "Late flow",
        type: "workflow",
        body: "Written after the dream planned.",
        relations: { depends_on: ["session-refreshing"] },
      });
    };
    const run = await vault.dream({ llm });
    expect(vault.getConcept("session-refreshing")).not.toBeNull();
    expect(vault.edges()).toContainEqual({ from: "late-flow", to: "session-refreshing", relation: "depends_on" });
    expect(run.entry?.rejected).toMatchObject({ orphans: 1 });
    if (hasGit) {
      const dreamCommit = git(dir, "log", "-1", "--format=%H", "--grep=^Brainz-Op: dream$");
      expect(git(dir, "show", "--name-status", "--format=", dreamCommit)).not.toMatch(/^D\t/m);
    }
  });

  it("refuses to revert over a later edit, committing nothing, and reverts once that edit is undone", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES);
    const run = await vault.dream({ llm });
    const survivor = vault.getConcept("session-refresh")!;
    await vault.upsertConcept({ id: "session-refresh", title: "Session refresh", body: "Edited later.\n" });
    const head = vault.rev;
    expect(await vault.revertDream(run.id!)).toMatchObject({ reverted: false, restored: 0, conflicts: ["session-refresh"] });
    expect(vault.rev).toBe(head);
    expect((await vault.dreamDiary())[0].status).toBe("applied");
    if (hasGit) expect(opCommits(dir, "revert")).toEqual([]);
    // The conflict is judged on the bytes the dream wrote: restore them by hand and it reverts.
    const dreamCommit = hasGit ? git(dir, "log", "-1", "--format=%H", "--grep=^Brainz-Op: dream$") : null;
    if (dreamCommit) {
      const rel = path.relative(dir, survivor.filePath).split(path.sep).join("/");
      writeFileSync(survivor.filePath, git(dir, "show", `${dreamCommit}:${rel}`) + "\n");
      await vault.reindex();
      expect(await vault.revertDream(run.id!)).toMatchObject({ reverted: true, conflicts: [] });
      expect(vault.getConcept("session-refreshing")).not.toBeNull();
    }
  });
});

async function createdId(vault: Vault, req: Parameters<Vault["createTask"]>[0]): Promise<string> {
  const out = await vault.createTask(req);
  if (!out.ok) throw new Error(`expected a write, got ${JSON.stringify(out)}`);
  return out.task.id;
}

describe("create_task duplicate merges on a git vault", () => {
  it("a duplicateOf merge is one `edit` commit onto the task at the head", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "ops", title: "Ops", type: "domain", body: "Operations." });
    const id = await createdId(vault, { domain: "ops", title: "Graph zoom resets", body: "Original.", tags: ["ui"] });
    const before = vault.rev;
    const out = await vault.createTask({ domain: "ops", title: "Zoom jumps back", body: "Seen again.", tags: ["graph"], duplicateOf: id });
    expect(out).toMatchObject({ ok: true, resolution: "merged", task: { id } });
    const saved = vault.getConcept(id)!;
    expect(saved.body.indexOf("Original.")).toBe(0);
    expect(saved.body).toContain("**Zoom jumps back**\n\nSeen again.");
    expect(saved.tags).toEqual(["ui", "graph"]);
    // No second task was made.
    expect(vault.listConcepts({ type: "task" }).map((t) => t.id)).toEqual([id]);
    if (hasGit) {
      expect(git(dir, "rev-list", "--count", `${before}..HEAD`)).toBe("1");
      expect(git(dir, "log", "-1", "--format=%s")).toBe(`Merge a duplicate report into ${id}`);
      expect(git(dir, "log", "-1", "--format=%B")).toContain(`Brainz-Op: edit\nBrainz-Node: ${id}`);
      expect(git(dir, "status", "--porcelain")).toBe("");
    }
  });

  it("merges onto a commit made outside brainz, not the index (a hand edit committed with git survives)", async () => {
    const { dir, vault } = await gitVault();
    if (!hasGit) return;
    await vault.upsertConcept({ id: "ops", title: "Ops", type: "domain", body: "Operations." });
    const id = await createdId(vault, { domain: "ops", title: "Flaky deploy", body: "First.", tags: ["ops"] });
    const file = vault.getConcept(id)!.filePath;
    const parsed = matter(readFileSync(file, "utf8"));
    writeFileSync(file, matter.stringify(`${parsed.content.trimEnd()}\n\n## Outcome\n\nFixed by hand.\n`, { ...parsed.data, tags: ["ops", "manual"] }));
    git(dir, "commit", "-q", "-am", "outcome by hand");
    const out = await vault.createTask({ domain: "ops", title: "Deploy flaked again", body: "Again.", tags: ["ci"], duplicateOf: id });
    expect(out).toMatchObject({ ok: true, resolution: "merged" });
    const saved = vault.getConcept(id)!;
    expect(saved.body).toContain("## Outcome\n\nFixed by hand.");
    expect(saved.body).toContain("**Deploy flaked again**");
    expect(saved.tags).toEqual(["ops", "manual", "ci"]);
    expect(git(dir, "log", "--format=%s", "-2")).toBe(`Merge a duplicate report into ${id}\noutcome by hand`);
  });

  it("overlapping merges each land as their own commit and keep every report", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "ops", title: "Ops", type: "domain", body: "Operations." });
    const id = await createdId(vault, { domain: "ops", title: "Graph zoom resets", body: "Original." });
    await Promise.all(
      ["A", "B", "C"].map((r) => vault.createTask({ domain: "ops", title: `Report ${r}`, body: `From ${r}.`, duplicateOf: id })),
    );
    const body = vault.getConcept(id)!.body;
    for (const r of ["A", "B", "C"]) expect(body).toContain(`**Report ${r}**\n\nFrom ${r}.`);
    if (hasGit) expect(git(dir, "log", "--format=%s", "-3").split("\n")).toEqual(Array(3).fill(`Merge a duplicate report into ${id}`));
  });

  it("reopen on a done task opens it and clears the claim in the merge commit; a taken one stays taken", async () => {
    const { vault } = await gitVault();
    await vault.upsertConcept({ id: "ops", title: "Ops", type: "domain", body: "Operations." });
    const id = await createdId(vault, { domain: "ops", title: "Flaky deploy", body: "x" });
    await vault.takeTask({ id, takenBy: "alice" });
    const kept = await vault.createTask({ domain: "ops", title: "Again", body: "y", duplicateOf: id, reopen: true });
    expect(kept).toMatchObject({ ok: true, resolution: "merged", reopened: false });
    expect(vault.getConcept(id)).toMatchObject({ taskStatus: "taken", takenBy: "alice" });

    await vault.completeTask(id, "Fixed.");
    const again = await vault.createTask({ domain: "ops", title: "Again", body: "z", duplicateOf: id, reopen: true });
    expect(again).toMatchObject({ ok: true, reopened: true, task: { taskStatus: "open" } });
    const fm = matter(readFileSync(vault.getConcept(id)!.filePath, "utf8")).data;
    expect(fm.task_status).toBe("open");
    expect(fm.done_at).toBeUndefined();
    expect(fm.taken_by).toBeUndefined();
    expect(fm.taken_at).toBeUndefined();
  });
});

describe("the near-duplicate check on a git vault", () => {
  it("an upsert without a body keeps the body another writer just committed", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES);
    const other = await Vault.open(dir);
    cleanups.push(() => other.close());
    await other.upsertConcept({ id: "auth", title: "Auth", body: "Body B.\n" });
    const saved = await vault.upsertConcept({ id: "auth", title: "Auth", tags: ["core"] });
    expect(saved.tags).toEqual(["core"]);
    expect(saved.body.trim()).toBe("Body B.");
  });

  it.skipIf(!hasGit)("backfill embeds current notes, never the old text of one that no longer parses", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES, "cloudflare"); // no credentials: indexed, not embedded
    writeFileSync(vault.getConcept("auth")!.filePath, "---\nid: auth\ntitle: [broken\n---\nRewritten.\n");
    git(dir, "commit", "-q", "-am", "break a note");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { text } = JSON.parse(String(init?.body)) as { text: string[] };
      sent.push(...text);
      return new Response(JSON.stringify({ success: true, result: { data: text.map(() => [1, 0]) } }));
    });
    await vault.reindex();
    expect(vault.embeddingStatus).toBe("ready");
    expect(sent).toHaveLength(Object.keys(DREAM_FILES).length - 1);
    expect(sent.join()).not.toContain("Authentication domain.");
  });

  it.skipIf(!hasGit)("backfill never sends the frontmatter of a broken note an older version indexed whole", async () => {
    const { dir, vault } = await gitVault(DREAM_FILES, "cloudflare"); // no credentials: nothing embedded
    const raw = "---\ntitle: [broken\nowner: private-owner\n---\nOld body.\n";
    const file = path.join(path.dirname(vault.getConcept("auth")!.filePath), "old.md");
    writeFileSync(file, raw);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a broken note");
    await vault.reindex();
    const db = new Database(path.join(dir, ".brainz", "index.db"));
    db.prepare(
      "INSERT INTO concepts (id, title, type, status, file_path, body, hash) VALUES ('old', 'old', 'concept', 'active', ?, ?, ?)",
    ).run(file, raw, git(dir, "rev-parse", `HEAD:${path.relative(dir, file)}`));
    db.close();
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "tok");
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { text } = JSON.parse(String(init?.body)) as { text: string[] };
      sent.push(...text);
      return new Response(JSON.stringify({ success: true, result: { data: text.map(() => [1, 0]) } }));
    });
    await vault.reindex();
    expect(sent).toHaveLength(Object.keys(DREAM_FILES).length);
    expect(sent.join()).not.toContain("private-owner");
  });

  it("re-runs against the new head when another writer commits a near-duplicate under it", async () => {
    const { dir, vault } = await gitVault();
    await vault.upsertConcept({ id: "ops", title: "Ops", type: "domain", body: "Operations." });
    // A second writer on the same vault (as another process would be).
    const other = await Vault.open(dir);
    cleanups.push(() => other.close());

    // While the first create's guard searches (against the old head), the other
    // writer files a near-duplicate. The first create's commit then sees a
    // moved head, re-runs the whole guard, finds it, and is refused.
    const search = vault.search.bind(vault);
    let searches = 0;
    let raced: Awaited<ReturnType<Vault["createTask"]>> | null = null;
    vault.search = async (q) => {
      const hits = await search(q);
      if (searches++ === 0) raced = await other.createTask({ domain: "ops", title: "Invoice retry drops events", body: "" });
      return hits;
    };
    const out = await vault.createTask({ domain: "ops", title: "Invoice retry drops events on replay", body: "" });
    expect(raced).toMatchObject({ ok: true, resolution: "created", task: { id: "invoice-retry-drops-events" } });
    expect(searches).toBeGreaterThan(1);
    expect(out).toMatchObject({
      ok: false,
      conflict: { conflict: "similar", candidates: [{ id: "invoice-retry-drops-events" }] },
    });
    expect(vault.listConcepts({ type: "task" }).map((t) => t.id)).toEqual(["invoice-retry-drops-events"]);
    if (hasGit) expect(git(dir, "log", "--format=%s", "--grep=^Create task")).toBe("Create task invoice-retry-drops-events");
  });
});
