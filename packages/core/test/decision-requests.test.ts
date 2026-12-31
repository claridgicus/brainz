/**
 * Decision requests on local vaults (SPEC.md "Decision requests"): the same
 * behaviour on a folder and a git-backed vault, and the git vault's
 * `decision_answered` event, derived from the commit that answered.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionRequestError, TypeSchemaError, Vault, migrateVault } from "../src/index.js";

/** Runs once, between a folder write's first look at the note and the write itself. */
const race = vi.hoisted(() => ({ beforeWrite: null as (() => Promise<void>) | null }));
vi.mock("node:fs/promises", async (original) => {
  const fsp = await original<typeof import("node:fs/promises")>();
  return {
    ...fsp,
    mkdir: async (...args: Parameters<typeof fsp.mkdir>) => {
      const hook = race.beforeWrite;
      race.beforeWrite = null;
      await hook?.();
      return fsp.mkdir(...args);
    },
  };
});

/** While full, a write to a file gets half its content down and fails, as on a full disk. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (!disk.full) return fs.writeFileSync(...args);
      const text = String(args[1]);
      fs.writeFileSync(args[0], text.slice(0, text.length / 2), args[2]);
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    },
  };
});

process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

async function seeded(git: boolean): Promise<{ dir: string; vault: Vault }> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-requests-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  mkdirSync(path.join(dir, "concepts"));
  if (git) await migrateVault(dir);
  const vault = await Vault.open(dir);
  cleanups.push(() => vault.close());
  await vault.upsertConcept({ id: "feat", title: "Billing", body: "x", type: "feature" });
  await vault.upsertConcept({ id: "t1", title: "Retry", body: "x", type: "task", relations: { part_of: ["feat"] } });
  await vault.upsertConcept({ id: "t2", title: "Refund", body: "x", type: "task", relations: { part_of: ["feat"] } });
  return { dir, vault };
}

const ASK = {
  question: "Split the bill?",
  options: [
    { id: "yes", label: "Split it" },
    { id: "no", label: "Keep one" },
  ],
  askedBy: "lane-a",
  blocks: ["t1"],
};

describe.each([
  ["folder", false],
  ["git", true],
])("decision requests on a %s vault", (_name, git) => {
  it("asks, stays out of decision flow while pending, and flows once answered", async () => {
    const { vault } = await seeded(git);
    const { decision, existing } = await vault.askDecision(ASK);
    expect(existing).toBe(false);
    expect(decision).toMatchObject({ id: "decision-split-the-bill", state: "pending", askedBy: "lane-a", blocks: ["t1"] });
    expect(vault.getConcept(decision.id)).toMatchObject({ type: "decision", status: "draft" });
    expect(vault.taskDecisions("t1")!.decisionsTotal).toBe(0);
    expect(vault.listDecisions({ state: "pending" }).total).toBe(1);

    const answered = await vault.answerDecision({ id: decision.id, option: "yes", by: "Jo" });
    expect(answered.decision).toMatchObject({ state: "answered", answer: { option: "yes", by: "Jo" } });
    expect(vault.getConcept(decision.id)!.status).toBe("active");
    expect(vault.taskDecisions("t1")!.decisions.map((d) => d.title)).toEqual(["Split the bill? → Split it"]);
    expect(vault.getDecision(decision.id).body).toContain("Answered by Jo");
    expect(vault.listDecisions({ state: "pending" }).total).toBe(0);
  });

  it("returns the standing request for a repeated ask, even two at once", async () => {
    const { vault } = await seeded(git);
    const both = await Promise.all([vault.askDecision(ASK), vault.askDecision({ ...ASK, question: "split the  BILL?" })]);
    expect(both.map((r) => r.existing).sort()).toEqual([false, true]);
    expect(new Set(both.map((r) => r.decision.id)).size).toBe(1);
    const other = await vault.askDecision({ ...ASK, askedBy: "lane-b" });
    expect(other).toMatchObject({ existing: false, decision: { id: "decision-split-the-bill-2" } });
  });

  it("refuses a second, different answer, unknown ids and an unlinked ask", async () => {
    const { vault } = await seeded(git);
    const { decision } = await vault.askDecision(ASK);
    await vault.answerDecision({ id: decision.id, option: "yes" });
    await vault.answerDecision({ id: decision.id, option: "yes" });
    await expect(vault.answerDecision({ id: decision.id, option: "no" })).rejects.toBeInstanceOf(DecisionRequestError);
    await expect(vault.answerDecision({ id: "feat", text: "x" })).rejects.toThrow("not a decision request");
    await expect(vault.askDecision({ ...ASK, question: "Other?", blocks: ["ghost"] })).rejects.toThrow("unknown concept: ghost");
    await expect(vault.askDecision({ question: "Zzz qqq?", askedBy: "x" })).rejects.toMatchObject({ code: "unlinked", suggestions: [] });
  });

  it("keeps the request through ordinary edits and refuses a forged answer", async () => {
    const { vault } = await seeded(git);
    const { decision } = await vault.askDecision(ASK);
    const read = vault.getConcept(decision.id)!;
    await vault.upsertConcept({ id: decision.id, title: read.title, body: `More.\n\n${read.body}`, fields: { owner: "x" } });
    expect(vault.getConcept(decision.id)!.fields).toMatchObject({ owner: "x", decisionRequest: { question: ASK.question } });
    await vault.upsertConcept({ id: decision.id, title: read.title, body: read.body, fields: null });
    expect(vault.getDecision(decision.id).decision.state).toBe("pending");
    const { id: _id, title: _title, state: _state, ...request } = vault.getDecision(decision.id).decision;
    await expect(
      vault.upsertConcept({
        id: decision.id,
        title: read.title,
        body: read.body,
        fields: { decisionRequest: { ...request, answer: { option: "yes", by: "Jo", at: request.askedAt } } },
      }),
    ).rejects.toBeInstanceOf(TypeSchemaError);
    await expect(
      vault.upsertConcept({ id: decision.id, title: read.title, body: read.body, type: "constraint" }),
    ).rejects.toThrow("stays a decision");
    expect(vault.getDecision(decision.id).decision.state).toBe("pending");
  });

  it("files one request and records one answer when two vaults on the folder race", async () => {
    const { dir, vault } = await seeded(git);
    const other = await Vault.open(dir);
    cleanups.push(() => other.close());
    const asked = await Promise.all([vault.askDecision(ASK), other.askDecision(ASK), other.askDecision({ ...ASK, askedBy: "lane-b" })]);
    expect(asked.map((r) => r.existing).filter(Boolean)).toHaveLength(1);
    expect(vault.listDecisions().total).toBe(2);
    const id = asked[0].decision.id;
    const answers = await Promise.allSettled([
      vault.answerDecision({ id, option: "yes" }),
      other.answerDecision({ id, option: "no" }),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const kept = answers.find((r) => r.status === "fulfilled")!.value.decision;
    expect(vault.getDecision(id).decision).toEqual(kept);
    expect(other.getDecision(id).decision).toEqual(kept);
  });

  it("never writes over a file that holds another concept", async () => {
    const { dir, vault } = await seeded(git);
    const file = path.join(dir, git ? "decision" : "concepts", "decision-split-the-bill.md");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "---\nid: archive\ntitle: Archive\ntype: concept\n---\nSee [[feat]].\n");
    await vault.reindex();
    expect((await vault.askDecision(ASK)).decision.id).toBe("decision-split-the-bill-2");
    await vault.reindex();
    expect(vault.getConcept("archive")!.body).toContain("See [[feat]]");
  });

  it("asks and answers under a decision schema the request can't fill in, and reports it", async () => {
    const { vault } = await seeded(git);
    const fields = { type: "object" as const, properties: { owner: { type: "string" as const } }, required: ["owner"], additionalProperties: false };
    await vault.setTypeSchema("decision", { version: 1, fields });
    const { decision } = await vault.askDecision(ASK);
    expect((await vault.answerDecision({ id: decision.id, option: "yes" })).decision.state).toBe("answered");
    expect(vault.schemaViolations("decision").violations[0]!.errors).toHaveLength(1);
    const read = vault.getConcept(decision.id)!;
    await vault.upsertConcept({ id: decision.id, title: read.title, body: read.body, fields: { owner: "Jo" } });
    expect(vault.schemaViolations("decision").count).toBe(0);
  });
});

describe("a folder vault's files, changed behind its index", () => {
  it("answers the note as it is on disk, and refuses one it can't read", async () => {
    const { vault } = await seeded(false);
    const { decision } = await vault.askDecision(ASK);
    const { filePath } = vault.getConcept(decision.id)!;
    writeFileSync(filePath, readFileSync(filePath, "utf8").replace("## Answer", "Because of May.\n\n## Answer"));
    await vault.answerDecision({ id: decision.id, option: "yes" });
    expect(readFileSync(filePath, "utf8")).toMatch(/Because of May\.\n\n## Answer\n\n\*\*Split it/);

    const second = await vault.askDecision({ ...ASK, askedBy: "lane-b" });
    const file = vault.getConcept(second.decision.id)!.filePath;
    writeFileSync(file, "---\ntitle: [broken\n---\nHalf an edit.\n");
    await expect(vault.answerDecision({ id: second.decision.id, option: "yes" })).rejects.toBeInstanceOf(DecisionRequestError);
    expect(readFileSync(file, "utf8")).toContain("Half an edit.");
  });

  it("keeps an edit saved, and indexed by another process, while the answer is being written", async () => {
    const { dir, vault } = await seeded(false);
    const { decision } = await vault.askDecision(ASK);
    const { filePath } = vault.getConcept(decision.id)!;
    const other = await Vault.open(dir);
    cleanups.push(() => other.close());
    race.beforeWrite = async () => {
      writeFileSync(filePath, readFileSync(filePath, "utf8").replace("## Answer", "Because of May.\n\n## Answer"));
      await other.reindex();
    };
    await vault.answerDecision({ id: decision.id, option: "yes" });
    expect(race.beforeWrite).toBeNull();
    const note = readFileSync(filePath, "utf8");
    expect(note).toContain("Because of May.");
    expect(note).toContain("Answered by");
  });

  it("keeps an edit another process indexes while the answer is being planned", async () => {
    const { dir, vault } = await seeded(false);
    const { decision } = await vault.askDecision(ASK);
    const { filePath } = vault.getConcept(decision.id)!;
    const prepare = Database.prototype.prepare;
    let raced = false;
    // The other process saves and indexes right after the answer's first read of the note.
    const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      const stmt = prepare.call(this, sql);
      if (raced || !/^SELECT \* FROM concepts WHERE id = \?/.test(sql)) return stmt;
      const get = stmt.get.bind(stmt);
      stmt.get = (...args: unknown[]) => {
        const row = get(...args);
        if (raced) return row;
        raced = true;
        const edited = readFileSync(filePath, "utf8").replace("## Answer", "Because of May.\n\n## Answer");
        writeFileSync(filePath, edited);
        const other = new Database(path.join(dir, ".brainz", "index.db"));
        const body = edited.slice(edited.indexOf("---\n", 4) + 4).trimStart();
        prepare
          .call(other, "UPDATE concepts SET body = ?, hash = ? WHERE id = ?")
          .run(body, createHash("sha256").update(edited).digest("hex"), decision.id);
        other.close();
        return row;
      };
      return stmt;
    } as typeof prepare);
    try {
      await vault.answerDecision({ id: decision.id, option: "yes" });
    } finally {
      spy.mockRestore();
    }
    expect(raced).toBe(true);
    const note = readFileSync(filePath, "utf8");
    expect(note).toContain("Because of May.");
    expect(note).toContain("Answered by");
  });

  it("leaves the note whole, and no scraps, when the disk fills during a write", async () => {
    const { dir, vault } = await seeded(false);
    const { decision } = await vault.askDecision(ASK);
    const { filePath } = vault.getConcept(decision.id)!;
    const before = readFileSync(filePath, "utf8");
    const files = readdirSync(path.join(dir, "concepts")).sort();
    disk.full = true;
    try {
      await expect(vault.answerDecision({ id: decision.id, option: "yes" })).rejects.toThrow("ENOSPC");
      await expect(vault.askDecision({ ...ASK, askedBy: "lane-b" })).rejects.toThrow("ENOSPC");
      await expect(vault.upsertConcept({ id: decision.id, title: "Edited", body: "Edited." })).rejects.toThrow("ENOSPC");
    } finally {
      disk.full = false;
    }
    expect(readFileSync(filePath, "utf8")).toBe(before);
    expect(readdirSync(path.join(dir, "concepts")).sort()).toEqual(files);
    expect((await vault.answerDecision({ id: decision.id, option: "yes" })).decision.state).toBe("answered");
  });

  it("finds a request whose write was never indexed instead of filing it again", async () => {
    const { dir, vault } = await seeded(false);
    const { decision } = await vault.askDecision(ASK);
    const { filePath } = vault.getConcept(decision.id)!;
    const written = readFileSync(filePath, "utf8");
    rmSync(filePath);
    await vault.reindex();
    writeFileSync(filePath, written);
    expect(await vault.askDecision(ASK)).toMatchObject({ existing: true, decision: { id: decision.id } });
    expect(existsSync(path.join(dir, "concepts", `${decision.id}-2.md`))).toBe(false);
  });
});

describe("a git vault's ask never takes a path something else holds", () => {
  const taken = "decision/decision-split-the-bill.md/notes.txt";
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  const put = (dir: string, rel: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), "Keep me.\n");
  };

  it("moves on from a tracked directory of that name", async () => {
    const { dir, vault } = await seeded(true);
    put(dir, taken);
    git(dir, "add", taken);
    git(dir, "commit", "-q", "-m", "notes", "--", taken);
    expect((await vault.askDecision(ASK)).decision.id).toBe("decision-split-the-bill-2");
    expect(git(dir, "show", `HEAD:${taken}`)).toBe("Keep me.\n");
    expect(readFileSync(path.join(dir, taken), "utf8")).toBe("Keep me.\n");
  });

  it("moves on from one that is only staged, or only on disk", async () => {
    const { dir, vault } = await seeded(true);
    put(dir, taken);
    git(dir, "add", taken);
    rmSync(path.join(dir, "decision"), { recursive: true });
    expect((await vault.askDecision(ASK)).decision.id).toBe("decision-split-the-bill-2");
    expect(git(dir, "show", `:${taken}`)).toBe("Keep me.\n");
    const onDisk = "decision/decision-other.md/notes.txt";
    put(dir, onDisk);
    expect((await vault.askDecision({ ...ASK, question: "Other?" })).decision.id).toBe("decision-other-2");
    expect(readFileSync(path.join(dir, onDisk), "utf8")).toBe("Keep me.\n");
  });

  it("refuses when a file sits where the decision folder goes", async () => {
    const { dir, vault } = await seeded(true);
    put(dir, "decision");
    await expect(vault.askDecision(ASK)).rejects.toMatchObject({ code: "conflict" });
    git(dir, "add", "decision");
    git(dir, "commit", "-q", "-m", "file", "--", "decision");
    rmSync(path.join(dir, "decision"));
    await expect(vault.askDecision(ASK)).rejects.toMatchObject({ code: "conflict" });
    expect(git(dir, "show", "HEAD:decision")).toBe("Keep me.\n");
    expect(vault.listDecisions().total).toBe(0);
  });
});

describe("the git vault's feed", () => {
  it("carries decision_answered to the blocked task, then the decision; a rebuild derives the same", async () => {
    const { dir, vault } = await seeded(true);
    const { cursor } = await vault.taskFeed({ since: "now" });
    const { decision } = await vault.askDecision({ ...ASK, governs: ["feat"] });
    expect((await vault.taskFeed({ since: cursor })).events).toEqual([]);
    await vault.answerDecision({ id: decision.id, text: "Ask again in May", note: "Budget", by: "Jo" });
    const { events } = await vault.taskFeed({ since: cursor });
    expect(events.map(({ at: _at, ...e }) => e)).toEqual([
      {
        task: "t1", kind: "decision_answered", concept: decision.id, by: "Jo", askedBy: "lane-a",
        text: "Ask again in May", note: "Budget",
      },
      { task: "t1", kind: "decision", concept: decision.id, change: "created" },
      { task: "t2", kind: "decision", concept: decision.id, change: "created", via: "feat" },
    ]);
    vault.close();
    rmSync(path.join(dir, ".brainz", "index.db"), { force: true });
    const again = await Vault.open(dir);
    cleanups.push(() => again.close());
    expect((await again.taskFeed({ since: cursor })).events).toEqual(events);
    again.close();
    // An index a version without decision requests built from the same commits.
    const db = new Database(path.join(dir, ".brainz", "index.db"));
    expect(db.prepare("DELETE FROM git_event WHERE kind = 'decision_answered'").run().changes).toBe(1);
    db.prepare("UPDATE git_state SET value = '2' WHERE key = 'history_rules'").run();
    db.close();
    const upgraded = await Vault.open(dir);
    cleanups.push(() => upgraded.close());
    expect((await upgraded.taskFeed({ since: cursor })).events).toEqual(events);
  });
});
