/**
 * The stdio MCP server over a git-backed vault (SPEC.md "Vault format",
 * "Task event feed"): lanes, the feed, take/complete and baseCommit, every
 * output validated against its contracts outputSchema.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMcpTool, mergeConflictSchema, type McpToolName } from "@brainz/contracts";
import { Vault, migrateVault } from "@brainz/core";
import { createServer } from "../src/server.js";

// These tests make git vaults under the temp dir. When TMPDIR sits inside a
// git checkout, that checkout must not count as their enclosing repository
// (brainz and git both honour the ceiling).
process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const DEMO_VAULT = fileURLToPath(new URL("../../../examples/demo-vault", import.meta.url));

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

let dir: string;
let vault: Vault;
let client: Client;

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

async function callJson(name: McpToolName, args: Record<string, unknown> = {}): Promise<any> {
  const result = await callTool(name, args);
  expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  const data = JSON.parse(result.content[0].text);
  const parsed = getMcpTool(name).outputSchema.safeParse(data);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  return data;
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "brainz-mcp-git-"));
  await cp(DEMO_VAULT, dir, { recursive: true, filter: (src) => !src.split(path.sep).includes(".brainz") });
  await migrateVault(dir, { standalone: true });
  vault = await Vault.open(dir);
  const server = createServer(vault);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "git-test", version: "0.0.0" });
  await Promise.all([client.connect(ct), server.connect(st)]);
});

afterAll(async () => {
  await client?.close();
  vault?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("stdio MCP on a git-backed vault", () => {
  it("runs a lane through the feed: create, take, set_lane, complete, clear_lane", async () => {
    const head = await callJson("task_events", { since: "now" });
    expect(head.cursor).toMatch(/^tf2\./);
    const created = await callJson("create_task", { title: "Ship the git store", body: "Phase 3.", domain: "auth-system" });
    const taken = await callJson("take_task", { id: created.id, takenBy: "herdr:git" });
    expect(taken.task.taskStatus).toBe("taken");
    const again = await callTool("take_task", { id: created.id, takenBy: "other" });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("already taken (by herdr:git)");
    const lane = await callJson("set_lane", { id: created.id, state: "running", lane: { branch: "feat/git", machine: "box" } });
    expect(lane.task.lane).toMatchObject({ branch: "feat/git", machine: "box" });
    expect(lane.task.tags).toContain("job-running");
    await callJson("complete_task", { id: created.id, outcome: "Landed." });
    const cleared = await callJson("clear_lane", { id: created.id });
    expect(cleared.task.lane).toBeUndefined();
    const feed = await callJson("task_events", { since: head.cursor });
    const kinds = feed.events.filter((e: any) => e.task === created.id).map((e: any) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["created", "taken", "lane", "done", "scope_added"]));
    // The lane event never carries the host.
    for (const e of feed.events.filter((x: any) => x.kind === "lane" && x.lane)) expect(e.lane.machine).toBeUndefined();
    const filtered = await callJson("task_events", { since: head.cursor, tags: ["nope-tag"] });
    expect(filtered.events).toEqual([]);
    const unknownEpic = await callTool("task_events", { epic: "no-such-epic" });
    expect(unknownEpic.isError).toBe(true);
  });

  it("uses settings another process committed from the next call, without a restart", async () => {
    const cli = await Vault.open(dir);
    try {
      await cli.configureDreaming({ cadenceHours: 72 });
      expect((await callJson("dream", { action: "status" })).cadenceHours).toBe(72);
      await cli.configureDreaming({ cadenceHours: 24 });
      expect((await callJson("dream", { action: "status" })).cadenceHours).toBe(24);
    } finally {
      cli.close();
    }
  });

  it("returns rev and merges or refuses a stale baseCommit", async () => {
    const created = await callJson("upsert_concept", { id: "rev-probe", title: "Rev probe", body: "one\ntwo\nthree\n", relations: { related_to: ["auth-system"] } });
    expect(created.rev).toMatch(/^[0-9a-f]{40}$/);
    const read = await callJson("get_concept", { id: "rev-probe" });
    expect(read.rev).toBe(created.rev);
    await callJson("upsert_concept", { id: "rev-probe", title: "Rev probe", body: "one\ntwo\nthree\nfour\n" });
    const merged = await callJson("upsert_concept", { id: "rev-probe", title: "Rev probe", body: "ONE\ntwo\nthree\n", baseCommit: read.rev });
    expect(merged.rev).not.toBe(read.rev);
    expect((await callJson("get_concept", { id: "rev-probe" })).body).toBe("ONE\ntwo\nthree\nfour\n");
    const stale = await callTool("upsert_concept", { id: "rev-probe", title: "Rev probe", body: "uno\ntwo\nthree\n", baseCommit: read.rev });
    expect(stale.isError).toBe(true);
    const text = stale.content[0].text;
    expect(text).toMatch(/^Error: /);
    const parsed = mergeConflictSchema.safeParse(JSON.parse(text.slice(text.indexOf("\n") + 1)));
    expect(parsed.success).toBe(true);
    expect((await callJson("get_concept", { id: "rev-probe" })).body).toBe("ONE\ntwo\nthree\nfour\n");
  });

  it("list_tasks flags a claim take_task would reclaim", async () => {
    const relations = { part_of: ["auth-system"] };
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await vault.upsertConcept({ id: "claim-old", title: "Old claim", body: "x", type: "task", taskStatus: "taken", takenBy: "gone", takenAt: old, relations });
    await vault.upsertConcept({ id: "claim-new", title: "New claim", body: "x", type: "task", taskStatus: "taken", takenBy: "here", takenAt: new Date().toISOString(), relations });
    const { tasks } = await callJson("list_tasks", { taskStatus: "taken" });
    const byId = new Map(tasks.map((t: any) => [t.id, t.staleClaim]));
    expect(byId.get("claim-old")).toBe(true);
    expect(byId.get("claim-new")).toBeUndefined();
  });
});
