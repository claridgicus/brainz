/**
 * MCP handler-map tests over a fake VaultClient, exercised through a real
 * MCP client via the SDK's InMemoryTransport — proves the /mcp tool surface
 * matches @brainz/contracts (names from MCP_TOOLS, outputs parse with each
 * outputSchema) without needing the Workers runtime.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  claimOutputSchema,
  CLOUD_MCP_TOOLS,
  createTaskConflictSchema,
  decisionRefusalSchema,
  fieldsRefusalSchema,
  DIRECTORY_HIDDEN_TOOL_NAMES,
  DIRECTORY_MCP_TOOL_NAMES,
  getMcpTool,
  listVaultsOutputSchema,
  MCP_TOOL_NAMES,
  PUBLIC_VAULT_READ_TOOL_NAMES,
  onboardCompleteOutputSchema,
  onboardStatusOutputSchema,
  syncCompleteOutputSchema,
  syncStatusOutputSchema,
  upsertConceptOutputSchema,
  vaultStatsOutputSchema,
  type DecisionRequestWire,
  type McpToolName,
} from "@brainz/contracts";
import {
  ONBOARDING_NOTICE,
  ONBOARDING_NUDGE,
  ONBOARDING_SUMMARY_ID,
  SYNC_STALENESS_NOTICE,
  SYNC_STALENESS_NUDGE,
  TASK_COMPLETE_NOTICE,
  TASK_COMPLETE_REMINDER,
} from "@brainz/engine";
import { DEFAULT_TASK_WORKFLOW, firstFreeTaskId, normalizeDreamSettings, normalizeTaskGuardSettings, runCreateTask } from "@brainz/engine";
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildMcpServer,
  CLOUD_BASE_COMMIT_UNSUPPORTED,
  buildMultiVaultMcpServer,
  buildPublicVaultMcpServer,
  redactResult,
  ok,
  resolveVaultArg,
  type McpServerHooks,
  type MultiVaultServerOptions,
} from "./mcp";
import { VaultDoError, type VaultClient } from "./vault-client";

interface FakeTask {
  id: string;
  title: string;
  type: "task";
  status: "active";
  tags: string[];
  taskStatus: "open" | "taken" | "done";
  takenBy?: string;
  takenAt?: string;
  doneAt?: string;
  createdAt: string;
  body: string;
}

interface FakeVault extends VaultClient {
  /** Test seam: onboarded state + upserts + a small task pile + deletes recorded by the fake. */
  state: {
    onboardedAt: string | null;
    lastSyncedAt: string | null;
    upserts: unknown[];
    tasks: FakeTask[];
    /** Concept ids the fake vault "holds" — deleteConcept removes from here. */
    concepts: Set<string>;
    deletes: string[];
    dream: Record<string, unknown>;
    /** ack_decisions calls the fake saw. */
    acks: { id: string; by?: string }[];
    /** ask_decision / answer_decision calls the fake saw. */
    asks: unknown[];
    answers: unknown[];
    /** transitionTask calls the fake saw. */
    transitions: { id: string; to: string; by?: string; actor?: string }[];
    /** The `actor` each task-moving write carried, in call order. */
    actors: [method: string, actor: string | undefined][];
  };
}

const REQUEST: DecisionRequestWire = {
  id: "decision-x",
  title: "Use X?",
  state: "pending",
  question: "Use X?",
  options: [{ id: "yes", label: "Yes" }],
  allowFreeText: true,
  askedBy: "lane-a",
  askedAt: "2026-12-01T00:00:00.000Z",
  blocks: ["task-a"],
  context: [],
  urgency: "normal",
};

function fakeVault(): FakeVault {
  const state: FakeVault["state"] = {
    onboardedAt: null,
    lastSyncedAt: null,
    dream: {},
    upserts: [],
    acks: [],
    asks: [],
    answers: [],
    transitions: [],
    actors: [],
    concepts: new Set(["lead-scoring", "junk-node"]),
    deletes: [],
    tasks: [
      {
        id: "task-a",
        title: "Task A",
        type: "task",
        status: "active",
        tags: ["high"],
        taskStatus: "open",
        createdAt: "2026-01-01T00:00:00.000Z",
        body: "Do the first thing.\n",
      },
      {
        id: "task-b",
        title: "Task B",
        type: "task",
        status: "active",
        tags: [],
        taskStatus: "open",
        createdAt: "2026-01-02T00:00:00.000Z",
        body: "Do the second thing.\n",
      },
    ],
  };
  const taskMeta = (t: FakeTask) => ({
    id: t.id,
    title: t.title,
    type: t.type,
    status: t.status,
    tags: t.tags,
    taskStatus: t.taskStatus,
    ...(t.takenBy !== undefined ? { takenBy: t.takenBy } : {}),
    ...(t.takenAt !== undefined ? { takenAt: t.takenAt } : {}),
    ...(t.doneAt !== undefined ? { doneAt: t.doneAt } : {}),
    createdAt: t.createdAt,
  });
  const concept = {
    id: "lead-scoring",
    title: "Lead scoring",
    type: "feature" as const,
    status: "active" as const,
    tags: ["crm"],
    codeAreas: ["apps/crm/src/scoring/**"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    body: "Scores leads. [[auth-system]]\n",
  };
  const vault: FakeVault = {
    state,
    upsertConcept: async (input, opts) => {
      state.actors.push(["upsertConcept", opts?.actor]);
      state.upserts.push(input);
      return {
        concept: {
          ...concept,
          id: input.id ?? "lead-scoring",
          title: input.title,
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(input.codeAreas !== undefined ? { codeAreas: input.codeAreas } : {}),
          ...(input.taskStatus !== undefined ? { taskStatus: input.taskStatus } : {}),
          ...(input.takenBy != null ? { takenBy: input.takenBy } : {}),
          ...(input.takenAt != null ? { takenAt: input.takenAt } : {}),
          ...(input.doneAt != null ? { doneAt: input.doneAt } : {}),
        },
      };
    },
    // The real engine guard over the fake's task pile (VaultDO.createTask runs the same code).
    createTask: (req, opts) => {
      state.actors.push(["createTask", opts?.actor]);
      const record = (t: FakeTask) => ({
        id: t.id,
        title: t.title,
        type: t.type,
        body: t.body,
        tags: t.tags,
        codeAreas: [],
        relations: {},
        taskStatus: t.taskStatus,
      });
      const self = vault;
      return runCreateTask<Awaited<ReturnType<VaultClient["upsertConcept"]>>["concept"]>(req, {
        get: (id) => {
          const t = state.tasks.find((x) => x.id === id);
          if (t) return record(t);
          // The containers the tests link tasks to exist in the fake vault.
          return ["auth", "checkout-v2"].includes(id)
            ? { id, title: id, type: id === "auth" ? "domain" : "epic", body: "", tags: [], codeAreas: [], relations: {} }
            : null;
        },
        search: async () => state.tasks.map((t) => ({ id: t.id })),
        commitCreate: async (base, fields, { unique }) => {
          const has = (x: string) => state.tasks.some((t) => t.id === x);
          if (!unique && has(base)) return { existing: record(state.tasks.find((t) => t.id === base)!) };
          const id = unique ? firstFreeTaskId(base, has) : base;
          const { concept: saved } = await self.upsertConcept({ ...fields, id });
          state.tasks.push({
            id,
            title: fields.title,
            type: "task",
            status: "active",
            tags: fields.tags ?? [],
            taskStatus: "open",
            createdAt: "2026-03-01T00:00:00.000Z",
            body: fields.body,
          });
          return { task: saved };
        },
        commitMerge: async (id, plan) => {
          const t = state.tasks.find((x) => x.id === id);
          if (!t) return null;
          const w = plan(record(t));
          await self.upsertConcept({ id, title: w.title, body: w.body, type: "task", tags: w.tags, codeAreas: w.codeAreas, relations: w.relations });
          t.body = w.body;
          t.tags = w.tags;
          if (w.reopen) {
            t.taskStatus = "open";
            delete t.doneAt;
          }
          return { task: { ...concept, ...taskMeta(t), body: t.body }, reopened: w.reopen };
        },
      });
    },
    taskGuard: async () => normalizeTaskGuardSettings({}),
    configureTaskGuard: async (patch) => normalizeTaskGuardSettings(patch),
    attachOrphans: async ({ dryRun }) => ({ dryRun: dryRun === true, orphans: 0, linked: [], ambiguous: [], unmatched: [] }),
    ensureSystemConcept: async () => ({ created: false }),
    deleteConcept: async (id) => {
      state.deletes.push(id);
      // Idempotent, exactly like VaultDO.deleteConcept: removing the concept and
      // its edges if it exists, a clean no-op (deleted:false) if it doesn't.
      const deleted = state.concepts.delete(id);
      return { ok: true, deleted };
    },
    getConcept: async (id) =>
      id === "lead-scoring"
        ? {
            concept: {
              ...concept,
              neighbors: [
                {
                  id: "auth-system",
                  title: "Auth",
                  type: "feature" as const,
                  status: "active" as const,
                  tags: [],
                  relation: "references",
                  direction: "out" as const,
                },
              ],
            },
          }
        : { concept: null },
    list: async () => ({
      count: 1,
      concepts: [
        {
          id: "lead-scoring",
          title: "Lead scoring",
          type: "feature",
          status: "active",
          tags: ["crm"],
          codeAreas: ["apps/crm/src/scoring/**"],
        },
      ],
    }),
    search: async () => ({
      hits: [{ id: "lead-scoring", title: "Lead scoring", type: "feature", score: 1.5, snippet: "Scores leads." }],
    }),
    related: async () => ({
      id: "lead-scoring",
      related: [
        {
          id: "auth-system",
          title: "Auth",
          type: "feature",
          status: "active",
          tags: [],
          distance: 1,
          via: [{ from: "lead-scoring", to: "auth-system", relation: "references" }],
        },
      ],
    }),
    graph: async () => ({ nodes: [], edges: [], types: [] }),
    listTypes: async () => ({ types: [] }),
    typeViolations: async (key: string) => ({ type: key, schemaVersion: null, count: 0, violations: [] }),
    createType: async () => ({
      type: { key: "custom", label: "Custom", color: "#a78bfa", weight: 40, order: 11, hidden: false, builtin: false },
    }),
    updateType: async () => ({
      type: { key: "concept", label: "Concept", color: "#a78bfa", weight: 40, order: 0, hidden: false, builtin: true },
    }),
    deleteType: async () => ({ ok: true as const, deleted: true }),
    context: async () => ({
      markdown: "## Lead scoring (lead-scoring)\n\nScores leads.",
      included: [
        { id: "lead-scoring", title: "Lead scoring", type: "feature", status: "active", tags: ["crm"] },
      ],
      truncated: false,
      approxTokens: 12,
    }),
    stats: async () => ({
      concepts: 1,
      edges: 1,
      products: [],
      tags: ["crm"],
      byType: { feature: 1 },
      onboarded: state.onboardedAt !== null,
      openTasks: state.tasks.filter((t) => t.taskStatus === "open").length,
      orphans: 0,
      orphanIds: [],
      embeddings: "unavailable",
      keywordIndex: "like",
    }),
    listTasks: async (filter = {}) => {
      const tasks = state.tasks
        .filter((t) => !filter.taskStatus || t.taskStatus === filter.taskStatus)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map(taskMeta);
      return { count: tasks.length, tasks };
    },
    takeTask: async (args = {}) => {
      state.actors.push(["takeTask", args.actor]);
      const open = state.tasks
        .filter((t) => t.taskStatus === "open")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const target = args.id ? state.tasks.find((t) => t.id === args.id) : open[0];
      if (!target) throw new VaultDoError("no open tasks to take", 400);
      if (target.taskStatus !== "open")
        throw new VaultDoError(`task "${target.id}" is already ${target.taskStatus}`, 400);
      target.taskStatus = "taken";
      target.takenBy = args.takenBy ?? "an agent";
      target.takenAt = "2026-02-01T00:00:00.000Z";
      return {
        task: taskMeta(target),
        body: target.body,
        context: {
          markdown: `## ${target.title} (${target.id})\n\n${target.body}`,
          included: [target.id],
          truncated: false,
          approxTokens: 8,
        },
        decisions: [],
        decisionsTotal: 0,
        decisionsSince: [],
      };
    },
    completeTask: async (args) => {
      state.actors.push(["completeTask", args.actor]);
      const target = state.tasks.find((t) => t.id === args.id);
      if (!target) throw new VaultDoError(`no task with id "${args.id}"`, 404);
      target.taskStatus = "done";
      target.doneAt = "2026-02-02T00:00:00.000Z";
      target.body = `${target.body}\n## Outcome\n\n${args.outcome}\n`;
      return { task: taskMeta(target), reminder: TASK_COMPLETE_REMINDER };
    },
    reopenTask: async (args) => {
      const target = state.tasks.find((t) => t.id === args.id);
      if (!target) throw new VaultDoError(`no task with id "${args.id}"`, 404);
      target.taskStatus = "open";
      delete target.takenBy;
      delete target.takenAt;
      delete target.doneAt;
      return { task: taskMeta(target) };
    },
    onboarding: async () => ({ onboardedAt: state.onboardedAt }),
    setOnboardedAt: async (onboardedAt) => {
      state.onboardedAt = onboardedAt;
      return { ok: true, onboardedAt };
    },
    syncState: async () => ({ lastSyncedAt: state.lastSyncedAt }),
    setLastSyncedAt: async (lastSyncedAt) => {
      state.lastSyncedAt = lastSyncedAt;
      return { ok: true, lastSyncedAt };
    },
    link: async (args) => ({ ok: true, from: args.from, to: args.to, relation: args.relation ?? "related_to" }),
    destroy: async () => ({ ok: true }),
    dreamStatus: async () => ({ ...DREAM_STATUS, ...state.dream }),
    dreamRun: async () => ({ status: "done", id: DREAM_ENTRY.id, entry: DREAM_ENTRY }),
    dreamDiary: async (limit) => ({ count: 1, entries: [DREAM_ENTRY].slice(0, limit ?? 10) }),
    dreamRevert: async (id, opts) => {
      state.actors.push(["dreamRevert", opts?.actor]);
      if (id !== DREAM_ENTRY.id) throw new VaultDoError(`no dream with id "${id}"`, 404);
      return { id, reverted: true, restored: 3, conflicts: [] };
    },
    dreamConfigure: async (args) => {
      state.dream = { ...state.dream, ...args };
      return { ...DREAM_STATUS, ...state.dream };
    },
    dreamApply: async (id, _proposals, opts) => {
      state.actors.push(["dreamApply", opts?.actor]);
      throw new VaultDoError(`dream "${id}" has no pending proposals (status applied)`, 400);
    },
    setMembership: async (args) => {
      throw new VaultDoError(`no concept with id "${args.id}"`, 404);
    },
    burndown: async (opts = {}) => {
      if (opts.scope === "nope") throw new VaultDoError('unknown burndown scope: "nope"', 404);
      return {
        scope: { id: opts.scope ?? null, kind: opts.scope ? "concept" : "vault", title: opts.scope ?? "All tasks" },
        window: {
          from: "2026-10-01T00:00:00.000Z",
          to: "2026-11-01T00:00:00.000Z",
          now: "2026-11-01T00:00:00.000Z",
          bucket: "day",
          unit: opts.unit ?? "tasks",
        },
        totals: { scope: 2, done: 1, open: 1, taken: 0, unestimated: 2 },
        stale: [],
      };
    },
    taskFeed: async (opts = {}) => {
      if (opts.epic === "ghost") throw new VaultDoError('unknown epic: "ghost"', 404);
      if (opts.since === "stale") return { events: [], cursor: "tf1.do.2", hasMore: false, reset: true as const };
      return {
        events: [
          { at: "2026-11-01T00:00:00.000Z", task: "task-a", kind: "created" as const },
          { at: "2026-11-01T00:00:01.000Z", task: "task-a", kind: "edited" as const, fields: ["body"] },
        ].slice(0, opts.limit ?? 100),
        cursor: "tf1.do.2",
        hasMore: false,
      };
    },
    setLane: async ({ id, lane, state: laneState }) => {
      const t = state.tasks.find((x) => x.id === id);
      if (!t) throw new VaultDoError(`unknown task: ${id}`, 404);
      return {
        task: {
          ...taskMeta(t),
          tags: laneState ? [`job-${laneState}`] : [],
          lane: { ...(lane?.branch ? { branch: lane.branch } : {}), updatedAt: "2026-11-20T00:00:00.000Z" },
          body: "b",
        },
      };
    },
    clearLane: async ({ id }) => {
      const t = state.tasks.find((x) => x.id === id);
      if (!t) throw new VaultDoError(`unknown task: ${id}`, 404);
      return { task: { ...taskMeta(t), tags: [], body: "b" } };
    },
    taskDecisions: async ({ id }) => {
      if (!state.tasks.some((x) => x.id === id)) throw new VaultDoError(`no task with id "${id}"`, 404);
      return { task: id, decisions: [], decisionsTotal: 0, decisionsSince: [] };
    },
    ackDecisions: async ({ id, by }) => {
      if (!state.tasks.some((x) => x.id === id)) throw new VaultDoError(`no task with id "${id}"`, 404);
      state.acks.push({ id, ...(by !== undefined ? { by } : {}) });
      return { task: id, ackedAt: "2026-02-03T00:00:00.000Z", acked: [] };
    },
    // Decision requests: "answered-already" refuses with its standing decision.
    askDecision: async (args) => {
      state.asks.push(args);
      return { decision: REQUEST, existing: false };
    },
    getDecision: async () => ({ decision: REQUEST, body: "Use X?\n" }),
    listDecisions: async () => ({ total: 1, decisions: [REQUEST] }),
    answerDecision: async (args) => {
      if (args.id === "answered-already") {
        throw new VaultDoError("already answered", 409, { code: "already_answered", decision: REQUEST });
      }
      state.answers.push(args);
      return { decision: REQUEST };
    },
    // Task workflows: a move to "done" from "open" is refused with the allowed list.
    transitionTask: async ({ id, to, by, actor }) => {
      state.transitions.push({ id, to, ...(by ? { by } : {}), ...(actor ? { actor } : {}) });
      const t = state.tasks.find((x) => x.id === id);
      if (!t) throw new VaultDoError(`no task with id "${id}"`, 404);
      if (to === "done") {
        throw new VaultDoError(`cannot move from "open" to "done"; allowed: taken`, 409, {
          from: "open",
          to: "done",
          allowed: ["taken"],
        });
      }
      return {
        task: { ...taskMeta(t), taskStatus: "taken", state: to, ...(by ? { takenBy: by } : {}), body: "b" },
        from: "open",
        to,
      };
    },
    taskWorkflow: async () => ({ workflow: DEFAULT_TASK_WORKFLOW, isDefault: true }),
    configureTaskWorkflow: async () => ({ workflow: DEFAULT_TASK_WORKFLOW, isDefault: true }),
  };
  return vault;
}

const DREAM_STATUS = {
  enabled: true,
  cadenceHours: 24,
  settings: normalizeDreamSettings(undefined),
  lastDreamAt: null,
  nextDreamAt: "2026-10-28T03:00:00.000Z",
  inFlight: null,
  llm: "workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast",
};

const DREAM_ENTRY = {
  id: "dream-20261027030000",
  trigger: "manual" as const,
  startedAt: "2026-10-27T03:00:00.000Z",
  finishedAt: "2026-10-27T03:00:05.000Z",
  status: "applied" as const,
  light: { changed: 4, duplicates: 1, outcomes: 1, orphans: 0, pendingLinks: 0, missingCodeAreas: 1 },
  rem: { status: "ok" as const, calls: 1, proposals: 2, themes: ["sessions"] },
  deep: {
    status: "applied" as const,
    touched: 2,
    allowance: 3,
    merged: 1,
    promoted: 1,
    linked: 0,
    contradictions: 0,
  },
  applied: [{ kind: "merge" as const, id: "a", summary: "merged b into a" }],
  rejected: {},
  markdown: "## Dream dream-20261027030000 — applied\n",
};

async function connect(
  vault: VaultClient = fakeVault(),
  hooks: McpServerHooks = {},
): Promise<Client> {
  const server = buildMcpServer(vault, hooks);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function textBlocks(result: Awaited<ReturnType<Client["callTool"]>>): string[] {
  return (result.content as { type: string; text: string }[])
    .filter((c) => c.type === "text")
    .map((c) => c.text);
}

describe("remote MCP server (contract registry)", () => {
  let client: Client;
  beforeEach(async () => {
    client = await connect();
  });

  it("registers exactly the contract tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    expect(tools).toHaveLength(MCP_TOOL_NAMES.length);
  });

  it("passes every tool's title + annotations through on tools/list", async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const contract = getMcpTool(tool.name as McpToolName);
      expect(tool.title).toBe(contract.title);
      expect(tool.annotations).toEqual({ title: contract.title, ...contract.annotations });
    }
  });

  it("search_concepts output parses with the contract outputSchema", async () => {
    const result = await client.callTool({ name: "search_concepts", arguments: { query: "leads" } });
    const parsed = getMcpTool("search_concepts").outputSchema.safeParse(
      JSON.parse(textBlocks(result)[0]),
    );
    expect(parsed.success).toBe(true);
  });

  it("get_concept output includes a synthetic filePath and parses", async () => {
    const result = await client.callTool({ name: "get_concept", arguments: { id: "lead-scoring" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.filePath).toBe("concepts/lead-scoring.md");
    expect(getMcpTool("get_concept").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("get_concept on a missing id is an isError result, not a thrown error", async () => {
    const result = await client.callTool({ name: "get_concept", arguments: { id: "nope" } });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain('no concept with id "nope"');
  });

  it("get_context responds with the two-block convention", async () => {
    const result = await client.callTool({ name: "get_context", arguments: { query: "leads" } });
    const blocks = textBlocks(result);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain("## Lead scoring");
    const footer = getMcpTool("get_context").outputSchema.safeParse(JSON.parse(blocks[1]));
    expect(footer.success).toBe(true);
  });

  it("get_context without query or ids fails gracefully", async () => {
    const result = await client.callTool({ name: "get_context", arguments: {} });
    expect(result.isError).toBe(true);
  });

  it("upsert_concept output parses (strict, with filePath)", async () => {
    const result = await client.callTool({
      name: "upsert_concept",
      arguments: { title: "New note", body: "hello" },
    });
    const parsed = upsertConceptOutputSchema.strict().safeParse(JSON.parse(textBlocks(result)[0]));
    expect(parsed.success).toBe(true);
  });

  it("vault_stats drops the cloud-only keywordIndex field (strict contract shape)", async () => {
    const result = await client.callTool({ name: "vault_stats", arguments: {} });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload).not.toHaveProperty("keywordIndex");
    expect(vaultStatsOutputSchema.strict().safeParse(payload).success).toBe(true);
  });

  it("list_concepts and get_related parse with their contract schemas", async () => {
    const list = await client.callTool({ name: "list_concepts", arguments: {} });
    expect(
      getMcpTool("list_concepts").outputSchema.safeParse(JSON.parse(textBlocks(list)[0])).success,
    ).toBe(true);
    const related = await client.callTool({
      name: "get_related",
      arguments: { id: "lead-scoring" },
    });
    expect(
      getMcpTool("get_related").outputSchema.safeParse(JSON.parse(textBlocks(related)[0])).success,
    ).toBe(true);
  });

  it("get_concept carries codeAreas through to the wire", async () => {
    const result = await client.callTool({ name: "get_concept", arguments: { id: "lead-scoring" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.codeAreas).toEqual(["apps/crm/src/scoring/**"]);
    expect(getMcpTool("get_concept").outputSchema.safeParse(payload).success).toBe(true);
  });
});

describe("task tools", () => {
  let vault: FakeVault;
  let client: Client;
  beforeEach(async () => {
    vault = fakeVault();
    client = await connect(vault);
  });

  it("burndown passes the scope through and maps an unknown scope to isError", async () => {
    const result = await client.callTool({ name: "burndown", arguments: { scope: "s1", unit: "points" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(getMcpTool("burndown").outputSchema.safeParse(payload).success).toBe(true);
    expect(payload.scope.id).toBe("s1");
    expect(payload.window.unit).toBe("points");
    const bad = await client.callTool({ name: "burndown", arguments: { scope: "nope" } });
    expect(bad.isError).toBe(true);
  });

  it("task_events passes the cursor and filters through; reset and unknown epic surface as such", async () => {
    const result = await client.callTool({ name: "task_events", arguments: { limit: 1, tags: ["ready"] } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(getMcpTool("task_events").outputSchema.safeParse(payload).success).toBe(true);
    expect(payload.events).toHaveLength(1);
    expect(payload.cursor).toBe("tf1.do.2");
    const reset = JSON.parse(textBlocks(await client.callTool({ name: "task_events", arguments: { since: "stale" } }))[0]);
    expect(reset.reset).toBe(true);
    const bad = await client.callTool({ name: "task_events", arguments: { epic: "ghost" } });
    expect(bad.isError).toBe(true);
  });

  it("ack_decisions acks as the caller's label and parses; unknown tasks are isError", async () => {
    const result = await client.callTool({ name: "ack_decisions", arguments: { taskId: "task-a", by: "fleet-1" } });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(getMcpTool("ack_decisions").outputSchema.safeParse(payload).success).toBe(true);
    expect(payload.task).toBe("task-a");
    expect(vault.state.acks.at(-1)).toEqual({ id: "task-a", by: "fleet-1" });
    expect((await client.callTool({ name: "ack_decisions", arguments: { taskId: "nope" } })).isError).toBe(true);
  });

  it("decision requests: labels default to the caller, the actor is the connection's, a refusal keeps its details", async () => {
    const keyed = await connect(vault, { accessor: async () => "orch-key", actor: "key:k1" });
    const calls = [
      ["ask_decision", { question: "Use X?" }],
      ["get_decision", { id: "decision-x" }],
      ["list_decisions", { state: "pending" }],
      ["answer_decision", { id: "decision-x", option: "yes" }],
    ] as const;
    for (const [name, args] of calls) {
      const res = await keyed.callTool({ name, arguments: args });
      expect(getMcpTool(name).outputSchema.safeParse(JSON.parse(textBlocks(res)[0])).success, name).toBe(true);
    }
    expect(vault.state.asks.at(-1)).toEqual({ question: "Use X?", askedBy: "orch-key" });
    expect(vault.state.answers.at(-1)).toEqual({ id: "decision-x", option: "yes", by: "orch-key", actor: "key:k1" });
    await keyed.callTool({ name: "answer_decision", arguments: { id: "decision-x", text: "No", by: "James" } });
    expect(vault.state.answers.at(-1)).toMatchObject({ by: "James", actor: "key:k1" });
    const refused = await keyed.callTool({ name: "answer_decision", arguments: { id: "answered-already", option: "yes" } });
    expect(refused.isError).toBe(true);
    const [, ...json] = textBlocks(refused)[0].split("\n");
    expect(decisionRefusalSchema.safeParse(JSON.parse(json.join("\n"))).success).toBe(true);
  });

  it("take_task carries the inherited decision fields", async () => {
    const payload = JSON.parse(textBlocks(await client.callTool({ name: "take_task", arguments: { id: "task-a" } }))[0]);
    expect(getMcpTool("take_task").outputSchema.safeParse(payload).success).toBe(true);
    expect(payload.decisions).toEqual([]);
    expect(payload.decisionsSince).toEqual([]);
  });

  it("set_lane / clear_lane return the task without its body; unknown ids are isError", async () => {
    const set = await client.callTool({
      name: "set_lane",
      arguments: { id: "task-a", lane: { branch: "feat" }, state: "running" },
    });
    const payload = JSON.parse(textBlocks(set)[0]);
    expect(getMcpTool("set_lane").outputSchema.safeParse(payload).success).toBe(true);
    expect(payload.task.lane.branch).toBe("feat");
    expect(payload.task.tags).toEqual(["job-running"]);
    expect(payload.task.body).toBeUndefined();
    const cleared = JSON.parse(textBlocks(await client.callTool({ name: "clear_lane", arguments: { id: "task-a" } }))[0]);
    expect(getMcpTool("clear_lane").outputSchema.safeParse(cleared).success).toBe(true);
    expect((await client.callTool({ name: "set_lane", arguments: { id: "nope" } })).isError).toBe(true);
    expect((await client.callTool({ name: "set_lane", arguments: { id: "task-a", state: "bogus" } })).isError).toBe(true);
  });

  it("transition_task returns the task without its body; a refused move keeps its allowed list", async () => {
    const moved = JSON.parse(
      textBlocks(await client.callTool({ name: "transition_task", arguments: { id: "task-a", to: "taken", by: "ops" } }))[0],
    );
    expect(getMcpTool("transition_task").outputSchema.safeParse(moved).success).toBe(true);
    expect(moved).toMatchObject({ from: "open", to: "taken", task: { state: "taken", takenBy: "ops" } });
    expect(moved.task.body).toBeUndefined();
    const refused = await client.callTool({ name: "transition_task", arguments: { id: "task-a", to: "done" } });
    expect(refused.isError).toBe(true);
    const [line, ...json] = textBlocks(refused)[0]!.split("\n");
    expect(line).toMatch(/^Error: cannot move/);
    expect(JSON.parse(json.join("\n"))).toMatchObject({ from: "open", to: "done", allowed: ["taken"] });
    expect((await client.callTool({ name: "transition_task", arguments: { id: "nope", to: "taken" } })).isError).toBe(true);
  });

  it("transition_task keeps `by` as the label and records the connection's caller as `actor`", async () => {
    const vault = fakeVault();
    const keyed = await connect(vault, { accessor: async () => "orch-key", actor: "key:k1" });
    await keyed.callTool({ name: "transition_task", arguments: { id: "task-a", to: "taken", by: "lane-x" } });
    await keyed.callTool({ name: "transition_task", arguments: { id: "task-b", to: "taken" } });
    expect(vault.state.transitions).toEqual([
      { id: "task-a", to: "taken", by: "lane-x", actor: "key:k1" },
      { id: "task-b", to: "taken", by: "orch-key", actor: "key:k1" },
    ]);
    // `actor` is not a tool argument: a caller can't set it.
    expect(Object.keys(getMcpTool("transition_task").inputSchema.shape)).not.toContain("actor");
  });

  it("every other write that can move a task sends the connection's caller as `actor`", async () => {
    const vault = fakeVault();
    const keyed = await connect(vault, { accessor: async () => "orch-key", actor: "key:k1" });
    const calls: [string, Record<string, unknown>][] = [
      ["take_task", { id: "task-a", takenBy: "lane-x" }],
      ["complete_task", { id: "task-a", outcome: "shipped" }],
      ["upsert_concept", { title: "Task B", body: "b", type: "task", taskStatus: "taken" }],
      ["create_task", { title: "Again", body: "b", duplicateOf: "task-a", reopen: true }],
    ];
    for (const [name, args] of calls) {
      await keyed.callTool({ name, arguments: args });
      expect(Object.keys(getMcpTool(name as McpToolName).inputSchema.shape)).not.toContain("actor");
    }
    // The fake's create_task merge goes on to call its own upsertConcept: only the tool calls count.
    expect(vault.state.actors.slice(0, 4)).toEqual([
      ["takeTask", "key:k1"],
      ["completeTask", "key:k1"],
      ["upsertConcept", "key:k1"],
      ["createTask", "key:k1"],
    ]);
  });

  it("dream revert and apply send the connection's caller as `actor`", async () => {
    const vault = fakeVault();
    const keyed = await connect(vault, { accessor: async () => "orch-key", actor: "key:k1" });
    await keyed.callTool({ name: "dream", arguments: { action: "revert", id: DREAM_ENTRY.id } });
    await keyed.callTool({ name: "dream", arguments: { action: "apply", id: DREAM_ENTRY.id } });
    expect(vault.state.actors).toEqual([
      ["dreamRevert", "key:k1"],
      ["dreamApply", "key:k1"],
    ]);
    expect(Object.keys(getMcpTool("dream").inputSchema.shape)).not.toContain("actor");
  });

  it("list_tasks returns tasks oldest-first, parsing with the contract schema", async () => {
    const result = await client.callTool({ name: "list_tasks", arguments: {} });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["task-a", "task-b"]);
    expect(getMcpTool("list_tasks").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("take_task claims the next open task and returns a context bundle", async () => {
    const result = await client.callTool({ name: "take_task", arguments: { takenBy: "fleet-1" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.task.id).toBe("task-a");
    expect(payload.task.taskStatus).toBe("taken");
    expect(payload.task.takenBy).toBe("fleet-1");
    expect(payload.context.markdown).toContain("task-a");
    expect(getMcpTool("take_task").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("take_task rejects an already-taken task as an isError result", async () => {
    await client.callTool({ name: "take_task", arguments: { id: "task-a" } });
    const again = await client.callTool({ name: "take_task", arguments: { id: "task-a" } });
    expect(again.isError).toBe(true);
    expect(textBlocks(again)[0]).toContain("already taken");
  });

  it("complete_task marks done and reminds the caller to index changes", async () => {
    await client.callTool({ name: "take_task", arguments: { id: "task-a" } });
    const result = await client.callTool({
      name: "complete_task",
      arguments: { id: "task-a", outcome: "Shipped it." },
    });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.task.taskStatus).toBe("done");
    expect(payload.reminder).toBe(TASK_COMPLETE_REMINDER);
    expect(getMcpTool("complete_task").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("create_task creates an open task-type concept", async () => {
    const result = await client.callTool({
      name: "create_task",
      arguments: { title: "New work", body: "Do a thing", domain: "auth", tags: ["high"] },
    });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.type).toBe("task");
    expect(payload.taskStatus).toBe("open");
    expect(getMcpTool("create_task").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("create_task carries a typed-schema refusal as isError content with the field errors", async () => {
    const refusal = {
      error: 'task "Typed" does not match the task schema (v2)',
      type: "task",
      schemaVersion: 2,
      fieldErrors: [{ path: "fields.points", keyword: "type", message: "must be integer" }],
    };
    vault.createTask = async () => ({ ok: false, fields: refusal }) as never;
    const result = await client.callTool({ name: "create_task", arguments: { title: "Typed", body: "x", domain: "auth" } });
    expect(result.isError).toBe(true);
    const text = textBlocks(result)[0];
    expect(text).toMatch(/^Error: task "Typed" does not match the task schema \(v2\)\n/);
    expect(fieldsRefusalSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)))).toEqual(refusal);
  });

  it("upsert_concept carries the VaultDO's 422 field refusal as isError content with the field errors", async () => {
    const details = {
      type: "ticket",
      schemaVersion: 1,
      fieldErrors: [{ path: "fields.code", keyword: "pattern", message: "must match /^(a+)+$/" }],
    };
    vault.upsertConcept = async () => {
      throw new VaultDoError('ticket "Bad" does not match the ticket schema (v1)', 422, details);
    };
    const result = await client.callTool({ name: "upsert_concept", arguments: { title: "Bad", type: "ticket", body: "" } });
    expect(result.isError).toBe(true);
    const text = textBlocks(result)[0];
    expect(text).toMatch(/^Error: ticket "Bad" does not match the ticket schema \(v1\)\n/);
    expect(fieldsRefusalSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)))).toEqual({
      error: 'ticket "Bad" does not match the ticket schema (v1)',
      ...details,
    });
  });

  it("upsert_concept with a baseCommit is refused as isError content and writes nothing (cloud vaults aren't git-backed)", async () => {
    const result = await client.callTool({
      name: "upsert_concept",
      arguments: { id: "lead-scoring", title: "Lead scoring", body: "edited", baseCommit: "0123456789abcdef0123456789abcdef01234567" },
    });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toBe(`Error: ${CLOUD_BASE_COMMIT_UNSUPPORTED}`);
    expect(vault.state.upserts).toEqual([]);
    // Without it the same write goes through.
    const ok = await client.callTool({ name: "upsert_concept", arguments: { id: "lead-scoring", title: "Lead scoring", body: "edited" } });
    expect(ok.isError).toBeFalsy();
    expect(vault.state.upserts).toHaveLength(1);
  });

  it("create_task refuses an existing id as isError content carrying the conflict", async () => {
    const result = await client.callTool({ name: "create_task", arguments: { title: "Task A", body: "again" } });
    expect(result.isError).toBe(true);
    const text = textBlocks(result)[0];
    expect(text).toMatch(/^Error: a concept with id "task-a" already exists/);
    const conflict = createTaskConflictSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));
    expect(conflict).toMatchObject({ conflict: "exists", existing: { id: "task-a", taskStatus: "open" } });
    // Nothing was written.
    expect(vault.state.upserts).toHaveLength(0);
  });

  it("create_task refuses a similar task, and force creates it under a deduped id related_to the conflicts", async () => {
    vault.state.tasks.push({
      id: "rotate-the-webhook-signing-secret",
      title: "Rotate the webhook signing secret",
      type: "task",
      status: "active",
      tags: [],
      taskStatus: "taken",
      createdAt: "2026-01-03T00:00:00.000Z",
      body: "The webhook signing secret never rotates.\n",
    });
    const similar = await client.callTool({
      name: "create_task",
      arguments: { title: "Rotate webhook signing secret nightly", body: "The signing secret should rotate." },
    });
    expect(similar.isError).toBe(true);
    const text = textBlocks(similar)[0];
    expect(text).toMatch(/^Error: similar task already in the vault: "rotate-the-webhook-signing-secret" \(taken/);
    const conflict = createTaskConflictSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));
    expect(conflict.conflict).toBe("similar");
    if (conflict.conflict === "similar") {
      expect(conflict.candidates.map((c) => c.id)).toEqual(["rotate-the-webhook-signing-secret"]);
    }
    expect(vault.state.upserts).toHaveLength(0);

    const forced = await client.callTool({
      name: "create_task",
      arguments: { title: "Task A", body: "distinct", force: true },
    });
    const payload = JSON.parse(textBlocks(forced)[0]);
    expect(payload).toMatchObject({ id: "task-a-2", resolution: "forced", relatedTo: ["task-a"] });
    expect(getMcpTool("create_task").outputSchema.safeParse(payload).success).toBe(true);
    expect((vault.state.upserts.at(-1) as { relations?: unknown }).relations).toEqual({ related_to: ["task-a"] });
  });

  it("create_task duplicateOf merges into the existing task and reopens only with reopen", async () => {
    vault.state.tasks[0].taskStatus = "done";
    const merged = await client.callTool({
      name: "create_task",
      arguments: { title: "Task A seen again", body: "More detail.", tags: ["ops"], duplicateOf: "task-a" },
    });
    const payload = JSON.parse(textBlocks(merged)[0]);
    expect(payload).toMatchObject({ id: "task-a", resolution: "merged", reopened: false });
    expect(getMcpTool("create_task").outputSchema.safeParse(payload).success).toBe(true);
    const write = vault.state.upserts.at(-1) as { body: string; tags: string[]; taskStatus?: string };
    expect(write.body).toMatch(/Do the first thing\.\n\n## Also reported \(\d{4}-\d{2}-\d{2}\)\n\n\*\*Task A seen again\*\*\n\nMore detail\./);
    expect(write.tags).toEqual(["high", "ops"]);
    expect(write.taskStatus).toBeUndefined();

    const reopened = await client.callTool({
      name: "create_task",
      arguments: { title: "Task A third", body: "x", duplicateOf: "task-a", reopen: true },
    });
    expect(JSON.parse(textBlocks(reopened)[0])).toMatchObject({ resolution: "merged", reopened: true, taskStatus: "open" });

    const missing = await client.callTool({ name: "create_task", arguments: { title: "y", body: "", duplicateOf: "nope" } });
    expect(missing.isError).toBe(true);
    expect(textBlocks(missing)[0]).toContain('no task with id "nope"');
  });

  it("create_task with an epic makes it a second part_of target", async () => {
    const vault = fakeVault();
    const client = await connect(vault);
    await client.callTool({
      name: "create_task",
      arguments: { title: "Epic work", body: "x", domain: "auth", epic: "checkout-v2" },
    });
    expect((vault.state.upserts.at(-1) as { relations?: unknown }).relations).toEqual({ part_of: ["auth", "checkout-v2"] });
    await client.callTool({ name: "create_task", arguments: { title: "Epic only", body: "x", epic: "checkout-v2" } });
    expect((vault.state.upserts.at(-1) as { relations?: unknown }).relations).toEqual({ part_of: ["checkout-v2"] });
  });

  it("create_task refuses a task linked to no existing concept (unlinked), even with force", async () => {
    const vault = fakeVault();
    const client = await connect(vault);
    const refused = await client.callTool({ name: "create_task", arguments: { title: "Lonely chore", body: "x" } });
    expect(refused.isError).toBe(true);
    const text = textBlocks(refused)[0];
    expect(text).toMatch(/^Error: a task must link to the graph/);
    const conflict = createTaskConflictSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));
    expect(conflict).toMatchObject({ conflict: "unlinked", suggestions: [] });
    expect(vault.state.upserts).toHaveLength(0);

    const forced = await client.callTool({ name: "create_task", arguments: { title: "Lonely chore", body: "x", force: true } });
    expect(forced.isError).toBe(true);
    const pending = await client.callTool({ name: "create_task", arguments: { title: "Lonely chore", body: "x", domain: "nowhere" } });
    expect(pending.isError).toBe(true);
    expect(vault.state.upserts).toHaveLength(0);
  });
});

describe("delete_concept tool", () => {
  let vault: FakeVault;
  let client: Client;
  beforeEach(async () => {
    vault = fakeVault();
    client = await connect(vault);
  });

  it("deletes a concept (and its edges) and reports deleted:true", async () => {
    const result = await client.callTool({
      name: "delete_concept",
      arguments: { id: "junk-node" },
    });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload).toEqual({ deleted: true, id: "junk-node" });
    expect(getMcpTool("delete_concept").outputSchema.safeParse(payload).success).toBe(true);
    // The DO drops the concept + its edges/embedding/FTS; the fake mirrors the row removal.
    expect(vault.state.concepts.has("junk-node")).toBe(false);
    expect(vault.state.deletes).toContain("junk-node");
  });

  it("deleting a missing id is a clean no-op success (deleted:false), not an error", async () => {
    const result = await client.callTool({
      name: "delete_concept",
      arguments: { id: "does-not-exist" },
    });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload).toEqual({ deleted: false, id: "does-not-exist" });
    expect(getMcpTool("delete_concept").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("is idempotent: deleting the same id twice succeeds both times", async () => {
    const first = await client.callTool({ name: "delete_concept", arguments: { id: "lead-scoring" } });
    expect(JSON.parse(textBlocks(first)[0])).toEqual({ deleted: true, id: "lead-scoring" });
    const second = await client.callTool({ name: "delete_concept", arguments: { id: "lead-scoring" } });
    expect(second.isError ?? false).toBe(false);
    expect(JSON.parse(textBlocks(second)[0])).toEqual({ deleted: false, id: "lead-scoring" });
  });
});

describe("onboard tool + nudge", () => {
  let vault: FakeVault;
  let client: Client;
  let mirrored: Date | null;
  beforeEach(async () => {
    vault = fakeVault();
    mirrored = null;
    client = await connect(vault, {
      onOnboarded: async (at) => {
        mirrored = at;
      },
    });
  });

  it("un-onboarded: search carries the notice and get_context markdown is prefixed", async () => {
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "x" } });
    const payload = JSON.parse(textBlocks(search)[0]);
    expect(payload.notice).toBe(ONBOARDING_NUDGE);
    expect(getMcpTool("search_concepts").outputSchema.safeParse(payload).success).toBe(true);

    const ctx = await client.callTool({ name: "get_context", arguments: { query: "x" } });
    expect(textBlocks(ctx)[0].startsWith(ONBOARDING_NUDGE)).toBe(true);
  });

  it("start returns the playbook as one markdown block", async () => {
    const result = await client.callTool({
      name: "onboard",
      arguments: { action: "start", productName: "Acme CRM" },
    });
    const blocks = textBlocks(result);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("Onboarding playbook — Acme CRM");
    expect(blocks[0]).not.toContain("20–60 concepts");
    expect(blocks[0]).toContain("200–800+ concepts");
    expect(blocks[0]).toContain('"action": "status"');
    expect(blocks[0]).toContain("`domain`");
    expect(blocks[0]).toContain("realized_by");
    expect(blocks[0]).toContain("governs");
    expect(blocks[0]).toContain('{"action": "complete"');
  });

  it("start on an already-onboarded vault returns the idempotency guard, not the playbook", async () => {
    vault.state.onboardedAt = "2026-03-14T09:00:00.000Z";
    const result = await client.callTool({
      name: "onboard",
      arguments: { action: "start", productName: "Acme CRM" },
    });
    expect(result.isError).toBe(true);
    const text = textBlocks(result)[0];
    // Guard, with the onboarded date, pointing at the update paths — never the playbook.
    expect(text).toContain("already onboarded on 2026-03-14");
    expect(text).toContain("duplicate concepts");
    expect(text).not.toContain("Onboarding playbook");
  });

  it("status reports onboarded state + counts (contract shape)", async () => {
    const result = await client.callTool({ name: "onboard", arguments: { action: "status" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(onboardStatusOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload).toMatchObject({ onboarded: false, conceptCount: 1 });
    // No areaList → no coverage report.
    expect(payload.coverage).toBeUndefined();
  });

  it("status with an areaList returns a coverage report (covered vs uncovered)", async () => {
    const result = await client.callTool({
      name: "onboard",
      arguments: {
        action: "status",
        // fake vault's one concept is anchored under apps/crm/src/scoring/**
        areaList: ["apps/crm/src", "packages/engine", "apps/other"],
      },
    });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(onboardStatusOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload.coverage.covered).toEqual(["apps/crm/src"]);
    expect(payload.coverage.uncovered).toEqual(["packages/engine", "apps/other"]);
    expect(payload.coverage.coveragePct).toBe(33);
  });

  it("complete requires a summary", async () => {
    const result = await client.callTool({ name: "onboard", arguments: { action: "complete" } });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain("summary");
  });

  it("complete over an empty vault is rejected (no 'onboarded but empty' dead state)", async () => {
    // Empty graph: stats reports 0 concepts and list is empty.
    vault.stats = async () => ({
      concepts: 0,
      edges: 0,
      products: [],
      tags: [],
      byType: {},
      onboarded: false,
      openTasks: 0,
      orphans: 0,
      orphanIds: [],
      embeddings: "unavailable",
      keywordIndex: "like",
    });
    vault.list = async () => ({ count: 0, concepts: [] });
    const result = await client.callTool({
      name: "onboard",
      arguments: { action: "complete", summary: "Nothing indexed yet." },
    });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain("no concepts");
    // Guard fired before any state change: still not onboarded.
    expect(vault.state.onboardedAt).toBeNull();
  });

  it("complete with THIN coverage (areaList) is rejected, listing uncovered areas", async () => {
    // Only 1 concept, anchored under apps/crm/src/scoring. Report 4 areas →
    // 3 uncovered (75% > 40% threshold) → reject.
    const result = await client.callTool({
      name: "onboard",
      arguments: {
        action: "complete",
        summary: "Indexed only scoring.",
        areaList: ["apps/crm/src", "packages/engine", "packages/core", "apps/api"],
      },
    });
    expect(result.isError).toBe(true);
    const text = textBlocks(result)[0];
    expect(text).toContain("onboarding looks incomplete");
    expect(text).toContain("packages/engine");
    expect(text).toContain("packages/core");
    expect(text).toContain("apps/api");
    // Gate fired before any state change.
    expect(vault.state.onboardedAt).toBeNull();
    expect(mirrored).toBeNull();
  });

  it("complete with BROAD coverage (areaList) succeeds and returns coverage", async () => {
    // 1 area, satisfied by the one concept → 0% uncovered → passes the gate.
    const result = await client.callTool({
      name: "onboard",
      arguments: {
        action: "complete",
        summary: "Indexed the scoring domain thoroughly.",
        areaList: ["apps/crm/src"],
      },
    });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(onboardCompleteOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload.coverage.covered).toEqual(["apps/crm/src"]);
    expect(payload.coverage.uncovered).toEqual([]);
    expect(payload.coverage.coveragePct).toBe(100);
    expect(vault.state.onboardedAt).not.toBeNull();
  });

  it("complete WITHOUT areaList warns via coverageNote but does not hard-block", async () => {
    const result = await client.callTool({
      name: "onboard",
      arguments: { action: "complete", summary: "Indexed the product." },
    });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(onboardCompleteOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload.coverage).toBeUndefined();
    expect(payload.coverageNote).toContain("coverage was not verified");
    expect(vault.state.onboardedAt).not.toBeNull();
  });

  it("complete still guards the empty vault even when an areaList is supplied", async () => {
    vault.stats = async () => ({
      concepts: 0,
      edges: 0,
      products: [],
      tags: [],
      byType: {},
      onboarded: false,
      openTasks: 0,
      orphans: 0,
      orphanIds: [],
      embeddings: "unavailable",
      keywordIndex: "like",
    });
    vault.list = async () => ({ count: 0, concepts: [] });
    const result = await client.callTool({
      name: "onboard",
      arguments: {
        action: "complete",
        summary: "Nothing yet.",
        areaList: ["apps/crm/src"],
      },
    });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain("no concepts");
    expect(vault.state.onboardedAt).toBeNull();
  });

  it("complete stores the summary concept, sets DO state, mirrors to D1, and stops the nudge", async () => {
    const result = await client.callTool({
      name: "onboard",
      arguments: { action: "complete", summary: "Indexed 34 concepts across 5 domains." },
    });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(onboardCompleteOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload.summaryConceptId).toBe(ONBOARDING_SUMMARY_ID);
    // Quality signals surfaced on success (fake vault: 1 feature concept,
    // anchored with codeAreas → none lacking).
    expect(payload.conceptCount).toBe(1);
    expect(payload.conceptsLackingCodeAreas).toBe(0);
    expect(payload.hasDomainConcepts).toBe(false);
    expect(payload.byType).toEqual({ feature: 1 });
    expect(vault.state.onboardedAt).not.toBeNull();
    expect(mirrored).toBeInstanceOf(Date);
    expect(vault.state.upserts).toContainEqual(
      expect.objectContaining({ id: ONBOARDING_SUMMARY_ID, type: "spec" }),
    );

    // Nudge gone once onboarded.
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "x" } });
    expect(JSON.parse(textBlocks(search)[0]).notice).toBeUndefined();
    const ctx = await client.callTool({ name: "get_context", arguments: { query: "x" } });
    expect(textBlocks(ctx)[0].startsWith(ONBOARDING_NUDGE)).toBe(false);

    const status = await client.callTool({ name: "onboard", arguments: { action: "status" } });
    expect(JSON.parse(textBlocks(status)[0]).onboarded).toBe(true);
  });
});

describe("session defaults", () => {
  it("sends the NEUTRAL server instructions on initialize (directory policy)", async () => {
    const client = await connect();
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("`upsert_concept`");
    expect(instructions).not.toMatch(/every session|don't wait|by default|skip brainz/i);
  });

  it("an OAuth (directory) connection never registers session_hook", async () => {
    const client = await connect(fakeVault(), { exclude: DIRECTORY_HIDDEN_TOOL_NAMES });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual([...DIRECTORY_MCP_TOOL_NAMES]);
    const call = await client.callTool({ name: "session_hook", arguments: {} });
    expect(call.isError).toBe(true);
  });

  it("a viewer-scoped (public) connection gets read-only instructions", async () => {
    const client = await connect(fakeVault(), { only: ["search_concepts", "get_context"] });
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("`get_context`");
    expect(instructions).toContain("read-only");
    expect(instructions).not.toContain("upsert_concept");
  });

  it("session_hook returns the playbook as one markdown block matching the contract", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "session_hook", arguments: {} });
    expect(result.isError ?? false).toBe(false);
    const blocks = textBlocks(result);
    expect(blocks).toHaveLength(1);
    expect(getMcpTool("session_hook").outputSchema.safeParse(blocks[0]).success).toBe(true);
    expect(blocks[0]).toMatch(/^# Session hook playbook/);
    expect(blocks[0]).toContain('"SessionStart"');
  });
});

describe("sync tool", () => {
  let vault: FakeVault;
  let client: Client;
  let synced: Date | null;
  // An onboarded, non-stale baseline so sync tests start from a synced vault.
  const fresh = new Date().toISOString();
  const stale = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  beforeEach(async () => {
    vault = fakeVault();
    vault.state.onboardedAt = "2026-01-01T00:00:00.000Z";
    vault.state.lastSyncedAt = fresh;
    synced = null;
    client = await connect(vault, { onSynced: async (at) => { synced = at; } });
  });

  it("start returns the DRIFT playbook (not the onboarding playbook) as one block", async () => {
    const result = await client.callTool({
      name: "sync",
      arguments: { action: "start", productName: "Acme CRM" },
    });
    const blocks = textBlocks(result);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("Sync playbook — Acme CRM");
    expect(blocks[0]).not.toContain("Onboarding playbook");
    // Teaches diff-since-last-sync → update-stale → index-new.
    expect(blocks[0]).toContain("Diff the codebase since the last sync");
    expect(blocks[0]).toContain("Update stale concepts whose code_areas changed");
    expect(blocks[0]).toContain("Index new / un-mapped work");
    expect(blocks[0]).toContain('{"action": "complete"');
  });

  it("start embeds a coverage map from the vault's concepts vs areaList", async () => {
    const result = await client.callTool({
      name: "sync",
      arguments: {
        action: "start",
        areaList: ["apps/crm/src", "packages/engine"],
        changedPaths: ["apps/crm/src/scoring/rank.ts"],
      },
    });
    const text = textBlocks(result)[0];
    expect(text).toContain("## Coverage map");
    // fake vault's one concept anchors apps/crm/src/scoring → covered; engine is a gap.
    expect(text).toContain("**Covered areas:** apps/crm/src");
    expect(text).toContain("packages/engine");
    // changedPaths focus the fan-out.
    expect(text).toContain("apps/crm/src/scoring/rank.ts");
  });

  it("status reports onboarded, lastSyncedAt, staleness, counts (contract shape)", async () => {
    const result = await client.callTool({ name: "sync", arguments: { action: "status" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(syncStatusOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload.onboarded).toBe(true);
    expect(payload.lastSyncedAt).toBe(fresh);
    expect(payload.stale).toBe(false);
    expect(payload.coverage).toBeUndefined();
  });

  it("status reports stale=true when the last sync is older than the threshold", async () => {
    vault.state.lastSyncedAt = stale;
    const result = await client.callTool({ name: "sync", arguments: { action: "status" } });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.stale).toBe(true);
    expect(payload.lastSyncedAt).toBe(stale);
  });

  it("complete requires a summary", async () => {
    const result = await client.callTool({ name: "sync", arguments: { action: "complete" } });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain("summary");
  });

  it("complete sets last_synced_at, mirrors to D1, and APPENDS to the summary concept", async () => {
    // The summary concept already has a body (the initial onboarding summary).
    vault.getConcept = async (id) =>
      id === ONBOARDING_SUMMARY_ID
        ? {
            concept: {
              id: ONBOARDING_SUMMARY_ID,
              title: "Product onboarding summary",
              type: "spec" as const,
              status: "active" as const,
              tags: [],
              body: "Initial onboarding: indexed 5 domains.",
              neighbors: [],
            },
          }
        : { concept: null };

    const result = await client.callTool({
      name: "sync",
      arguments: { action: "complete", summary: "Re-synced auth after the token refactor." },
    });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(syncCompleteOutputSchema.safeParse(payload).success).toBe(true);
    expect(payload.summaryConceptId).toBe(ONBOARDING_SUMMARY_ID);
    // last_synced_at advanced + mirrored to D1.
    expect(vault.state.lastSyncedAt).not.toBe(fresh);
    expect(payload.lastSyncedAt).toBe(vault.state.lastSyncedAt);
    expect(synced).toBeInstanceOf(Date);
    // The upsert APPENDS (running log): prior body preserved + the new note.
    const upsert = vault.state.upserts.find(
      (u): u is { id: string; body: string } =>
        typeof u === "object" && u !== null && (u as { id?: string }).id === ONBOARDING_SUMMARY_ID,
    );
    expect(upsert?.body).toContain("Initial onboarding: indexed 5 domains.");
    expect(upsert?.body).toContain("Re-synced auth after the token refactor.");
    expect(upsert?.body).toContain("## Sync ");
  });

  it("complete over an empty vault is rejected", async () => {
    vault.stats = async () => ({
      concepts: 0, edges: 0, products: [], tags: [], byType: {},
      onboarded: true, openTasks: 0, orphans: 0, orphanIds: [], embeddings: "unavailable", keywordIndex: "like",
    });
    vault.list = async () => ({ count: 0, concepts: [] });
    const result = await client.callTool({
      name: "sync",
      arguments: { action: "complete", summary: "nothing" },
    });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain("no concepts");
    expect(vault.state.lastSyncedAt).toBe(fresh);
  });

  it("complete with THIN coverage is rejected (drift left gaps)", async () => {
    const result = await client.callTool({
      name: "sync",
      arguments: {
        action: "complete",
        summary: "only scoring",
        areaList: ["apps/crm/src", "packages/engine", "packages/core", "apps/api"],
      },
    });
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]).toContain("sync looks incomplete");
    expect(vault.state.lastSyncedAt).toBe(fresh);
    expect(synced).toBeNull();
  });
});

describe("staleness nudge (composes with the onboarding nudge)", () => {
  const stale = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const fresh = new Date().toISOString();

  it("un-onboarded shows the ONBOARDING nudge, not the sync nudge (precedence)", async () => {
    const vault = fakeVault();
    // Not onboarded; even a stale-looking lastSyncedAt must not double-nudge.
    vault.state.onboardedAt = null;
    vault.state.lastSyncedAt = stale;
    const client = await connect(vault);
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "x" } });
    expect(JSON.parse(textBlocks(search)[0]).notice).toBe(ONBOARDING_NUDGE);
    const ctx = await client.callTool({ name: "get_context", arguments: { query: "x" } });
    expect(textBlocks(ctx)[0].startsWith(ONBOARDING_NUDGE)).toBe(true);
    // Never both.
    expect(textBlocks(ctx)[0]).not.toContain(SYNC_STALENESS_NUDGE);
  });

  it("onboarded + stale shows the SYNC nudge on search and get_context", async () => {
    const vault = fakeVault();
    vault.state.onboardedAt = "2026-01-01T00:00:00.000Z";
    vault.state.lastSyncedAt = stale;
    const client = await connect(vault);
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "x" } });
    expect(JSON.parse(textBlocks(search)[0]).notice).toBe(SYNC_STALENESS_NUDGE);
    const ctx = await client.callTool({ name: "get_context", arguments: { query: "x" } });
    expect(textBlocks(ctx)[0].startsWith(SYNC_STALENESS_NUDGE)).toBe(true);
    // Not the onboarding nudge — that's cleared.
    expect(textBlocks(ctx)[0]).not.toContain(ONBOARDING_NUDGE);
  });

  it("onboarded + freshly synced shows NO nudge (clears)", async () => {
    const vault = fakeVault();
    vault.state.onboardedAt = "2026-01-01T00:00:00.000Z";
    vault.state.lastSyncedAt = fresh;
    const client = await connect(vault);
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "x" } });
    expect(JSON.parse(textBlocks(search)[0]).notice).toBeUndefined();
  });
});

describe("directory surfaces get neutral notices", () => {
  const stale = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  async function connectServer(server: ReturnType<typeof buildMcpServer>): Promise<Client> {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  async function notices(client: Client): Promise<{ search: unknown; ctx: string }> {
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "x" } });
    const ctx = await client.callTool({ name: "get_context", arguments: { query: "x" } });
    return { search: JSON.parse(textBlocks(search)[0]).notice, ctx: textBlocks(ctx)[0] };
  }

  it("notices: neutral swaps both nudges for the neutral wording", async () => {
    const vault = fakeVault();
    const client = await connect(vault, { notices: "neutral" });
    let got = await notices(client);
    expect(got.search).toBe(ONBOARDING_NOTICE);
    expect(got.ctx.startsWith(ONBOARDING_NOTICE)).toBe(true);
    expect(got.ctx).not.toContain("onboard tool");

    vault.state.onboardedAt = "2026-01-01T00:00:00.000Z";
    vault.state.lastSyncedAt = stale;
    got = await notices(client);
    expect(got.search).toBe(SYNC_STALENESS_NOTICE);
    expect(got.ctx.startsWith(SYNC_STALENESS_NOTICE)).toBe(true);
    expect(got.ctx).not.toContain("sync tool");
  });

  it("public-vault (and OAuth viewer) connections are neutral", async () => {
    const client = await connectServer(buildPublicVaultMcpServer(fakeVault()));
    const got = await notices(client);
    expect(got.search).toBe(ONBOARDING_NOTICE);
    expect(got.ctx.startsWith(ONBOARDING_NOTICE)).toBe(true);
  });

  it("notices: neutral swaps complete_task's reminder for the neutral wording", async () => {
    const client = await connect(fakeVault(), { notices: "neutral" });
    const result = await client.callTool({
      name: "complete_task",
      arguments: { id: "task-a", outcome: "Shipped it." },
    });
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(payload.task.taskStatus).toBe("done");
    expect(payload.reminder).toBe(TASK_COMPLETE_NOTICE);
    expect(getMcpTool("complete_task").outputSchema.safeParse(payload).success).toBe(true);
  });

  it("multi-vault OAuth connections are neutral", async () => {
    const server = buildMultiVaultMcpServer({
      vaults: [{ id: "id-alpha", slug: "alpha", name: "Alpha", role: "owner" }],
      includesFutureVaults: false,
      open: () => ({ client: fakeVault() }),
      exclude: DIRECTORY_HIDDEN_TOOL_NAMES,
    });
    const client = await connectServer(server);
    const search = await client.callTool({
      name: "search_concepts",
      arguments: { vault: "alpha", query: "x" },
    });
    expect(JSON.parse(textBlocks(search)[0]).notice).toBe(ONBOARDING_NOTICE);
    const done = await client.callTool({
      name: "complete_task",
      arguments: { vault: "alpha", id: "task-a", outcome: "Shipped it." },
    });
    expect(JSON.parse(textBlocks(done)[0]).reminder).toBe(TASK_COMPLETE_NOTICE);
  });
});

describe("extraTools hook (cloud-only registrations, e.g. claim)", () => {
  it("registers CLOUD_MCP_TOOLS alongside the vault tools and routes calls to the handler", async () => {
    const calls: Record<string, unknown>[] = [];
    const client = await connect(fakeVault(), {
      extraTools: CLOUD_MCP_TOOLS.map((def) => ({
        def,
        handler: async (args: Record<string, unknown>) => {
          calls.push(args);
          return ok({ status: "sent", expiresAt: "2026-07-11T00:00:00.000Z" });
        },
      })),
    });

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...MCP_TOOL_NAMES, "claim"].sort(),
    );
    const claim = tools.find((t) => t.name === "claim")!;
    expect(claim.annotations).toEqual({
      title: CLOUD_MCP_TOOLS[0].title,
      ...CLOUD_MCP_TOOLS[0].annotations,
    });

    const result = await client.callTool({
      name: "claim",
      arguments: { email: "human@example.com" },
    });
    expect(result.isError ?? false).toBe(false);
    const payload = JSON.parse(textBlocks(result)[0]);
    expect(claimOutputSchema.safeParse(payload).success).toBe(true);
    expect(calls).toEqual([{ email: "human@example.com" }]);
  });

  it("without the hook, the surface stays exactly MCP_TOOLS (no claim)", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain("claim");
  });
});

describe("public-vault viewer surface (only: PUBLIC_VAULT_READ_TOOL_NAMES)", () => {
  const WRITE_TOOLS = [
    "upsert_concept",
    "delete_concept",
    "link_concepts",
    "onboard",
    "create_task",
    "take_task",
    "complete_task",
    "list_tasks",
    "burndown",
    "task_events",
    "set_lane",
    "clear_lane",
    "transition_task",
    "ack_decisions",
    "ask_decision",
    "get_decision",
    "list_decisions",
    "answer_decision",
  ];

  it("exposes EXACTLY the read tools — no write/onboard/task/claim tools", async () => {
    const client = await connect(fakeVault(), {
      only: PUBLIC_VAULT_READ_TOOL_NAMES,
      // Even if a claim hook is (mistakenly) supplied, a viewer surface drops it.
      extraTools: CLOUD_MCP_TOOLS.map((def) => ({
        def,
        handler: async () => ok({ status: "sent", expiresAt: "2026-07-11T00:00:00.000Z" }),
      })),
    });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...PUBLIC_VAULT_READ_TOOL_NAMES].sort());
    for (const w of WRITE_TOOLS) expect(names).not.toContain(w);
    expect(names).not.toContain("claim");
  });

  it("read tools still work (search + get_context) over the viewer surface", async () => {
    const client = await connect(fakeVault(), { only: PUBLIC_VAULT_READ_TOOL_NAMES });
    const search = await client.callTool({ name: "search_concepts", arguments: { query: "lead" } });
    expect(search.isError ?? false).toBe(false);
    const payload = JSON.parse(textBlocks(search)[0]);
    expect(getMcpTool("search_concepts").outputSchema.safeParse(payload).success).toBe(true);

    const ctx = await client.callTool({ name: "get_context", arguments: { query: "lead" } });
    expect(ctx.isError ?? false).toBe(false);
    expect(textBlocks(ctx).length).toBe(2);
  });

  it("a write tool is not invokable — upsert_concept is not found, and no write lands", async () => {
    const fake = fakeVault();
    const client = await connect(fake, { only: PUBLIC_VAULT_READ_TOOL_NAMES });
    // The tool isn't registered, so the call comes back as an error result
    // ("Tool upsert_concept not found"); crucially the fake vault records NO
    // upsert — the write never reached a handler.
    const res = await client.callTool({
      name: "upsert_concept",
      arguments: { title: "x", body: "y" },
    });
    expect(res.isError).toBe(true);
    expect(textBlocks(res).join(" ")).toMatch(/not found/i);
    expect(fake.state.upserts).toEqual([]);
  });

  it("PUBLIC_VAULT_READ_TOOL_NAMES is a strict subset of MCP_TOOLS with no write tools", () => {
    for (const n of PUBLIC_VAULT_READ_TOOL_NAMES) {
      expect(MCP_TOOL_NAMES).toContain(n);
      expect(WRITE_TOOLS).not.toContain(n);
    }
  });
});

describe("dream tool", () => {
  async function dreamCall(client: Client, args: Record<string, unknown>) {
    const result = (await client.callTool({ name: "dream", arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    return result;
  }

  it("routes every action to the VaultDO and the outputs match the contract", async () => {
    const vault = fakeVault();
    const client = await connect(vault);
    const schema = getMcpTool("dream").outputSchema;
    for (const args of [
      { action: "status" },
      { action: "run" },
      { action: "diary", limit: 1 },
      { action: "revert", id: "dream-20261027030000" },
      { action: "configure", enabled: false, cadenceHours: 12 },
    ]) {
      const result = await dreamCall(client, args);
      expect(result.isError ?? false, JSON.stringify(args)).toBe(false);
      const data = JSON.parse(result.content[0].text);
      expect(schema.safeParse(data).success, JSON.stringify(args)).toBe(true);
    }
    expect(vault.state.dream).toEqual({ enabled: false, cadenceHours: 12 });
  });

  it("configure passes every settings field through; out-of-bounds values are rejected", async () => {
    const vault = fakeVault();
    const client = await connect(vault);
    const patch = {
      mode: "propose",
      runHourUtc: 3,
      phases: { contradictions: false },
      thresholds: { merge: 0.9 },
      caps: { maxLinks: 4 },
      lossRail: { maxTouchFraction: 0.1 },
      llm: { provider: "byok", model: "claude-sonnet-5-5" },
    };
    expect((await dreamCall(client, { action: "configure", ...patch })).isError ?? false).toBe(false);
    expect(vault.state.dream).toEqual(patch);
    for (const bad of [
      { lossRail: { maxTouchFraction: 0.5 } },
      { caps: { maxMerges: 0 } },
      { thresholds: { link: 0.2 } },
      { mode: "nap" },
    ]) {
      const res = await dreamCall(client, { action: "configure", ...bad });
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("apply needs an id and a non-pending dream is isError", async () => {
    const client = await connect(fakeVault());
    expect((await dreamCall(client, { action: "apply" })).isError).toBe(true);
    const res = await dreamCall(client, { action: "apply", id: "dream-20261027030000", proposals: [0] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("no pending proposals");
  });

  it("revert needs an id and unknown ids are isError, never a throw", async () => {
    const client = await connect(fakeVault());
    expect((await dreamCall(client, { action: "revert" })).isError).toBe(true);
    const missing = await dreamCall(client, { action: "revert", id: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("no dream");
  });
});

describe("multi-vault OAuth connections", () => {
  const VAULTS = [
    { id: "id-alpha", slug: "alpha", name: "Alpha", role: "owner" as const },
    { id: "id-beta", slug: "beta", name: "Beta", role: "viewer" as const },
  ];

  async function connectMulti(opts: Partial<MultiVaultServerOptions> = {}) {
    const fakes = new Map<string, FakeVault>();
    const opened: string[] = [];
    const server = buildMultiVaultMcpServer({
      vaults: VAULTS,
      includesFutureVaults: false,
      open: (vaultId) => {
        opened.push(vaultId);
        if (!fakes.has(vaultId)) fakes.set(vaultId, fakeVault());
        return { client: fakes.get(vaultId)! };
      },
      exclude: DIRECTORY_HIDDEN_TOOL_NAMES,
      ...opts,
    });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, fakes, opened };
  }

  it("lists list_vaults + the directory tools, each vault tool with a REQUIRED vault arg", async () => {
    const { client } = await connectMulti();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["list_vaults", ...DIRECTORY_MCP_TOOL_NAMES]);
    for (const tool of tools.filter((t) => t.name !== "list_vaults")) {
      expect(tool.inputSchema.required, tool.name).toContain("vault");
      const contract = getMcpTool(tool.name as McpToolName);
      expect(tool.annotations).toEqual({ title: contract.title, ...contract.annotations });
    }
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("several Brainz vaults");
    expect(instructions).toContain("`upsert_concept`");
  });

  it("list_vaults reports each vault, its role and read-only flag (contract shape)", async () => {
    const { client } = await connectMulti({ includesFutureVaults: true });
    const result = await client.callTool({ name: "list_vaults", arguments: {} });
    const parsed = listVaultsOutputSchema.parse(JSON.parse(textBlocks(result)[0]));
    expect(parsed).toEqual({
      vaults: [
        { id: "id-alpha", slug: "alpha", name: "Alpha", role: "owner", readOnly: false },
        { id: "id-beta", slug: "beta", name: "Beta", role: "viewer", readOnly: true },
      ],
      includesFutureVaults: true,
    });
  });

  it("routes a call to the named vault by slug or id, opening only that vault", async () => {
    const { client, fakes, opened } = await connectMulti();
    const write = await client.callTool({
      name: "upsert_concept",
      arguments: { vault: "alpha", title: "New note", body: "hello" },
    });
    expect(write.isError).toBeFalsy();
    expect(upsertConceptOutputSchema.strict().safeParse(JSON.parse(textBlocks(write)[0])).success).toBe(true);
    expect(fakes.get("id-alpha")!.state.upserts).toHaveLength(1);
    const read = await client.callTool({ name: "vault_stats", arguments: { vault: "id-beta" } });
    expect(read.isError).toBeFalsy();
    expect(opened).toEqual(["id-alpha", "id-beta"]);
  });

  it("refuses a write on a viewer vault, an unknown vault and a missing vault arg", async () => {
    const { client, fakes } = await connectMulti();
    const viewerWrite = await client.callTool({
      name: "upsert_concept",
      arguments: { vault: "beta", title: "Nope", body: "x" },
    });
    expect(viewerWrite.isError).toBe(true);
    expect(textBlocks(viewerWrite)[0]).toContain("read-only");
    expect(fakes.get("id-beta")?.state.upserts ?? []).toHaveLength(0);
    const unknown = await client.callTool({ name: "vault_stats", arguments: { vault: "gamma" } });
    expect(unknown.isError).toBe(true);
    expect(textBlocks(unknown)[0]).toContain("list_vaults");
    const missing = await client.callTool({ name: "vault_stats", arguments: {} });
    expect(missing.isError).toBe(true);
  });

  it("registers only the read tools when every vault is viewer-only", async () => {
    const { client } = await connectMulti({ vaults: [VAULTS[1], { ...VAULTS[0], role: "viewer" }] });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(["list_vaults", ...PUBLIC_VAULT_READ_TOOL_NAMES]);
    expect(client.getInstructions()).toContain("read-only");
  });

  it("resolveVaultArg: id beats slug, and a slug shared by two vaults needs the id", () => {
    const twins = [
      { id: "a1", slug: "product", name: "Product", role: "owner" as const },
      { id: "b2", slug: "product", name: "Product", role: "editor" as const },
    ];
    expect(resolveVaultArg(twins, "b2")).toMatchObject({ ok: true, vault: { id: "b2" } });
    const shared = resolveVaultArg(twins, "product");
    expect(shared.ok).toBe(false);
    expect(!shared.ok && shared.message).toContain("pass its id");
  });
});

describe("last accessed on the remote MCP surfaces (SPEC-CLOUD.md \"Last accessed (cloud)\")", () => {
  async function connectServer(server: ReturnType<typeof buildMcpServer>): Promise<Client> {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  const withAccess = () => {
    const vault = fakeVault();
    const calls: { id: string; opts?: { accessedBy?: string } }[] = [];
    const base = vault.getConcept;
    vault.getConcept = async (id, opts) => {
      calls.push({ id, opts });
      const res = await base(id, opts);
      return res.concept
        ? {
            concept: {
              ...res.concept,
              lastAccessedAt: "2026-12-01T00:00:00.000Z",
              lastAccessedBy: "Alice Smith",
              neighbors: res.concept.neighbors.map((n) => ({ ...n, lastAccessedBy: "Bob" }) as never),
            },
          }
        : res;
    };
    return { vault, calls };
  };

  it("the public-token surface never shows who read a concept, nor records a read", async () => {
    const { vault, calls } = withAccess();
    const client = await connectServer(buildPublicVaultMcpServer(vault));
    const result = await client.callTool({ name: "get_concept", arguments: { id: "lead-scoring", accessedBy: "spoof" } });
    const text = textBlocks(result)[0];
    expect(text).not.toMatch(/lastAccessed|Alice Smith|Bob/);
    expect(JSON.parse(text).id).toBe("lead-scoring");
    expect(calls[0].opts?.accessedBy).toBeUndefined();
  });

  it("a key connection records the key's name and sees the fields", async () => {
    const { vault, calls } = withAccess();
    const client = await connect(vault, { accessor: async () => "ci-key" });
    const result = await client.callTool({ name: "get_concept", arguments: { id: "lead-scoring" } });
    expect(JSON.parse(textBlocks(result)[0]).lastAccessedBy).toBe("Alice Smith");
    expect(calls[0].opts?.accessedBy).toBe("ci-key");
    await client.callTool({ name: "get_concept", arguments: { id: "lead-scoring", accessedBy: "herdr:x" } });
    expect(calls[1].opts?.accessedBy).toBe("herdr:x");
  });

  it("the public-token surface refuses notAccessedSince (no access-time oracle)", async () => {
    const { vault } = withAccess();
    const client = await connectServer(buildPublicVaultMcpServer(vault));
    for (const [name, args] of [
      ["list_concepts", { notAccessedSince: "2026-12-14T10:00:00Z" }],
      ["search_concepts", { query: "lead", notAccessedSince: "30d" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(textBlocks(result)[0]).toMatch(/not available on a public vault/);
    }
    const plain = await client.callTool({ name: "list_concepts", arguments: {} });
    expect(plain.isError ?? false).toBe(false);
  });

  it("redactResult leaves markdown and access-free JSON untouched", () => {
    const md = { content: [{ type: "text" as const, text: "# Briefing" }, { type: "text" as const, text: '{"included":[]}' }] };
    expect(redactResult(md)).toEqual(md);
  });
});
