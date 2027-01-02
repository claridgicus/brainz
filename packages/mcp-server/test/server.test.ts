import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import nodeFs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MCP_TOOLS,
  createTaskConflictSchema,
  getContextOutputSchema,
  getMcpTool,
  type McpToolName,
} from "@brainz/contracts";
import { Vault } from "@brainz/core";
import { createServer, resolveVaultDir } from "../src/server.js";

const DEMO_VAULT = fileURLToPath(
  new URL("../../../examples/demo-vault", import.meta.url),
);

type TextContent = { type: "text"; text: string };

interface ToolResult {
  content: TextContent[];
  isError?: boolean;
}

let tmpVault: string;
let vault: Vault;
let client: Client;

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

/**
 * Call a tool and parse its single JSON text block, validating it against the
 * tool's contract outputSchema — the sync guarantee between server and contracts.
 */
async function callJson(name: McpToolName, args: Record<string, unknown> = {}): Promise<any> {
  const result = await callTool(name, args);
  expect(result.isError ?? false).toBe(false);
  const data = JSON.parse(result.content[0].text);
  const parsed = getMcpTool(name).outputSchema.safeParse(data);
  expect(
    parsed.success,
    `${name} output does not match contract outputSchema: ${
      parsed.success ? "" : JSON.stringify(parsed.error.issues)
    }`,
  ).toBe(true);
  return data;
}

beforeAll(async () => {
  // Work on a throwaway copy so the example vault stays pristine.
  tmpVault = await mkdtemp(path.join(tmpdir(), "brainz-mcp-test-"));
  await cp(DEMO_VAULT, tmpVault, { recursive: true });
  await rm(path.join(tmpVault, ".brainz"), { recursive: true, force: true });

  vault = await Vault.open(tmpVault);
  const server = createServer(vault);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
});

afterAll(async () => {
  await client?.close();
  vault?.close();
  await rm(tmpVault, { recursive: true, force: true });
});

describe("tool registration", () => {
  it("exposes the spec'd tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "ack_decisions",
      "answer_decision",
      "ask_decision",
      "burndown",
      "clear_lane",
      "complete_task",
      "create_task",
      "delete_concept",
      "dream",
      "get_concept",
      "get_context",
      "get_decision",
      "get_related",
      "link_concepts",
      "list_concepts",
      "list_decisions",
      "list_tasks",
      "onboard",
      "search_concepts",
      "session_hook",
      "set_lane",
      "sync",
      "take_task",
      "task_events",
      "transition_task",
      "upsert_concept",
      "vault_stats",
    ]);
    for (const tool of tools) {
      expect(tool.description ?? "").not.toBe("");
    }
  });

  it("registrations come verbatim from the @brainz/contracts registry", async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(tools).toHaveLength(MCP_TOOLS.length);
    for (const contract of MCP_TOOLS) {
      const tool = byName.get(contract.name);
      expect(tool, contract.name).toBeDefined();
      expect(tool!.title).toBe(contract.title);
      expect(tool!.description).toBe(contract.description);
      expect(tool!.annotations).toEqual({ title: contract.title, ...contract.annotations });
    }
  });
});

describe("search_concepts", () => {
  it("returns ranked hits for a real query", async () => {
    const data = await callJson("search_concepts", { query: "lead scoring" });
    expect(data.hits.length).toBeGreaterThan(0);
    const hit = data.hits[0];
    expect(hit).toHaveProperty("id");
    expect(hit).toHaveProperty("title");
    expect(hit).toHaveProperty("type");
    expect(hit).toHaveProperty("score");
    expect(hit).toHaveProperty("snippet");
    expect(data.hits.map((h: any) => h.id)).toContain("lead-scoring");
  });

  it("returns an empty list (not an error) for garbage", async () => {
    const data = await callJson("search_concepts", { query: "zzz )))(((" });
    expect(data.hits).toEqual([]);
  });

  it("respects type filter and limit", async () => {
    // Several concepts mention Postgres, one of them a decision: dropping either option shows.
    const all = await callJson("search_concepts", { query: "postgres" });
    expect(all.hits.length).toBeGreaterThan(1);
    const typed = await callJson("search_concepts", { query: "postgres", type: "decision" });
    expect(typed.hits.map((h: { id: string }) => h.id)).toEqual(["use-jwt-sessions"]);
    const limited = await callJson("search_concepts", { query: "postgres", limit: 1 });
    expect(limited.hits).toHaveLength(1);
  });
});

describe("get_concept", () => {
  it("returns body, meta, and direct neighbors for a known id", async () => {
    const data = await callJson("get_concept", { id: "lead-scoring" });
    expect(data.id).toBe("lead-scoring");
    expect(data.title).toBe("Lead Scoring");
    expect(data.type).toBe("feature");
    expect(data.body).toContain("score");
    expect(Array.isArray(data.neighbors)).toBe(true);
    const neighborIds = data.neighbors.map((n: any) => n.id);
    expect(neighborIds).toContain("contact-model");
    expect(neighborIds).toContain("email-campaigns");
    for (const n of data.neighbors) {
      expect(typeof n.relation).toBe("string");
      expect(["in", "out"]).toContain(n.direction);
    }
  });

  it("returns isError for an unknown id", async () => {
    const result = await callTool("get_concept", { id: "does-not-exist" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("does-not-exist");
  });
});

describe("get_related", () => {
  it("traverses to the requested depth with via paths", async () => {
    const data = await callJson("get_related", { id: "auth-system", depth: 2 });
    expect(data.related.length).toBeGreaterThan(0);
    for (const node of data.related) {
      expect(node.distance).toBeGreaterThanOrEqual(1);
      expect(node.distance).toBeLessThanOrEqual(2);
      expect(node.via.length).toBeGreaterThan(0);
    }
    expect(data.related.some((n: any) => n.distance === 2)).toBe(true);
  });

  it("filters by relation names", async () => {
    const data = await callJson("get_related", {
      id: "lead-scoring",
      relations: ["depends_on"],
    });
    for (const node of data.related) {
      for (const edge of node.via) expect(edge.relation).toBe("depends_on");
    }
    expect(data.related.map((n: any) => n.id)).toContain("contact-model");
  });

  it("returns isError for an unknown id", async () => {
    const result = await callTool("get_related", { id: "nope-nope" });
    expect(result.isError).toBe(true);
  });
});

describe("get_context", () => {
  function parseBundle(result: ToolResult) {
    expect(result.isError ?? false).toBe(false);
    // Two-block convention: markdown briefing, then the JSON footer.
    expect(result.content.length).toBe(2);
    const parsed = getContextOutputSchema.safeParse(JSON.parse(result.content[1].text));
    expect(
      parsed.success,
      `get_context footer does not match contract outputSchema: ${
        parsed.success ? "" : JSON.stringify(parsed.error.issues)
      }`,
    ).toBe(true);
    return { markdown: result.content[0].text, footer: parsed.data! };
  }

  it("assembles a bundle from a query", async () => {
    const result = await callTool("get_context", { query: "authentication sessions" });
    const { markdown, footer } = parseBundle(result);
    expect(markdown).toContain("## ");
    expect(footer.included.length).toBeGreaterThan(0);
    expect(footer.approxTokens).toBeGreaterThan(0);
    expect(markdown).toContain("(auth-system)");
  });

  it("assembles a bundle from explicit ids", async () => {
    const result = await callTool("get_context", { ids: ["mrr"], depth: 0 });
    const { markdown, footer } = parseBundle(result);
    expect(footer.included).toEqual(["mrr"]);
    expect(markdown).toContain("(mrr)");
  });

  it("respects the token budget", async () => {
    const result = await callTool("get_context", {
      query: "leads contacts campaigns",
      depth: 2,
      tokenBudget: 300,
    });
    const { footer } = parseBundle(result);
    expect(footer.approxTokens).toBeLessThanOrEqual(300);
    expect(footer.truncated).toBe(true);
  });

  it("errors when neither query nor ids is given", async () => {
    const result = await callTool("get_context", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/query.*ids|ids.*query/);
  });
});

describe("upsert_concept and link_concepts", () => {
  it("round-trips an upserted concept through get_concept", async () => {
    const saved = await callJson("upsert_concept", {
      title: "Webhook Retries",
      body: "Retries use exponential backoff via the [[outbox-pattern]].",
      type: "pattern",
      product: "acme-crm",
      tags: ["reliability"],
    });
    expect(saved.id).toBe("webhook-retries");
    expect(saved.type).toBe("pattern");

    const fetched = await callJson("get_concept", { id: "webhook-retries" });
    expect(fetched.title).toBe("Webhook Retries");
    expect(fetched.body).toContain("exponential backoff");
    // The wiki-link created an edge.
    expect(fetched.neighbors.map((n: any) => n.id)).toContain("outbox-pattern");
  });

  it("errors on an empty title", async () => {
    const result = await callTool("upsert_concept", { title: "   ", body: "x" });
    expect(result.isError).toBe(true);
  });

  it("links two concepts and the edge shows up in get_related", async () => {
    const data = await callJson("link_concepts", {
      from: "webhook-retries",
      to: "rate-limiting",
      relation: "depends_on",
    });
    expect(data.ok).toBe(true);

    const related = await callJson("get_related", {
      id: "webhook-retries",
      relations: ["depends_on"],
    });
    expect(related.related.map((n: any) => n.id)).toContain("rate-limiting");
  });

  it("errors when linking from an unknown concept", async () => {
    const result = await callTool("link_concepts", { from: "ghost", to: "mrr" });
    expect(result.isError).toBe(true);
  });
});

describe("delete_concept", () => {
  it("deletes a concept and its edges, then get_concept no longer finds it", async () => {
    // Seed a concept with an outgoing wiki-link edge.
    await callJson("upsert_concept", {
      id: "junk-node",
      title: "Junk Node",
      body: "Delete me. [[mrr]]",
      type: "concept",
    });
    const before = await callJson("get_related", { id: "mrr", depth: 1 });
    expect(before.related.map((n: any) => n.id)).toContain("junk-node");

    const result = await callJson("delete_concept", { id: "junk-node" });
    expect(result).toEqual({ deleted: true, id: "junk-node" });

    // Gone from the index: get_concept errors, and the edge is gone too.
    const fetched = await callTool("get_concept", { id: "junk-node" });
    expect(fetched.isError).toBe(true);
    const after = await callJson("get_related", { id: "mrr", depth: 1 });
    expect(after.related.map((n: any) => n.id)).not.toContain("junk-node");
  });

  it("deleting a missing id is a clean no-op success (deleted:false), not an error", async () => {
    const result = await callJson("delete_concept", { id: "does-not-exist" });
    expect(result).toEqual({ deleted: false, id: "does-not-exist" });
  });
});

describe("list_concepts and vault_stats", () => {
  it("lists metas with filters", async () => {
    const all = await callJson("list_concepts", {});
    expect(all.count).toBeGreaterThanOrEqual(13);
    const decisions = await callJson("list_concepts", { type: "decision" });
    expect(decisions.count).toBeGreaterThan(0);
    for (const c of decisions.concepts) expect(c.type).toBe("decision");
  });

  it("reports vault stats with counts and embedding status", async () => {
    const stats = await callJson("vault_stats", {});
    expect(stats.concepts).toBeGreaterThanOrEqual(13);
    expect(stats.edges).toBeGreaterThan(0);
    expect(stats.products).toContain("acme-crm");
    expect(stats.byType.decision).toBeGreaterThan(0);
    // demo vault config: provider "none"
    expect(stats.embeddings).toBe("unavailable");
  });
});

describe("resources", () => {
  it("lists concepts as resources and reads one", async () => {
    const { resources } = await client.listResources();
    expect(resources.length).toBeGreaterThanOrEqual(13);
    const mrr = resources.find((r) => r.uri === "brainz://concept/mrr");
    expect(mrr).toBeDefined();

    const read = await client.readResource({ uri: "brainz://concept/mrr" });
    const text = (read.contents[0] as { text: string }).text;
    expect(text).toContain("MRR");
  });
});

describe("code areas", () => {
  it("upsert_concept round-trips codeAreas through get_concept and get_context", async () => {
    const saved = await callJson("upsert_concept", {
      title: "Session Refresh",
      body: "Rotates session tokens.",
      type: "feature",
      relations: { part_of: ["auth-system"] },
      codeAreas: ["src/auth/session.ts", "src/routes/api/**"],
    });
    expect(saved.codeAreas).toEqual(["src/auth/session.ts", "src/routes/api/**"]);

    const fetched = await callJson("get_concept", { id: "session-refresh" });
    expect(fetched.codeAreas).toEqual(["src/auth/session.ts", "src/routes/api/**"]);

    // Frontmatter stores it as code_areas.
    const raw = await (await import("node:fs/promises")).readFile(fetched.filePath, "utf8");
    expect(raw).toContain("code_areas:");

    // get_context sections carry the Code areas line.
    const result = await callTool("get_context", { ids: ["session-refresh"], depth: 0 });
    expect(result.content[0].text).toContain("Code areas: `src/auth/session.ts`, `src/routes/api/**`");
  });
});

describe("onboarding (onboard tool + nudge)", () => {
  it("un-onboarded: search_concepts carries the notice, get_context is prefixed", async () => {
    const search = await callJson("search_concepts", { query: "lead scoring" });
    expect(search.notice).toMatch(/not onboarded/);

    const ctx = await callTool("get_context", { ids: ["mrr"], depth: 0 });
    expect(ctx.content[0].text).toMatch(/^Note: this vault is not onboarded yet/);
  });

  it("start returns the playbook as one markdown block", async () => {
    const result = await callTool("onboard", { action: "start", productName: "Acme CRM" });
    expect(result.isError ?? false).toBe(false);
    expect(result.content).toHaveLength(1);
    const playbook = result.content[0].text;
    expect(playbook).toContain("Onboarding playbook — Acme CRM");
    expect(playbook).not.toContain("20–60 concepts");
    expect(playbook).toContain("200–800+ concepts");
    expect(playbook).toContain('"action": "status"');
    expect(playbook).toContain("`domain`");
    expect(playbook).toContain("realized_by");
    expect(playbook).toContain("governs");
    expect(playbook).toContain("node_modules");
  });

  it("status with an areaList returns a coverage report", async () => {
    // The demo vault's concepts carry no code_areas, so every reported area is
    // uncovered — the report shape is what matters here.
    const status = await callJson("onboard", {
      action: "status",
      areaList: ["packages/engine", "packages/core", "apps/cloud/src"],
    });
    expect(status.onboarded).toBe(false);
    expect(Array.isArray(status.coverage.covered)).toBe(true);
    expect(status.coverage.uncovered).toEqual([
      "packages/engine",
      "packages/core",
      "apps/cloud/src",
    ]);
    expect(status.coverage.coveragePct).toBe(0);
  });

  it("complete with thin coverage (areaList) is rejected, listing uncovered areas", async () => {
    const result = await callTool("onboard", {
      action: "complete",
      summary: "Barely indexed.",
      areaList: ["packages/engine", "packages/core", "apps/cloud/src"],
    });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain("onboarding looks incomplete");
    expect(text).toContain("packages/engine");
    // Gate fired before sealing — the vault is still un-onboarded.
    const status = await callJson("onboard", { action: "status" });
    expect(status.onboarded).toBe(false);
  });

  it("status reports un-onboarded with counts", async () => {
    const status = await callJson("onboard", { action: "status" });
    expect(status.onboarded).toBe(false);
    expect(status.conceptCount).toBeGreaterThanOrEqual(13);
    expect(status.byType.decision).toBeGreaterThan(0);
  });

  it("complete requires a summary", async () => {
    const result = await callTool("onboard", { action: "complete" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("summary");
  });

  it("complete stores the summary concept, persists config, and stops the nudge", async () => {
    const done = await callJson("onboard", {
      action: "complete",
      summary: "Indexed the acme-crm demo product.",
    });
    expect(done).toMatchObject({ ok: true, onboarded: true, summaryConceptId: "product-onboarding-summary" });
    // Quality signals surfaced on success. The demo vault has ≥13 concepts and
    // no `domain`-type concepts, so hasDomainConcepts is false; the lacking-
    // codeAreas count is a valid subset of the total.
    expect(done.conceptCount).toBeGreaterThanOrEqual(13);
    expect(done.conceptsLackingCodeAreas).toBeGreaterThanOrEqual(0);
    expect(done.conceptsLackingCodeAreas).toBeLessThanOrEqual(done.conceptCount);
    expect(done.hasDomainConcepts).toBe(false);
    expect(done.byType).toMatchObject({ feature: expect.any(Number) });

    const summary = await callJson("get_concept", { id: "product-onboarding-summary" });
    expect(summary.type).toBe("spec");
    expect(summary.body).toContain("acme-crm demo product");

    // onboardedAt persisted in brainz.config.json
    const fs = await import("node:fs/promises");
    const config = JSON.parse(await fs.readFile(path.join(tmpVault, "brainz.config.json"), "utf8"));
    expect(typeof config.onboardedAt).toBe("string");

    // vault_stats reports onboarded; nudges are gone.
    const stats = await callJson("vault_stats", {});
    expect(stats.onboarded).toBe(true);
    const search = await callJson("search_concepts", { query: "lead scoring" });
    expect(search.notice).toBeUndefined();
    const ctx = await callTool("get_context", { ids: ["mrr"], depth: 0 });
    expect(ctx.content[0].text.startsWith("Note: this vault is not onboarded")).toBe(false);

    const status = await callJson("onboard", { action: "status" });
    expect(status.onboarded).toBe(true);
  });

  it("start on an already-onboarded vault returns the idempotency guard, not the playbook", async () => {
    // Runs after the complete test above, so the vault is already onboarded.
    const result = await callTool("onboard", { action: "start", productName: "Acme CRM" });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain("already onboarded on");
    expect(text).toContain("duplicate concepts");
    expect(text).not.toContain("Onboarding playbook");
  });
});

describe("session defaults", () => {
  it("sends the use-Brainz-by-default instructions on initialize", () => {
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("every session");
    expect(instructions).toContain("`get_context`");
    expect(instructions).toContain("`upsert_concept`");
  });

  it("session_hook returns the playbook as one markdown block matching the contract", async () => {
    const result = await callTool("session_hook", { serverName: "acme-brain" });
    expect(result.isError ?? false).toBe(false);
    expect(result.content).toHaveLength(1);
    const playbook = result.content[0].text;
    expect(getMcpTool("session_hook").outputSchema.safeParse(playbook).success).toBe(true);
    expect(playbook).toMatch(/^# Session hook playbook/);
    expect(playbook).toContain("`acme-brain` MCP server");
    expect(playbook).toContain('"SessionStart"');
    expect(playbook).toContain("AGENTS.md");
  });

  it("session_hook {client} narrows to one harness", async () => {
    const result = await callTool("session_hook", { client: "other" });
    expect(result.content[0].text).not.toContain('"SessionStart"');
  });
});

describe("sync (drift playbook + staleness)", () => {
  // Runs after the onboarding block above, so the shared vault is onboarded and
  // freshly synced (onboarding is the initial sync point).
  it("start returns the DRIFT playbook (not the onboarding playbook)", async () => {
    const result = await callTool("sync", { action: "start", productName: "Acme CRM" });
    expect(result.isError ?? false).toBe(false);
    const playbook = result.content[0].text;
    expect(playbook).toContain("Sync playbook — Acme CRM");
    expect(playbook).not.toContain("Onboarding playbook");
    expect(playbook).toContain("Diff the codebase since the last sync");
    expect(playbook).toContain("Update stale concepts whose code_areas changed");
    expect(playbook).toContain("Index new / un-mapped work");
  });

  it("status reports onboarded, lastSyncedAt, and stale=false when fresh", async () => {
    const status = await callJson("sync", { action: "status" });
    expect(status.onboarded).toBe(true);
    expect(typeof status.lastSyncedAt).toBe("string");
    expect(status.stale).toBe(false);
  });

  it("complete APPENDS to the running summary log and re-stamps last_synced_at", async () => {
    const before = await callJson("get_concept", { id: "product-onboarding-summary" });
    expect(before.body).toContain("acme-crm demo product"); // the onboarding note
    const old = "2020-01-01T00:00:00.000Z";
    await vault.setLastSyncedAt(old);
    expect((await callJson("sync", { action: "status" })).stale).toBe(true);

    const done = await callJson("sync", {
      action: "complete",
      summary: "Re-synced the scoring domain after the ranking change.",
    });
    expect(done).toMatchObject({ ok: true, summaryConceptId: "product-onboarding-summary" });
    expect(Date.parse(done.lastSyncedAt)).toBeGreaterThan(Date.parse(old));
    expect(await callJson("sync", { action: "status" })).toMatchObject({ lastSyncedAt: done.lastSyncedAt, stale: false });

    const after = await callJson("get_concept", { id: "product-onboarding-summary" });
    // Running log: the prior onboarding note AND the new sync note both survive.
    expect(after.body).toContain("acme-crm demo product");
    expect(after.body).toContain("Re-synced the scoring domain");
    expect(after.body).toContain("## Sync ");

    const fs = await import("node:fs/promises");
    const config = JSON.parse(await fs.readFile(path.join(tmpVault, "brainz.config.json"), "utf8"));
    expect(config.lastSyncedAt).toBe(done.lastSyncedAt);
  });

  it("complete requires a summary", async () => {
    const result = await callTool("sync", { action: "complete" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("summary");
  });
});

describe("resolveVaultDir", () => {
  it("prefers --vault over env and cwd", () => {
    expect(resolveVaultDir(["--vault", "/a/b"], { BRAINZ_VAULT: "/x" })).toBe(
      path.resolve("/a/b"),
    );
    expect(resolveVaultDir(["--vault=/a/c"], { BRAINZ_VAULT: "/x" })).toBe(
      path.resolve("/a/c"),
    );
  });

  it("falls back to BRAINZ_VAULT, then cwd", () => {
    expect(resolveVaultDir([], { BRAINZ_VAULT: "/from-env" })).toBe(path.resolve("/from-env"));
    expect(resolveVaultDir([], {})).toBe(process.cwd());
  });

  it("throws when --vault has no value", () => {
    expect(() => resolveVaultDir(["--vault"], {})).toThrow();
  });
});

describe("task tools", () => {
  it("done tasks are hidden from list_tasks / list_concepts / search_concepts unless asked", async () => {
    const t = await callJson("create_task", { domain: "auth-system", title: "Hidden when done probe", body: "Zebrafish probe." });
    await callJson("complete_task", { id: t.id, outcome: "Shipped." });
    const ids = (r: { tasks?: { id: string }[]; concepts?: { id: string }[]; hits?: { id: string }[] }) =>
      (r.tasks ?? r.concepts ?? r.hits ?? []).map((x) => x.id);
    expect(ids(await callJson("list_tasks", {}))).not.toContain(t.id);
    expect(ids(await callJson("list_tasks", { includeDone: true }))).toContain(t.id);
    expect(ids(await callJson("list_tasks", { taskStatus: "done" }))).toContain(t.id);
    expect(ids(await callJson("list_concepts", { type: "task" }))).not.toContain(t.id);
    expect(ids(await callJson("list_concepts", { taskStatus: "done" }))).toContain(t.id);
    expect(ids(await callJson("search_concepts", { query: "zebrafish probe", mode: "keyword" }))).not.toContain(t.id);
    expect(ids(await callJson("search_concepts", { query: "zebrafish probe", mode: "keyword", includeDone: true }))).toContain(t.id);
  });

  it("create_task → list_tasks → take_task → complete_task round-trips", async () => {
    const created = await callJson("create_task", {
      domain: "auth-system",
      title: "Wire up billing webhooks",
      body: "Handle Stripe events.",
      tags: ["high"],
      codeAreas: ["apps/billing/src/webhooks.ts"],
    });
    expect(created.type).toBe("task");
    expect(created.taskStatus).toBe("open");

    const list = await callJson("list_tasks", { taskStatus: "open" });
    expect(list.tasks.some((t: { id: string }) => t.id === created.id)).toBe(true);

    const taken = await callJson("take_task", { id: created.id, takenBy: "fleet-7" });
    expect(taken.task.taskStatus).toBe("taken");
    expect(taken.task.takenBy).toBe("fleet-7");
    expect(typeof taken.context.markdown).toBe("string");

    // Taking it again is an isError (already taken).
    const again = await callTool("take_task", { id: created.id });
    expect(again.isError).toBe(true);

    const done = await callJson("complete_task", { id: created.id, outcome: "Shipped." });
    expect(done.task.taskStatus).toBe("done");
    expect(done.reminder).toContain("upsert_concept");
  });

  it("take_task without an id claims the oldest task, and overlapping calls claim different ones", async () => {
    // Title order is the reverse of creation order.
    const ids: string[] = [];
    for (const title of ["Zebra login repair", "Mango export button", "Apple dark theme"]) {
      const made = await callJson("create_task", { title, body: title, domain: "auth-system", force: true });
      expect(typeof made.createdAt).toBe("string");
      ids.push(made.id);
      await new Promise((r) => setTimeout(r, 5));
    }
    // Claim anything an earlier test left open, so only these three are on the pile.
    for (const t of (await callJson("list_tasks", { taskStatus: "open" })).tasks) {
      if (!ids.includes(t.id)) await callJson("take_task", { id: t.id });
    }
    const taken = await Promise.all([1, 2, 3].map((n) => callJson("take_task", { takenBy: `worker-${n}` })));
    expect(taken.map((t) => t.task.id)).toEqual(ids);
    expect(taken.map((t) => t.task.takenBy)).toEqual(["worker-1", "worker-2", "worker-3"]);
  });

  it("take_task and complete_task keep an edit made to the note's file meanwhile", async () => {
    const made = await callJson("create_task", { title: "Import spreadsheets", body: "Original scope.", domain: "auth-system", force: true });
    const append = async (line: string) =>
      writeFile(made.filePath, `${await readFile(made.filePath, "utf8")}\n${line}\n`);
    await append("Must also handle UTF-16 files.");
    expect((await callJson("take_task", { id: made.id })).body).toContain("UTF-16");
    await append("And empty rows.");
    await callJson("complete_task", { id: made.id, outcome: "Shipped." });
    const note = await readFile(made.filePath, "utf8");
    expect(note).toContain("UTF-16");
    expect(note).toContain("And empty rows.");
    expect(note).toContain("## Outcome");
  });

  it("sees notes edited, added and removed outside the server, but not through a symlink or in a dot folder", async () => {
    const found = async (query: string) =>
      (await callJson("search_concepts", { query, mode: "keyword" })).hits.map((h: { id: string }) => h.id);
    const outside = await mkdtemp(path.join(tmpdir(), "brainz-mcp-outside-"));
    try {
      const note = path.join(tmpVault, "concepts", "quokka-facts.md");
      await writeFile(note, "---\ntitle: Quokka facts\n---\nQuokkas smile. See [[auth-system]].\n");
      expect(await found("quokkas")).toEqual(["quokka-facts"]);
      await writeFile(note, "---\ntitle: Quokka facts\n---\nWombats dig. See [[auth-system]].\n");
      expect(await found("wombats")).toEqual(["quokka-facts"]);
      await rm(note);
      expect(await found("wombats")).toEqual([]);

      await writeFile(path.join(outside, "secret.md"), "---\ntitle: Secret\n---\nNumbat plans.\n");
      await symlink(outside, path.join(tmpVault, "linked"));
      await mkdir(path.join(tmpVault, ".drafts"));
      await writeFile(path.join(tmpVault, ".drafts", "d.md"), "---\ntitle: D\n---\nNumbat draft.\n");
      expect(await found("numbat")).toEqual([]);
    } finally {
      await rm(path.join(tmpVault, "linked"), { force: true });
      await rm(path.join(tmpVault, ".drafts"), { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("finds notes again after their folder was away, and an edit saved while a write runs", async () => {
    const ids = async () => (await callJson("list_concepts")).concepts.map((c: { id: string }) => c.id);
    const before = await ids();
    const concepts = path.join(tmpVault, "concepts");
    await rename(concepts, path.join(tmpVault, ".concepts"));
    try {
      expect((await ids()).length).toBeLessThan(before.length);
    } finally {
      await rename(path.join(tmpVault, ".concepts"), concepts);
    }
    expect(await ids()).toEqual(before);

    const note = (await callJson("get_concept", { id: "rate-limiting" })).filePath as string;
    const raw = await readFile(note, "utf8");
    const write = callJson("upsert_concept", { title: "Busy write", body: "See [[auth-system]]." });
    writeFileSync(note, `${raw}\nEdited while busy.\n`);
    expect((await callJson("get_concept", { id: "rate-limiting" })).body).toContain("Edited while busy.");
    await write;
    await callJson("delete_concept", { id: "busy-write" });
    await writeFile(note, raw);
  });

  it("a broken hand edit is refused by later writes, never overwritten", async () => {
    const made = await callJson("create_task", { title: "Rotate keys", body: "Quarterly.", domain: "auth-system", force: true });
    const good = await readFile(made.filePath, "utf8");
    const broken = good.replace("---\n", "---\nowner: [sam\n");
    await writeFile(made.filePath, broken);
    // Nor when the server never saw the good version.
    const unseen = path.join(tmpVault, "concepts", "never-indexed.md");
    await writeFile(unseen, broken);
    for (let i = 0; i < 2; i++) {
      for (const [name, args] of [
        ["upsert_concept", { id: made.id, title: "Rotate keys", body: "New. [[auth-system]]" }],
        ["take_task", { id: made.id }],
        ["link_concepts", { from: made.id, to: "rate-limiting" }],
        ["upsert_concept", { id: "never-indexed", title: "Never", body: "New. [[auth-system]]" }],
      ] as const) {
        expect((await callTool(name, args)).isError, name).toBe(true);
      }
    }
    expect(await readFile(made.filePath, "utf8")).toBe(broken);
    expect(await readFile(unseen, "utf8")).toBe(broken);
    // A note filed under another note's name isn't replaced either.
    await writeFile(unseen, "---\nid: some-other-note\n---\nSee [[auth-system]].\n");
    expect((await callTool("upsert_concept", { id: "never-indexed", title: "Never", body: "New. [[auth-system]]" })).isError).toBe(true);
    expect(await readFile(unseen, "utf8")).toContain("some-other-note");
    await rm(unseen);
    await writeFile(made.filePath, good);
    expect((await callJson("take_task", { id: made.id })).task.taskStatus).toBe("taken");
  });

  it("keeps its notes and what it knows of them while their folder can't be read", async () => {
    await callJson("get_concept", { id: "rate-limiting", accessedBy: "reader-1" });
    // Not chmod: root, which some test machines run as, reads the folder anyway.
    const readdirSync = nodeFs.readdirSync;
    let refused = 0;
    nodeFs.readdirSync = ((dir: string, ...rest: []) => {
      if (path.basename(dir) !== "concepts") return readdirSync(dir, ...rest);
      refused++;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }) as typeof readdirSync;
    syncBuiltinESMExports();
    try {
      await callJson("vault_stats");
    } finally {
      nodeFs.readdirSync = readdirSync;
      syncBuiltinESMExports();
    }
    expect(refused).toBeGreaterThan(0);
    expect((await callJson("get_concept", { id: "rate-limiting" })).lastAccessedBy).toBe("reader-1");
  });

  it("lists tasks without createdAt by their file's age", async () => {
    const files = ["zz-undated", "aa-undated"].map((id) => path.join(tmpVault, "concepts", `${id}.md`));
    for (const file of files) {
      await writeFile(file, "---\ntype: task\n---\nSee [[auth-system]].\n");
      await new Promise((r) => setTimeout(r, 20));
    }
    const ids = (await callJson("list_tasks")).tasks.map((t: { id: string }) => t.id);
    expect(ids.filter((id: string) => id.endsWith("-undated"))).toEqual(["zz-undated", "aa-undated"]);
    for (const file of files) await rm(file);
  });

  it("orders tasks by the moment they were created, whatever offset it is written in", async () => {
    const dates = { "aa-offset": "2026-01-02T01:00:00+10:00", "zz-offset": "2026-01-01T18:00:00Z" };
    const files = Object.entries(dates).map(([id, at]) => [path.join(tmpVault, "concepts", `${id}.md`), at] as const);
    for (const [file, at] of files) await writeFile(file, `---\ntype: task\ncreatedAt: "${at}"\n---\nSee [[auth-system]].\n`);
    const ids = (await callJson("list_tasks")).tasks.map((t: { id: string }) => t.id);
    expect(ids.filter((id: string) => id.endsWith("-offset"))).toEqual(["aa-offset", "zz-offset"]);
    for (const [file] of files) await rm(file);
  });

  it("take_task and complete_task keep a task that fails a newly added schema moving (no re-validation)", async () => {
    const created = await callJson("create_task", {
      domain: "auth-system",
      title: "Rotate the signing keys",
      body: "Before the audit.",
    });
    const set = await vault.setTypeSchema("task", {
      fields: { type: "object", properties: { priority: { type: "string" } }, required: ["priority"] },
      body: { policy: "capped", maxLength: 20 },
    });
    try {
      expect(set.violations.some((v) => v.id === created.id)).toBe(true);
      const taken = await callJson("take_task", { id: created.id, takenBy: "fleet-9" });
      expect(taken.task.taskStatus).toBe("taken");
      // The outcome pushes the body past the cap: still not re-validated.
      const done = await callJson("complete_task", { id: created.id, outcome: "Rotated every key and updated the runbook." });
      expect(done.task.taskStatus).toBe("done");
      // A plain upsert_concept of it still has to satisfy the schema.
      const refused = await callTool("upsert_concept", { id: created.id, title: "Rotate the signing keys", body: "x", type: "task" });
      expect(refused.isError).toBe(true);
    } finally {
      await vault.setTypeSchema("task", null);
    }
  });

  it("burndown reads the recorded history for an iteration scope", async () => {
    await callJson("upsert_concept", {
      id: "sprint-x",
      title: "Sprint X",
      body: "A sprint.",
      type: "iteration",
      startDate: "2026-11-02",
      endDate: "2026-11-13",
      relations: { related_to: ["lead-scoring"] },
    });
    const t = await callJson("create_task", { title: "Burn me down", body: "x", domain: "sprint-x" });
    await callJson("upsert_concept", { id: t.id, title: t.title, body: "x", estimate: 3 });
    await callJson("take_task", { id: t.id, takenBy: "fleet-9" });
    const before = await callJson("burndown", { scope: "sprint-x", unit: "points" });
    expect(before.scope).toMatchObject({ id: "sprint-x", type: "iteration", startDate: "2026-11-02" });
    expect(before.totals).toMatchObject({ scope: 3, taken: 3, done: 0 });
    expect(before.agents).toEqual([expect.objectContaining({ agent: "fleet-9", held: 1 })]);
    await callJson("complete_task", { id: t.id, outcome: "Done." });
    const after = await callJson("burndown", { scope: "sprint-x", metrics: ["cycle"] });
    expect(after.totals).toMatchObject({ scope: 1, done: 1, open: 0 });
    expect(after.cycle.byAgent[0].agent).toBe("fleet-9");
    expect(after.series).toBeUndefined();
    const kinds = vault.taskEvents().filter((e) => e.task === t.id).map((e) => e.kind);
    expect(kinds).toEqual(["created", "scope_added", "estimated", "taken", "done"]);
  });

  it("create_task's epic links the task part_of the epic, and the epic is a burndown scope", async () => {
    await callJson("upsert_concept", {
      id: "checkout-v2",
      title: "Checkout v2",
      body: "An epic.",
      type: "epic",
      relations: { related_to: ["contact-import"] },
    });
    await callJson("upsert_concept", {
      id: "pay-button",
      title: "Pay button",
      body: "A feature in the epic.",
      type: "feature",
      relations: { part_of: ["checkout-v2"] },
    });
    const direct = await callJson("create_task", { title: "Epic direct", body: "x", epic: "checkout-v2" });
    const viaFeature = await callJson("create_task", {
      title: "Epic via feature",
      body: "x",
      domain: "billing",
      realizes: ["pay-button"],
    });
    const related = await callJson("get_related", { id: direct.id, relations: ["part_of"] });
    expect(JSON.stringify(related)).toContain("checkout-v2");
    // The closure rule makes an epic a burndown scope with no epic-specific code:
    // the direct task and the one under its feature both count.
    const r = await callJson("burndown", { scope: "checkout-v2" });
    expect(r.scope).toMatchObject({ id: "checkout-v2", type: "epic" });
    expect(r.totals).toMatchObject({ scope: 2, open: 2 });
    expect(viaFeature.type).toBe("task");
  });

  it("task_events / set_lane / clear_lane need a git-backed vault: a clear isError on a folder vault", async () => {
    for (const [name, args] of [
      ["task_events", { since: "now" }],
      ["set_lane", { id: "x", state: "running" }],
      ["clear_lane", { id: "x" }],
    ] as const) {
      const result = await callTool(name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`${name} needs a git-backed vault`);
      expect(result.content[0].text).toContain("brainz migrate");
    }
  });

  it("create_task never overwrites: an existing id is refused with the conflict", async () => {
    const first = await callJson("create_task", { domain: "auth-system", title: "Guard exists probe", body: "Original body." });
    expect(first.resolution).toBe("created");
    await callJson("complete_task", { id: first.id, outcome: "Shipped." });
    const again = await callTool("create_task", { domain: "auth-system", title: "Guard exists probe", body: "Replacement." });
    expect(again.isError).toBe(true);
    const text = again.content[0].text;
    expect(text).toMatch(/^Error: .*guard-exists-probe.*never overwrites/);
    const payload = createTaskConflictSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));
    expect(payload).toMatchObject({ conflict: "exists", existing: { id: first.id, taskStatus: "done" } });
    // The done task and its outcome are intact.
    const kept = vault.getConcept(first.id)!;
    expect(kept.taskStatus).toBe("done");
    expect(kept.body).toContain("## Outcome");
    expect(kept.body).not.toContain("Replacement.");
  });

  it("create_task refuses a similar task with candidates; force creates it related_to them", async () => {
    const first = await callJson("create_task", {
      domain: "auth-system",
      title: "Stripe webhook retries drop duplicate invoice events",
      body: "Retries of the Stripe invoice webhook create duplicate invoices.",
    });
    const near = {
      domain: "auth-system",
      title: "Stripe webhook retries drop duplicate invoice events on replay",
      body: "Replayed Stripe invoice webhook retries create duplicate invoices.",
    };
    const refused = await callTool("create_task", near);
    expect(refused.isError).toBe(true);
    const text = refused.content[0].text;
    const payload = createTaskConflictSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));
    expect(payload.conflict).toBe("similar");
    if (payload.conflict !== "similar") throw new Error("unreachable");
    expect(payload.candidates[0]).toMatchObject({ id: first.id, taskStatus: "open", basis: "lexical" });
    expect(text).toMatch(/duplicateOf/);

    const forced = await callJson("create_task", { ...near, force: true });
    expect(forced).toMatchObject({ resolution: "forced", relatedTo: [first.id] });
    const rel = await callJson("get_related", { id: forced.id, relations: ["related_to"] });
    expect(JSON.stringify(rel)).toContain(first.id);
  });

  it("create_task duplicateOf appends an Also reported section, merges, and reopens only on request", async () => {
    const first = await callJson("create_task", {
      domain: "auth-system",
      title: "Guard merge target",
      body: "First report.",
      tags: ["area-a"],
      codeAreas: ["src/a.ts"],
    });
    await callJson("complete_task", { id: first.id, outcome: "Fixed." });
    const merged = await callJson("create_task", {
      title: "Guard merge second report",
      body: "Second report.",
      tags: ["area-b"],
      codeAreas: ["src/b.ts"],
      domain: "auth-system",
      duplicateOf: first.id,
    });
    expect(merged).toMatchObject({ id: first.id, resolution: "merged", reopened: false, taskStatus: "done" });
    expect(merged.tags).toEqual(["area-a", "area-b"]);
    expect(merged.codeAreas).toEqual(["src/a.ts", "src/b.ts"]);
    const body = vault.getConcept(first.id)!.body;
    expect(body).toContain("## Outcome");
    expect(body).toMatch(/## Also reported \(\d{4}-\d{2}-\d{2}\)\n\n\*\*Guard merge second report\*\*\n\nSecond report\./);
    const rel = await callJson("get_related", { id: first.id, relations: ["part_of"] });
    expect(JSON.stringify(rel)).toContain("auth-system");

    const reopened = await callJson("create_task", {
      title: "Guard merge third report",
      body: "Third.",
      duplicateOf: first.id,
      reopen: true,
    });
    expect(reopened).toMatchObject({ resolution: "merged", reopened: true, taskStatus: "open" });
    expect(reopened.doneAt).toBeUndefined();

    const missing = await callTool("create_task", { title: "x", body: "", duplicateOf: "no-such-task" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('no task with id "no-such-task"');
  });

  it("burndown on an unknown scope is an isError result", async () => {
    const result = await callTool("burndown", { scope: "no-such-scope" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("unknown burndown scope");
  });
});

describe("dream tool (local)", () => {
  it("status → run (light only without an LLM) → diary, all matching the contract", async () => {
    const status = await callJson("dream", { action: "status" });
    expect(status).toMatchObject({ enabled: true, cadenceHours: 24, llm: null, inFlight: null });

    const run = await callJson("dream", { action: "run" });
    expect(run.status).toBe("done");
    expect(run.entry.status).toBe("light-only");
    expect(run.entry.rem.status).toBe("skipped");

    const diary = await callJson("dream", { action: "diary", limit: 5 });
    expect(diary.entries[0].id).toBe(run.id);

    const configured = await callJson("dream", { action: "configure", cadenceHours: 12 });
    expect(configured.cadenceHours).toBe(12);
    expect(configured.lastEntry.id).toBe(run.id);

    const stats = await callJson("vault_stats");
    expect(stats.lastDreamAt).toBe(configured.lastDreamAt);
  });

  it("revert without an id is an isError result, not a throw", async () => {
    const result = await callTool("dream", { action: "revert" });
    expect(result.isError).toBe(true);
  });

  it("configure takes the full settings and apply needs a proposed dream", async () => {
    const configured = await callJson("dream", {
      action: "configure",
      mode: "propose",
      phases: { contradictions: false },
      caps: { maxMerges: 2 },
    });
    expect(configured.settings).toMatchObject({
      mode: "propose",
      phases: { contradictions: false, merges: true },
      caps: { maxMerges: 2 },
    });
    expect((await callTool("dream", { action: "apply" })).isError).toBe(true);
    const diary = await callJson("dream", { action: "diary", limit: 1 });
    const notPending = await callTool("dream", { action: "apply", id: diary.entries[0]?.id ?? "dream-x" });
    expect(notPending.isError).toBe(true);
    await callJson("dream", { action: "configure", mode: "apply", phases: { contradictions: true }, caps: { maxMerges: 5 } });
  });
});

describe("last accessed (SPEC.md \"Last accessed\")", () => {
  it("get_concept records the client and returns the access before it, never in the note", async () => {
    await callJson("upsert_concept", { id: "access-probe", title: "Access probe", body: "Probe.", relations: { related_to: ["mrr"] } });
    const first = await callJson("get_concept", { id: "access-probe" });
    expect(first.lastAccessedAt).toBeUndefined();
    const second = await callJson("get_concept", { id: "access-probe" });
    expect(second.lastAccessedBy).toBe("test-client");
    expect(typeof second.lastAccessedAt).toBe("string");
    const raw = await readFile(path.join(tmpVault, "concepts", "access-probe.md"), "utf8");
    expect(raw).not.toMatch(/accessed/i);
  });

  it("get_context records accessedBy on every included concept", async () => {
    await callJson("upsert_concept", { id: "access-ctx", title: "Access ctx", body: "See [[access-probe]]." });
    const result = await callTool("get_context", { ids: ["access-ctx"], depth: 1, accessedBy: "herdr:ctx" });
    expect(result.isError ?? false).toBe(false);
    const footer = getContextOutputSchema.parse(JSON.parse(result.content[1].text));
    expect(footer.included).toContain("access-ctx");
    const { concepts } = await callJson("list_concepts", {});
    const ctx = concepts.find((c: any) => c.id === "access-ctx");
    expect(ctx.lastAccessedBy).toBe("herdr:ctx");
  });

  it("list_concepts and search_concepts filter by notAccessedSince", async () => {
    await callJson("upsert_concept", {
      id: "access-never",
      title: "Access never",
      body: "Nobody reads this probe.",
      relations: { related_to: ["mrr"] },
    });
    const { concepts } = await callJson("list_concepts", { notAccessedSince: "1d" });
    const ids = concepts.map((c: any) => c.id);
    expect(ids).toContain("access-never");
    expect(ids).not.toContain("access-ctx");
    const { hits } = await callJson("search_concepts", { query: "probe", notAccessedSince: "1d" });
    expect(hits.map((h: any) => h.id)).not.toContain("access-probe");
    const bad = await callTool("list_concepts", { notAccessedSince: "whenever" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/notAccessedSince/);
  });

  it("take_task records the claimer on the task", async () => {
    await callJson("upsert_concept", {
      id: "access-task",
      title: "Access task",
      body: "Do it.",
      type: "task",
      relations: { part_of: ["auth-system"] },
    });
    const taken = await callJson("take_task", { id: "access-task", takenBy: "herdr:t" });
    expect(taken.task.lastAccessedAt).toBeUndefined();
    const { tasks } = await callJson("list_tasks", {});
    expect(tasks.find((t: any) => t.id === "access-task").lastAccessedBy).toBe("herdr:t");
  });
});

describe("transition_task (task workflows)", () => {
  it("moves a task, refuses an illegal move with the allowed list, and filters list_tasks by state", async () => {
    await vault.configureTaskWorkflow({
      states: [
        { id: "new", bucket: "open" },
        { id: "in_progress", bucket: "taken" },
        { id: "done", bucket: "done" },
        { id: "rejected", bucket: "done" },
      ],
      transitions: { new: ["in_progress", "rejected"], in_progress: ["done"] },
    });
    try {
      await callJson("upsert_concept", {
        id: "wf-ticket",
        title: "Workflow ticket",
        body: "x",
        type: "task",
        relations: { realizes: ["contact-import"] },
        refs: [{ kind: "workitem", id: "NF-9", url: "https://tickets.test/NF-9" }],
      });
      const moved = await callJson("transition_task", { id: "wf-ticket", to: "in_progress", note: "go" });
      expect(moved).toMatchObject({ from: "new", to: "in_progress" });
      expect(moved.task).toMatchObject({ state: "in_progress", taskStatus: "taken", takenBy: "test-client" });

      const refused = await callTool("transition_task", { id: "wf-ticket", to: "rejected" });
      expect(refused.isError).toBe(true);
      const details = JSON.parse(refused.content[0].text.split("\n").slice(1).join("\n"));
      expect(details).toMatchObject({ from: "in_progress", to: "rejected", allowed: ["done"] });

      const listed = await callJson("list_tasks", { state: "in_progress" });
      // Other taken tasks in the shared vault read as the taken bucket's first state too.
      expect(listed.tasks.map((t: { id: string }) => t.id)).toContain("wf-ticket");
      expect(listed.tasks.every((t: { state: string }) => t.state === "in_progress")).toBe(true);
      expect(listed.workflow.states).toHaveLength(4);

      const bad = await callTool("upsert_concept", { id: "wf-ticket", title: "Workflow ticket", body: "x", state: "ghost" });
      expect(bad.isError).toBe(true);
      expect(bad.content[0].text).toContain("fieldErrors");

      // A bad ref (unknown kind, too many refs) is a fieldErrors refusal too, not a schema error.
      const badKind = await callTool("upsert_concept", {
        id: "wf-ticket",
        title: "Workflow ticket",
        body: "x",
        refs: [{ kind: "jira", url: "https://tickets.test/NF-9" }],
      });
      expect(badKind.isError).toBe(true);
      const kindDetails = JSON.parse(badKind.content[0].text.split("\n").slice(1).join("\n"));
      expect(kindDetails.fieldErrors).toEqual([expect.objectContaining({ path: "refs/0/kind", keyword: "enum" })]);
      const tooMany = await callTool("upsert_concept", {
        id: "wf-ticket",
        title: "Workflow ticket",
        body: "x",
        refs: Array.from({ length: 21 }, (_, i) => ({ kind: "url", url: `https://a.test/${i}` })),
      });
      expect(tooMany.isError).toBe(true);
      const manyDetails = JSON.parse(tooMany.content[0].text.split("\n").slice(1).join("\n"));
      expect(manyDetails.fieldErrors).toEqual([expect.objectContaining({ path: "refs", keyword: "maxItems" })]);
    } finally {
      await vault.configureTaskWorkflow(null);
    }
  });
});
