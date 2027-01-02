/**
 * Error/edge paths of the remote MCP handler map that mcp.test.ts leaves
 * open: link_concepts (happy + 404), get_related 404, DO failures surfacing
 * as isError (never protocol errors), and get_context budget/truncation
 * passthrough with explicit ids.
 *
 * Failures are matched whole, "Error: " included: the MCP SDK also turns a
 * thrown error into isError, but with the bare message, so only the prefix
 * shows that the handler's own guarded() caught it.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getMcpTool, linkConceptsOutputSchema } from "@brainz/contracts";
import { DEFAULT_TASK_GUARD_SETTINGS, DEFAULT_TASK_WORKFLOW, normalizeDreamSettings } from "@brainz/engine";
import { describe, expect, it } from "vitest";
import { buildMcpServer } from "./mcp";
import { VaultDoError, type VaultClient } from "./vault-client";

const META = {
  id: "auth-system",
  title: "Auth system",
  type: "feature" as const,
  status: "active" as const,
  tags: [] as string[],
};

/** A vault whose write/traverse calls fail like the real DO does. */
function vaultWith(overrides: Partial<VaultClient>): VaultClient {
  const notFound = (what: string) => {
    throw new VaultDoError(`no concept with id "${what}"`, 404);
  };
  const base: VaultClient = {
    upsertConcept: async (input) => ({
      concept: { ...META, id: input.id ?? "auth-system", title: input.title, body: input.body },
    }),
    deleteConcept: async () => ({ ok: true, deleted: true }),
    getConcept: async () => ({ concept: null }),
    list: async () => ({ count: 0, concepts: [] }),
    search: async () => ({ hits: [] }),
    related: async () => notFound("ghost"),
    graph: async () => ({ nodes: [], edges: [], types: [] }),
    listTypes: async () => ({ types: [] }),
    typeViolations: async (key: string) => ({ type: key, schemaVersion: null, count: 0, violations: [] }),
    createType: async () => notFound("types unsupported in this fake"),
    updateType: async () => notFound("types unsupported in this fake"),
    deleteType: async () => ({ ok: true, deleted: false }),
    context: async (args) => ({
      markdown: `## Auth system (auth-system)\n\nBody for ${JSON.stringify(args.ids)}.`,
      included: [META],
      truncated: true,
      approxTokens: 29,
    }),
    stats: async () => ({
      concepts: 0,
      edges: 0,
      products: [],
      tags: [],
      byType: {},
      onboarded: true,
      openTasks: 0,
      orphans: 0,
      orphanIds: [],
      embeddings: "unavailable",
      keywordIndex: "like",
    }),
    listTasks: async () => ({ count: 0, tasks: [] }),
    takeTask: async () => {
      throw new VaultDoError("no open tasks to take", 400);
    },
    completeTask: async () => notFound("ghost"),
    reopenTask: async () => notFound("ghost"),
    createTask: async () => {
      throw new VaultDoError("VaultDO createTask failed", 500);
    },
    taskGuard: async () => DEFAULT_TASK_GUARD_SETTINGS,
    configureTaskGuard: async () => DEFAULT_TASK_GUARD_SETTINGS,
    attachOrphans: async () => ({ dryRun: true, orphans: 0, linked: [], ambiguous: [], unmatched: [] }),
    ensureSystemConcept: async () => ({ created: false }),
    onboarding: async () => ({ onboardedAt: "2026-07-10T00:00:00.000Z" }),
    setOnboardedAt: async (at) => ({ ok: true, onboardedAt: at }),
    syncState: async () => ({ lastSyncedAt: "2026-07-10T00:00:00.000Z" }),
    setLastSyncedAt: async (at) => ({ ok: true, lastSyncedAt: at }),
    link: async ({ from, to, relation }) => ({ ok: true, from, to, relation: relation ?? "related_to" }),
    destroy: async () => ({ ok: true }),
    dreamStatus: async () => DREAM_STATUS,
    dreamRun: async () => ({ status: "idle", id: null }),
    dreamDiary: async () => ({ count: 0, entries: [] }),
    dreamRevert: async (id) => notFound(id),
    dreamConfigure: async () => DREAM_STATUS,
    dreamApply: async (id) => notFound(id),
    setMembership: async (args) => notFound(args.id),
    burndown: async () => notFound("burndown unsupported in this fake"),
    taskFeed: async () => notFound("feed unsupported in this fake"),
    setLane: async (args) => notFound(args.id),
    clearLane: async (args) => notFound(args.id),
    taskDecisions: async (args) => notFound(args.id),
    ackDecisions: async (args) => notFound(args.id),
    askDecision: async () => notFound("d"),
    getDecision: async (args) => notFound(args.id),
    inboxDecisions: async () => ({ total: 0, waiting: [], hidden: [] }),
    listDecisions: async () => ({ total: 0, decisions: [] }),
    answerDecision: async (args) => notFound(args.id),
    transitionTask: async (args) => notFound(args.id),
    taskWorkflow: async () => ({ workflow: DEFAULT_TASK_WORKFLOW, isDefault: true }),
    configureTaskWorkflow: async () => ({ workflow: DEFAULT_TASK_WORKFLOW, isDefault: true }),
  };
  return { ...base, ...overrides };
}

const DREAM_STATUS = {
  enabled: true,
  cadenceHours: 24,
  settings: normalizeDreamSettings(undefined),
  lastDreamAt: null,
  nextDreamAt: null,
  inFlight: null,
  llm: null,
};

async function connect(vault: VaultClient): Promise<Client> {
  const server = buildMcpServer(vault);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function texts(result: Awaited<ReturnType<Client["callTool"]>>): string[] {
  return (result.content as { type: string; text: string }[])
    .filter((c) => c.type === "text")
    .map((c) => c.text);
}

describe("link_concepts", () => {
  it("happy path parses with the contract outputSchema (default relation applied)", async () => {
    const client = await connect(vaultWith({}));
    const result = await client.callTool({ name: "link_concepts", arguments: { from: "a", to: "b" } });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(texts(result)[0]);
    expect(linkConceptsOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload).toEqual({ ok: true, from: "a", to: "b", relation: "related_to" });
  });

  it("unknown source concept (DO 404) → isError result, not a protocol error", async () => {
    const client = await connect(
      vaultWith({
        link: async () => {
          throw new VaultDoError('no concept with id "nope"', 404);
        },
      }),
    );
    const result = await client.callTool({
      name: "link_concepts",
      arguments: { from: "nope", to: "b" },
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe('Error: no concept with id "nope"');
  });
});

describe("get_related error paths", () => {
  it("unknown id (DO 404) → isError with the DO message", async () => {
    const client = await connect(vaultWith({}));
    const result = await client.callTool({ name: "get_related", arguments: { id: "ghost" } });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe('Error: no concept with id "ghost"');
  });

  it("non-404 DO failures also become isError (guarded), never thrown", async () => {
    const client = await connect(
      vaultWith({
        related: async () => {
          throw new VaultDoError("vault storage unavailable", 500);
        },
      }),
    );
    const result = await client.callTool({ name: "get_related", arguments: { id: "x" } });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe("Error: vault storage unavailable");
  });
});

describe("DO failures on other tools stay inside the MCP boundary", () => {
  it("upsert_concept failure → isError", async () => {
    const client = await connect(
      vaultWith({
        upsertConcept: async () => {
          throw new VaultDoError("title must be a non-empty string", 400);
        },
      }),
    );
    const result = await client.callTool({
      name: "upsert_concept",
      arguments: { title: " ", body: "x" },
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe("Error: title must be a non-empty string");
  });

  it("create_task DO failure (e.g. a concurrent create) → isError, never thrown", async () => {
    const client = await connect(
      vaultWith({
        createTask: async () => {
          throw new VaultDoError('a concept with id "t" was created concurrently; create_task never overwrites', 409);
        },
      }),
    );
    const result = await client.callTool({ name: "create_task", arguments: { title: "T", body: "x" } });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe('Error: a concept with id "t" was created concurrently; create_task never overwrites');
  });

  it("vault_stats failure → isError", async () => {
    const client = await connect(
      vaultWith({
        stats: async () => {
          throw new Error("D1 exploded");
        },
      }),
    );
    const result = await client.callTool({ name: "vault_stats", arguments: {} });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe("Error: D1 exploded");
  });
});

describe("get_context passthrough", () => {
  it("explicit ids reach the vault and the footer mirrors the bundle's truncation/budget numbers", async () => {
    let seen: unknown;
    const client = await connect(
      vaultWith({
        context: async (args) => {
          seen = args;
          return {
            markdown: "## Auth system (auth-system)\n\nBody.",
            included: [META],
            truncated: true,
            approxTokens: 29,
          };
        },
      }),
    );
    const result = await client.callTool({
      name: "get_context",
      arguments: { ids: ["auth-system"], tokenBudget: 30, depth: 0 },
    });
    expect(result.isError ?? false).toBe(false);
    expect(seen).toMatchObject({ ids: ["auth-system"], tokenBudget: 30, depth: 0 });
    const blocks = texts(result);
    expect(blocks).toHaveLength(2);
    const footer = JSON.parse(blocks[1]);
    expect(getMcpTool("get_context").outputSchema.safeParse(footer).success).toBe(true);
    expect(footer).toEqual({ included: ["auth-system"], truncated: true, approxTokens: 29 });
  });

  it("empty ids array counts as missing (isError)", async () => {
    const client = await connect(vaultWith({}));
    const result = await client.callTool({ name: "get_context", arguments: { ids: [] } });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain("query");
  });
});
