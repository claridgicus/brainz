/**
 * The task event feed over the local store (SPEC.md "Task event feed"):
 * events in append order with a byte-offset cursor, reset on a rewritten or
 * foreign cursor, filters, a torn last line, and set_lane / clear_lane.
 */
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskFeedResultSchema } from "@brainz/contracts";
import { UnknownScopeError, Vault } from "../src/index.js";

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeVault(): Promise<Vault> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-feed-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  await mkdir(path.join(dir, "concepts"), { recursive: true });
  const vault = await Vault.open(dir);
  cleanups.push(async () => vault.close());
  return vault;
}

const kinds = (r: { events: { task: string; kind: string; change?: string }[] }) =>
  r.events.map((e) => `${e.task}:${e.kind}${e.change ? `:${e.change}` : ""}`);

describe("Vault.taskFeed", () => {
  it("returns events in append order and resumes from the cursor", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "a", type: "task", taskStatus: "open", tags: ["ready"] });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "taken", takenBy: "w" });

    const first = vault.taskFeed({ limit: 2 });
    expect(taskFeedResultSchema.safeParse(first).success).toBe(true);
    expect(kinds(first)).toEqual(["t1:created", "t1:scope_added"]);
    expect(first.hasMore).toBe(true);
    const rest = vault.taskFeed({ since: first.cursor });
    expect(kinds(rest)).toEqual(["t1:edited", "t1:taken"]);
    expect(rest.events[0]).toMatchObject({ fields: ["body"] });
    expect(rest.hasMore).toBe(false);
    // Nothing new: same cursor, no events.
    const idle = vault.taskFeed({ since: rest.cursor });
    expect(idle).toEqual({ events: [], cursor: rest.cursor, hasMore: false });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", taskStatus: "done" });
    expect(kinds(vault.taskFeed({ since: rest.cursor }))).toEqual(["t1:done"]);
    // "now" is the head.
    const now = vault.taskFeed({ since: "now" });
    expect(now.events).toEqual([]);
    expect(vault.taskFeed({ since: now.cursor }).events).toEqual([]);
    // Burndown's view of the same log is lifecycle-only.
    expect(vault.taskEvents().map((e) => e.kind)).toEqual(["created", "scope_added", "taken", "done"]);
  });

  it("answers reset for a foreign, malformed or rewritten cursor", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    for (const since of ["garbage", "tf1.do.1", "tf1.log.zzzz.abc"]) {
      expect(vault.taskFeed({ since })).toEqual({ events: [], cursor: head, hasMore: false, reset: true });
    }
    // Rewrite the log (a checkout of another version): the old cursor no longer lines up.
    const log = vault.taskEventsPath;
    const raw = await readFile(log, "utf8");
    await writeFile(log, raw.replace('"t1"', '"tX"'));
    expect(vault.taskFeed({ since: head }).reset).toBe(true);
  });

  it("leaves a torn last line for the next call and skips malformed lines", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const c = vault.taskFeed().cursor;
    await appendFile(vault.taskEventsPath, "not json\n");
    await appendFile(vault.taskEventsPath, '{"at":"2026-11-20T00:00:00.000Z","task":"t1","kind":"rel');
    const page = vault.taskFeed({ since: c });
    expect(page.events).toEqual([]);
    await appendFile(vault.taskEventsPath, 'eased"}\n');
    expect(kinds(vault.taskFeed({ since: page.cursor }))).toEqual(["t1:released"]);
  });

  it("filters by tags and epic; an unknown epic throws", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { part_of: ["e1"] } });
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", type: "task", tags: ["ready"] });
    expect(new Set(vault.taskFeed({ epic: "e1" }).events.map((e) => e.task))).toEqual(new Set(["t1"]));
    expect(new Set(vault.taskFeed({ tags: ["ready"] }).events.map((e) => e.task))).toEqual(new Set(["t2"]));
    expect(() => vault.taskFeed({ epic: "ghost" })).toThrow(UnknownScopeError);
  });

  it("records decision edits for the tasks they are linked to", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const c = vault.taskFeed({ since: "now" }).cursor;
    await vault.upsertConcept({ id: "d1", title: "D1", body: "Applies to [[t1]].", type: "decision" });
    await vault.upsertConcept({ id: "d1", title: "D1", body: "Applies to [[t1]]. Revised." });
    await vault.link("t1", "d1", "governed_by");
    await vault.deleteConcept("d1");
    expect(kinds(vault.taskFeed({ since: c }))).toEqual([
      "t1:decision:created",
      "t1:decision:edited",
      "t1:edited",
      "t1:decision:deleted",
    ]);
  });
});

describe("Vault.setLane / clearLane", () => {
  it("writes the lane to frontmatter, swaps job-* tags, keeps the body and emits lane events", async () => {
    const vault = await makeVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Keep me.", type: "task", tags: ["ready"] });
    const c = vault.taskFeed({ since: "now" }).cursor;
    const set = await vault.setLane("t1", { branch: "feat", runner: "herdr" }, "running");
    expect(set.lane).toMatchObject({ branch: "feat", runner: "herdr" });
    expect(set.lane?.updatedAt).toBeTruthy();
    expect(set.tags).toEqual(["ready", "job-running"]);
    expect(set.body.trim()).toBe("Keep me.");
    const md = await readFile(set.filePath, "utf8");
    expect(md).toContain("lane:");
    expect(md).toContain("branch: feat");

    const next = await vault.setLane("t1", { gate: { status: "pass", sha: "abc" } }, "review");
    expect(next.lane).toMatchObject({ branch: "feat", gate: { status: "pass", sha: "abc" } });
    expect(next.tags).toEqual(["ready", "job-review"]);
    // A plain upsert keeps the lane.
    const edited = await vault.upsertConcept({ id: "t1", title: "T1", body: "Edited." });
    expect(edited.lane?.branch).toBe("feat");

    const cleared = await vault.clearLane("t1");
    expect(cleared.lane).toBeUndefined();
    expect(cleared.tags).toEqual(["ready"]);

    const feed = vault.taskFeed({ since: c });
    expect(kinds(feed)).toEqual([
      "t1:scope_added",
      "t1:lane",
      "t1:scope_added",
      "t1:scope_removed",
      "t1:lane",
      "t1:edited",
      "t1:scope_removed",
      "t1:lane",
    ]);
    expect(feed.events.at(-1)).toMatchObject({ kind: "lane", lane: null });
    await expect(vault.setLane("ghost", {})).rejects.toThrow(/unknown task/);
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature" });
    await expect(vault.setLane("f1", {})).rejects.toThrow(/not a task/);
  });
});
