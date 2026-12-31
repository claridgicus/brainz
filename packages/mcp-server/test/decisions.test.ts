/**
 * Decision flow on a local vault (SPEC.md "Decision flow"): inherited
 * decisions on take_task / get_concept / get_context / list_tasks,
 * decisionsSince (decisions written after the claim or the last ack) and
 * ack_decisions, and the write-path nudges. Every JSON result parses with
 * the tool's contract outputSchema.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMcpTool, type McpToolName } from "@brainz/contracts";
import { Vault, migrateVault } from "@brainz/core";
import { createServer } from "../src/server.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

let dir: string;
let vault: Vault;
let client: Client;

const pause = (ms = 15) => new Promise((r) => setTimeout(r, ms));

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

async function callJson(name: McpToolName, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(name, args);
  expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  const data = JSON.parse(result.content[0].text);
  const parsed = getMcpTool(name).outputSchema.safeParse(data);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  return data;
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "brainz-decisions-"));
  vault = await Vault.open(dir);
  const server = createServer(vault);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "decisions-test", version: "0.0.0" });
  await Promise.all([client.connect(a), server.connect(b)]);

  await vault.upsertConcept({ id: "dom", title: "Billing", body: "Money.", type: "domain" });
  await vault.upsertConcept({ id: "ep", title: "Invoices epic", body: "x", type: "epic", relations: { part_of: ["dom"] } });
  await vault.upsertConcept({ id: "feat", title: "Retry", body: "x", type: "feature", relations: { part_of: ["ep"] } });
  await vault.upsertConcept({ id: "t1", title: "Fix retry", body: "x", type: "task", relations: { part_of: ["feat"] } });
  await vault.upsertConcept({ id: "d-dom", title: "Cents only", body: "x", type: "constraint", relations: { governs: ["dom"] } });
  await vault.upsertConcept({ id: "d-ep", title: "Use queue", body: "Decided in [[ep]].", type: "decision" });
  await vault.upsertConcept({ id: "d-old", title: "Old queue", body: "x", type: "decision", relations: { governs: ["feat"] } });
  await vault.upsertConcept({ id: "d-ep2", title: "Use queue v2", body: "x", type: "decision", relations: { supersedes: ["d-old"] } });
  await pause();
});

afterAll(async () => {
  await client?.close();
  vault?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("local decision flow", () => {
  it("take_task lists inherited decisions with where they came from, folding superseded ones", async () => {
    const taken = await callJson("take_task", { id: "t1", takenBy: "w" });
    const ids = taken.decisions.map((d: { id: string }) => d.id).sort();
    expect(ids).toEqual(["d-dom", "d-ep", "d-ep2"]);
    const folded = taken.decisions.find((d: { id: string }) => d.id === "d-ep2");
    expect(folded).toMatchObject({ from: "feat", depth: 1, supersedes: ["d-old"] });
    expect(taken.decisions.find((d: { id: string }) => d.id === "d-dom")).toMatchObject({ from: "dom", depth: 3 });
    expect(taken.decisionsSince).toEqual([]);
    expect(taken.context.markdown.startsWith("## Decisions (inherited)")).toBe(true);
  });

  it("a decision written after the claim is new on get_concept and list_tasks until acked", async () => {
    await pause();
    await vault.upsertConcept({ id: "d-new", title: "Cap retries", body: "x", type: "decision", relations: { governs: ["ep"] } });
    const read = await callJson("get_concept", { id: "t1" });
    expect(read.decisionsSince).toEqual(["d-new"]);
    const listed = await callJson("list_tasks", {});
    expect(listed.tasks.find((t: { id: string }) => t.id === "t1")).toMatchObject({ decisionCount: 4, newDecisionCount: 1 });

    await pause();
    const ack = await callJson("ack_decisions", { taskId: "t1", by: "w" });
    expect(ack.acked).toEqual(["d-new"]);
    const after = await callJson("get_concept", { id: "t1" });
    expect(after.decisionsSince).toEqual([]);
    expect(after.decisionsAckedAt).toBe(ack.ackedAt);
    expect((await call("ack_decisions", { taskId: "feat" })).isError).toBe(true);
    expect((await call("ack_decisions", { taskId: "ghost" })).isError).toBe(true);
  });

  it("get_context adds the Decisions section for a task id; get_concept on a non-task has none", async () => {
    const result = await call("get_context", { ids: ["t1"], depth: 0 });
    expect(result.content[0].text).toContain("## Decisions (inherited)");
    const feat = await callJson("get_concept", { id: "feat" });
    expect(feat.decisions).toBeUndefined();
  });

  it("nudges an unlinked decision and a decision-like outcome", async () => {
    // A legacy unlinked decision (written before the orphan guard; allowOrphan is the admin escape).
    // Editing it while it stays unlinked is allowed (no new orphan) and nudges.
    await vault.upsertConcept({ id: "d-lone", title: "Retry nightly", body: "Retry.", type: "decision" }, { allowOrphan: true });
    const lone = await callJson("upsert_concept", { id: "d-lone", title: "Retry nightly", body: "Retry.", type: "decision" });
    expect(lone.warning).toMatch(/linked to nothing/);
    const linked = await callJson("upsert_concept", { id: "d-lone", title: "Retry nightly", body: "See [[feat]].", type: "decision" });
    expect(linked.warning).toBeUndefined();
    const done = await callJson("complete_task", { id: "t1", outcome: "We decided to retry nightly." });
    expect(done.warning).toMatch(/reads like a decision/);
    expect(done.suggestedScopes.map((s: { id: string }) => s.id)).toEqual(["feat", "ep", "dom"]);
  });
});

describe.each([
  ["folder", false],
  ["git", true],
])("decision requests on a local %s vault", (_name, git) => {
  it("are refused, and change nothing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "brainz-requests-"));
    if (git) await migrateVault(root, { standalone: true });
    const local = await Vault.open(root);
    const other = new Client({ name: "requests-test", version: "0.0.0" });
    try {
      await local.upsertConcept({ id: "t1", title: "Fix retry", body: "x", type: "task" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([other.connect(a), createServer(local).connect(b)]);
      const files = async () => {
        const all = await readdir(root, { recursive: true, withFileTypes: true });
        const kept = all.filter((f) => f.isFile() && !f.parentPath.includes(".brainz")).map((f) => path.join(f.parentPath, f.name));
        return Promise.all(kept.sort().map(async (f) => [f, await readFile(f, "base64")]));
      };
      const before = await files();
      const calls: [McpToolName, Record<string, unknown>][] = [
        ["ask_decision", { question: "Batch the emails?", blocks: ["t1"] }],
        ["answer_decision", { id: "decision-batch-the-emails", text: "Yes" }],
        ["get_decision", { id: "decision-batch-the-emails" }],
        ["list_decisions", {}],
      ];
      for (const [name, args] of calls) {
        const res = (await other.callTool({ name, arguments: args })) as unknown as ToolResult;
        expect(res.isError).toBe(true);
        expect(res.content[0]!.text).toContain(`${name} is not supported on local vaults yet`);
      }
      expect(await files()).toEqual(before);
      expect(local.listConcepts().map((c) => c.id)).toEqual(["t1"]);
    } finally {
      await other.close();
      local.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
