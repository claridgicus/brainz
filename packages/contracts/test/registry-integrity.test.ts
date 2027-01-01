/**
 * Registry integrity + wire-shape round-trips across the WHOLE contract
 * surface: every MCP tool (authed + public) has a unique name and schemas
 * that accept a realistic sample payload, and every REST/CLI schema
 * round-trips a sample of the shipped shape.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  apiConceptSchema,
  apiErrorSchema,
  apiKeyCreateRequestSchema,
  apiKeyCreateResponseSchema,
  apiKeyListResponseSchema,
  apiKeySchema,
  cliReindexJsonSchema,
  cliShowJsonSchema,
  CLOUD_MCP_TOOLS,
  CLOUD_MCP_TOOL_NAMES,
  conceptListResponseSchema,
  contextRequestSchema,
  contextResponseSchema,
  MCP_TOOLS,
  MCP_TOOL_NAMES,
  MULTI_VAULT_MCP_TOOLS,
  MULTI_VAULT_MCP_TOOL_NAMES,
  AGENT_KEY_MCP_TOOLS,
  OAUTH_MCP_TOOLS,
  OAUTH_MCP_TOOL_NAMES,
  withVaultRoutingArg,
  PUBLIC_MCP_TOOLS,
  PUBLIC_MCP_TOOL_NAMES,
  PUBLIC_VAULT_READ_TOOL_NAMES,
  relatedQuerySchema,
  searchQuerySchema,
  inviteAcceptResponseSchema,
  inviteCreateRequestSchema,
  inviteCreateResponseSchema,
  inviteListResponseSchema,
  memberListResponseSchema,
  memberUpdateRequestSchema,
  vaultCreateRequestSchema,
  vaultListResponseSchema,
  vaultRoleSchema,
  vaultSchema,
  vaultUpdateRequestSchema,
  toolAnnotationsSchema,
  type ToolAnnotations,
  type CloudMcpToolName,
  type McpToolName,
  type MultiVaultMcpToolName,
  type OAuthMcpToolName,
  type PublicMcpToolName,
} from "../src/index.js";

// ------------------------------------------------------- registry integrity

type AnyToolName = McpToolName | PublicMcpToolName | CloudMcpToolName | MultiVaultMcpToolName | OAuthMcpToolName;

/** A realistic, minimal INPUT sample for every tool (authed + public + cloud). */
const INPUT_SAMPLES: Record<AnyToolName, unknown> = {
  search_concepts: { query: "lead scoring" },
  get_concept: { id: "lead-scoring" },
  get_related: { id: "lead-scoring", depth: 2 },
  get_context: { query: "auth", tokenBudget: 500 },
  upsert_concept: {
    title: "Billing domain",
    body: "Links [[invoicing]].",
    type: "domain",
    codeAreas: ["apps/billing/**"],
    relations: { governs: ["invoicing"] },
  },
  delete_concept: { id: "test-concept" },
  link_concepts: { from: "a", to: "b", relation: "depends_on" },
  list_concepts: { type: "spec" },
  vault_stats: {},
  onboard: { action: "start", productName: "Acme" },
  sync: { action: "start", areaList: ["packages/engine"], changedPaths: ["packages/engine/src/sync.ts"] },
  session_hook: { client: "claude-code" },
  dream: { action: "revert", id: "dream-20261027030000" },
  list_tasks: { taskStatus: "open" },
  burndown: { scope: "sprint-1", unit: "points", metrics: ["series", "stale"] },
  task_events: { since: "tf1.do.2a", limit: 50, tags: ["ready"], epic: "epic-a" },
  set_lane: { id: "task-a", lane: { branch: "feat", review: { verdict: "approve", sha: "abc" }, terminal: null }, state: "review" },
  clear_lane: { id: "task-a" },
  transition_task: { id: "task-a", to: "in_progress", note: "picked up", by: "ops" },
  take_task: { takenBy: "fleet-1" },
  complete_task: { id: "task-a", outcome: "Shipped it." },
  create_task: { title: "Fix auth", body: "Details", domain: "auth", tags: ["high"] },
  ack_decisions: { taskId: "task-a", by: "fleet-1" },
  ask_decision: {
    question: "Split it?",
    options: [{ id: "yes", label: "Yes", detail: "Two lanes." }],
    recommended: "yes",
    key: "split",
    blocks: ["task-a"],
    context: [{ label: "PR 1", url: "https://example.com/pr/1" }],
    urgency: "high",
  },
  get_decision: { id: "decision-split-it" },
  list_decisions: { state: "pending", since: "2026-12-01T00:00:00.000Z", limit: 20 },
  answer_decision: { id: "decision-split-it", option: "yes", note: "Go." },
  signup: { vaultName: "Acme Brain" },
  sign_in: { email: "human@example.com" },
  claim: { email: "human@example.com" },
  list_vaults: {},
  create_vault: { name: "Side project", slug: "side-project" },
};

const META = {
  id: "lead-scoring",
  title: "Lead scoring",
  type: "feature",
  status: "active",
  tags: ["crm"],
} as const;

const REQUEST = {
  id: "decision-split-it",
  title: "Split it?",
  state: "pending",
  question: "Split it?",
  options: [{ id: "yes", label: "Yes", detail: "Two lanes." }],
  recommended: "yes",
  allowFreeText: true,
  askedBy: "fleet-1",
  askedAt: "2026-12-30T00:00:00.000Z",
  blocks: ["task-a"],
  context: [],
  urgency: "normal",
} as const;
const ANSWERED = { ...REQUEST, state: "answered", answer: { option: "yes", by: "Jo", at: "2026-12-31T00:00:00.000Z" } } as const;

/** A realistic OUTPUT sample for every tool (get_context's is its JSON footer). */
const OUTPUT_SAMPLES: Record<AnyToolName, unknown> = {
  search_concepts: { hits: [{ id: "a", title: "A", type: "feature", score: 1.2, snippet: "…" }] },
  get_concept: {
    ...META,
    filePath: "concepts/lead-scoring.md",
    body: "Scores leads.",
    neighbors: [{ ...META, id: "auth", title: "Auth", relation: "depends_on", direction: "out" }],
  },
  get_related: { id: "lead-scoring", related: [{ ...META, distance: 1, via: [{ from: "lead-scoring", to: "auth", relation: "depends_on" }] }] },
  get_context: { included: ["a", "b"], truncated: true, approxTokens: 480 },
  upsert_concept: { ...META, filePath: "concepts/lead-scoring.md" },
  delete_concept: { deleted: true, id: "test-concept" },
  link_concepts: { ok: true, from: "a", to: "b", relation: "depends_on" },
  list_concepts: { count: 1, concepts: [META] },
  vault_stats: {
    concepts: 4,
    edges: 5,
    products: ["crm"],
    tags: ["auth"],
    byType: { feature: 2 },
    onboarded: true,
    openTasks: 1,
    orphans: 0,
    orphanIds: [],
    embeddings: "ready",
  },
  onboard: { onboarded: false, conceptCount: 4, byType: { feature: 2 } },
  sync: {
    onboarded: true,
    lastSyncedAt: "2026-07-01T00:00:00.000Z",
    stale: false,
    conceptCount: 4,
    byType: { feature: 2 },
  },
  session_hook: "# Session hook playbook\n\nInstall a session-start hook…",
  dream: {
    status: "done",
    id: "dream-20261027030000",
    entry: {
      id: "dream-20261027030000",
      trigger: "manual",
      startedAt: "2026-10-27T03:00:00.000Z",
      finishedAt: "2026-10-27T03:00:02.000Z",
      status: "light-only",
      light: { changed: 3, duplicates: 1, outcomes: 1, orphans: 0, pendingLinks: 0, missingCodeAreas: 2 },
      rem: { status: "skipped", reason: "no LLM provider available", calls: 0, proposals: 0, themes: [] },
      deep: {
        status: "skipped",
        reason: "REM skipped",
        touched: 0,
        allowance: 0,
        merged: 0,
        promoted: 0,
        linked: 0,
        contradictions: 0,
      },
      applied: [],
      rejected: {},
      markdown: "## Dream dream-20261027030000 — light-only\n",
    },
  },
  list_tasks: {
    count: 1,
    tasks: [{ ...META, id: "task-a", title: "Task A", type: "task", taskStatus: "open" }],
  },
  burndown: {
    scope: { id: "sprint-1", kind: "concept", title: "Sprint 1", type: "iteration", startDate: "2026-11-02", endDate: "2026-11-13" },
    window: { from: "2026-11-02T00:00:00.000Z", to: "2026-11-14T00:00:00.000Z", now: "2026-11-05T00:00:00.000Z", bucket: "day", unit: "points" },
    totals: { scope: 8, done: 3, open: 5, taken: 2, unestimated: 0 },
    series: [{ at: "2026-11-02T00:00:00.000Z", scope: 8, done: 0, open: 8, taken: 0, ideal: 8 }],
    stale: [{ id: "task-a", title: "Task A", takenBy: "fleet-1", takenAt: "2026-11-03T00:00:00.000Z", ageHours: 48 }],
  },
  task_events: {
    events: [
      { at: "2026-11-20T00:00:00.000Z", task: "task-a", kind: "taken", by: "herdr:a" },
      { at: "2026-11-20T00:00:01.000Z", task: "task-a", kind: "edited", fields: ["body"] },
      { at: "2026-11-20T00:00:02.000Z", task: "task-a", kind: "decision", concept: "d-1", change: "linked" },
      { at: "2026-11-20T00:00:03.000Z", task: "task-a", kind: "lane", lane: { branch: "feat", updatedAt: "2026-11-20T00:00:03.000Z" } },
      { at: "2026-11-20T00:00:04.000Z", task: "task-a", kind: "lane", lane: null },
      { at: "2026-11-20T00:00:05.000Z", task: "task-a", kind: "transition", from: "triaged", to: "in_progress", by: "ops", note: "picked up" },
    ],
    cursor: "tf1.do.5",
    hasMore: false,
  },
  set_lane: {
    task: {
      ...META,
      id: "task-a",
      title: "Task A",
      type: "task",
      taskStatus: "taken",
      tags: ["job-review"],
      lane: { branch: "feat", gate: { status: "pass", sha: "abc" }, updatedAt: "2026-11-20T00:00:00.000Z" },
    },
  },
  clear_lane: { task: { ...META, id: "task-a", title: "Task A", type: "task", taskStatus: "done" } },
  transition_task: {
    task: {
      ...META,
      id: "task-a",
      title: "Task A",
      type: "task",
      taskStatus: "taken",
      state: "in_progress",
      refs: [{ kind: "pr", id: "42", url: "https://github.test/pr/42" }],
    },
    from: "triaged",
    to: "in_progress",
  },
  take_task: {
    task: { ...META, id: "task-a", title: "Task A", type: "task", taskStatus: "taken" },
    body: "Do the thing.",
    context: { markdown: "## Task A", included: ["task-a"], truncated: false, approxTokens: 8 },
    decisions: [
      {
        id: "decision-x",
        title: "Use X",
        type: "decision",
        status: "active",
        from: "epic-a",
        relation: "governs",
        depth: 2,
        at: "2026-12-01T00:00:00.000Z",
        supersedes: ["decision-w"],
        new: true,
      },
    ],
    decisionsTotal: 1,
    decisionsSince: ["decision-x"],
  },
  complete_task: {
    task: { ...META, id: "task-a", title: "Task A", type: "task", taskStatus: "done" },
    reminder: "index what changed via upsert_concept",
    warning: "This outcome reads like a decision.",
    suggestedScopes: [{ id: "epic-a", title: "Epic A", type: "epic" }],
  },
  ack_decisions: { task: "task-a", ackedAt: "2026-12-02T00:00:00.000Z", acked: ["decision-x"] },
  ask_decision: { decision: REQUEST, existing: false },
  get_decision: { decision: ANSWERED, body: "Split it?\n" },
  list_decisions: { total: 2, decisions: [REQUEST, ANSWERED] },
  answer_decision: { decision: ANSWERED },
  create_task: {
    ...META,
    id: "task-a",
    title: "Task A",
    type: "task",
    taskStatus: "open",
    filePath: "concepts/task-a.md",
    resolution: "created",
  },
  signup: {
    apiKey: "bz_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    vaultSlug: "acme-brain",
    expiresAt: "2026-07-18T00:00:00.000Z",
    claimEmailSent: true,
  },
  sign_in: { status: "sent" },
  claim: { status: "sent", expiresAt: "2026-07-12T00:00:00.000Z" },
  list_vaults: {
    vaults: [
      { id: "v-1", slug: "brainz", name: "Brainz", role: "owner", readOnly: false },
      { id: "v-2", slug: "shared", name: "Shared", role: "viewer", readOnly: true },
    ],
    includesFutureVaults: false,
  },
  create_vault: {
    vault: { id: "v-3", slug: "side-project", name: "Side project" },
    vaults: [
      { id: "v-1", slug: "brainz", name: "Brainz", role: "owner", readOnly: false },
      { id: "v-3", slug: "side-project", name: "Side project", role: "owner", readOnly: false },
    ],
    includesFutureVaults: false,
    notice: "This connection now covers 2 vaults.",
  },
};

describe("tool registry integrity (MCP_TOOLS + PUBLIC_MCP_TOOLS + CLOUD_MCP_TOOLS + MULTI_VAULT_MCP_TOOLS + OAUTH_MCP_TOOLS)", () => {
  const allTools = [...MCP_TOOLS, ...PUBLIC_MCP_TOOLS, ...CLOUD_MCP_TOOLS, ...MULTI_VAULT_MCP_TOOLS, ...OAUTH_MCP_TOOLS];

  it("names are unique across ALL registries combined", () => {
    const names = allTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(
      MCP_TOOL_NAMES.length +
        PUBLIC_MCP_TOOL_NAMES.length +
        CLOUD_MCP_TOOL_NAMES.length +
        MULTI_VAULT_MCP_TOOL_NAMES.length +
        OAUTH_MCP_TOOL_NAMES.length,
    );
  });

  it("every tool's inputSchema parses its sample payload", () => {
    for (const tool of allTools) {
      const sample = INPUT_SAMPLES[tool.name];
      const parsed = (tool.inputSchema as z.ZodTypeAny).safeParse(sample);
      expect(parsed.success, `${tool.name} input sample must parse`).toBe(true);
    }
  });

  it("every tool's inputSchema rejects a wrong-typed payload", () => {
    // These take {} and (non-strict) tolerate junk keys; every other tool must
    // have a sample here, with a field of the wrong type or a required one missing.
    const noInput: AnyToolName[] = ["vault_stats", "list_vaults"];
    const bad: Partial<Record<AnyToolName, unknown>> = {
      list_tasks: { taskStatus: "banana" },
      take_task: { id: 42 },
      complete_task: { id: "task-a" }, // outcome is required
      create_task: { title: "x", body: 42 },
      search_concepts: { query: 42 },
      get_concept: { id: 42 },
      get_related: { id: "x", depth: "deep" },
      get_context: { tokenBudget: "big" },
      upsert_concept: { title: "x", body: 42 },
      delete_concept: { id: 42 },
      link_concepts: { from: "a" },
      list_concepts: { type: "banana" },
      onboard: { action: "restart" },
      sync: { action: "restart" },
      session_hook: { client: "emacs" },
      dream: { action: "nap" },
      burndown: { unit: "hours" },
      task_events: { limit: 0 },
      set_lane: { id: "task-a", state: "bogus" },
      clear_lane: {},
      transition_task: { id: "task-a" },
      ack_decisions: {},
      ask_decision: { question: "x", context: [{ label: "x", url: "javascript:alert(1)" }] },
      get_decision: {},
      list_decisions: { state: "held" },
      answer_decision: { option: "yes" },
      signup: { email: "not-an-email" },
      sign_in: { email: "not-an-email" },
      claim: { email: "not-an-email" },
      create_vault: { name: "" },
    };
    for (const tool of allTools) {
      if (noInput.includes(tool.name)) continue;
      const sample = bad[tool.name];
      expect(sample, `${tool.name} needs a bad sample`).toBeDefined();
      const parsed = (tool.inputSchema as z.ZodTypeAny).safeParse(sample);
      expect(parsed.success, `${tool.name} must reject ${JSON.stringify(sample)}`).toBe(false);
    }
  });

  it("every tool's outputSchema parses its sample payload", () => {
    for (const tool of allTools) {
      const sample = OUTPUT_SAMPLES[tool.name];
      const parsed = (tool.outputSchema as z.ZodTypeAny).safeParse(sample);
      expect(parsed.success, `${tool.name} output sample must parse`).toBe(true);
    }
  });

  it("input schemas are plain-JSON safe (no transforms lost over the wire)", () => {
    for (const tool of allTools) {
      const sample = INPUT_SAMPLES[tool.name];
      const parsed = (tool.inputSchema as z.ZodTypeAny).parse(JSON.parse(JSON.stringify(sample)));
      // Round-tripping the parsed value through JSON must be lossless.
      expect(JSON.parse(JSON.stringify(parsed))).toEqual(parsed);
    }
  });

  it("PUBLIC_VAULT_READ_TOOL_NAMES is a strict READ subset of MCP_TOOLS (public vaults)", () => {
    // Every viewer-scoped public tool is a real MCP tool …
    for (const n of PUBLIC_VAULT_READ_TOOL_NAMES) {
      expect(MCP_TOOL_NAMES).toContain(n);
    }
    // … and NONE of the write / task / onboard tools leak into the read set:
    // a public token must never reach a mutation.
    const WRITE_OR_MUTATION = [
      "upsert_concept",
      "delete_concept",
      "link_concepts",
      "onboard",
      "sync",
      "session_hook",
      "dream",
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
    for (const w of WRITE_OR_MUTATION) {
      expect(PUBLIC_VAULT_READ_TOOL_NAMES).not.toContain(w);
    }
    // …nor the account tools (signup/sign_in/claim).
    for (const acct of [...PUBLIC_MCP_TOOL_NAMES, ...CLOUD_MCP_TOOL_NAMES]) {
      expect(PUBLIC_VAULT_READ_TOOL_NAMES as readonly string[]).not.toContain(acct);
    }
    // No duplicates.
    expect(new Set(PUBLIC_VAULT_READ_TOOL_NAMES).size).toBe(PUBLIC_VAULT_READ_TOOL_NAMES.length);
  });

  it("every tool has a title and a complete, explicit annotation set", () => {
    for (const tool of allTools) {
      expect(tool.title.trim(), `${tool.name} title`).not.toBe("");
      const parsed = toolAnnotationsSchema.safeParse(tool.annotations);
      expect(parsed.success, `${tool.name} annotations must be complete`).toBe(true);
      // A read-only tool can't also be destructive.
      if (tool.annotations.readOnlyHint) expect(tool.annotations.destructiveHint, tool.name).toBe(false);
    }
  });

  it("annotations match each handler's behavior (directory submissions)", () => {
    const hints = Object.fromEntries(
      allTools.map((t) => [t.name, t.annotations]),
    ) as Record<AnyToolName, ToolAnnotations>;
    const flags = (n: AnyToolName) => {
      const a = hints[n];
      return [a.readOnlyHint, a.destructiveHint, a.openWorldHint];
    };
    // [readOnly, destructive, openWorld]
    const EXPECTED: Record<AnyToolName, [boolean, boolean, boolean]> = {
      search_concepts: [true, false, false],
      get_concept: [true, false, false],
      get_related: [true, false, false],
      get_context: [true, false, false],
      list_concepts: [true, false, false],
      vault_stats: [true, false, false],
      session_hook: [true, false, false],
      list_tasks: [true, false, false],
      burndown: [true, false, false],
      task_events: [true, false, false],
      set_lane: [false, false, false],
      clear_lane: [false, false, false],
      transition_task: [false, false, false],
      upsert_concept: [false, true, false],
      delete_concept: [false, true, false],
      dream: [false, true, true],
      link_concepts: [false, false, false],
      onboard: [false, false, false],
      sync: [false, false, false],
      take_task: [false, false, false],
      complete_task: [false, false, false],
      create_task: [false, false, false],
      ack_decisions: [false, false, false],
      ask_decision: [false, false, false],
      get_decision: [true, false, false],
      list_decisions: [true, false, false],
      answer_decision: [false, false, false],
      signup: [false, false, true],
      sign_in: [false, false, true],
      claim: [false, false, true],
      list_vaults: [true, false, false],
      create_vault: [false, false, false],
    };
    for (const tool of allTools) expect(flags(tool.name), tool.name).toEqual(EXPECTED[tool.name]);
    // Every public-vault (viewer) tool is read-only.
    for (const n of PUBLIC_VAULT_READ_TOOL_NAMES) expect(hints[n].readOnlyHint, n).toBe(true);
  });

  it("create_vault: the bz_ key variant shares the OAuth entry's name, shapes and annotations", () => {
    const [oauth] = OAUTH_MCP_TOOLS;
    const [agent] = AGENT_KEY_MCP_TOOLS;
    expect(agent.name).toBe(oauth.name);
    expect(agent.inputSchema).toBe(oauth.inputSchema);
    expect(agent.outputSchema).toBe(oauth.outputSchema);
    expect(agent.annotations).toEqual(oauth.annotations);
    // Only the key variant mentions a key (no API keys on the directory surface).
    expect(oauth.description).not.toMatch(/api key/i);
    expect(agent.description).toMatch(/API key/);
  });

  it("multi-vault routing: every vault tool's input + a required `vault` parses, and omitting it fails", () => {
    for (const tool of MCP_TOOLS) {
      const routed = withVaultRoutingArg(tool.inputSchema as z.AnyZodObject);
      const sample = INPUT_SAMPLES[tool.name] as Record<string, unknown>;
      expect(routed.safeParse({ ...sample, vault: "brainz" }).success, tool.name).toBe(true);
      expect(routed.safeParse(sample).success, `${tool.name} without vault`).toBe(false);
      expect(routed.safeParse({ ...sample, vault: "" }).success, `${tool.name} empty vault`).toBe(false);
    }
  });
});

// -------------------------------------------------------- REST wire shapes

describe("REST schemas round-trip the shipped shapes", () => {
  it("vault + vault list (Wave M: caller's role required, memberCount optional)", () => {
    const vault = {
      id: "v1",
      slug: "my-vault",
      name: "My vault",
      createdAt: "2026-07-10T00:00:00.000Z",
      role: "owner",
      memberCount: 2,
    };
    expect(vaultSchema.parse(vault)).toEqual(vault);
    expect(vaultListResponseSchema.parse({ vaults: [vault] })).toEqual({ vaults: [vault] });
    // memberCount may be omitted; role may not.
    const { memberCount: _mc, ...noCount } = vault;
    expect(vaultSchema.safeParse(noCount).success).toBe(true);
    const { role: _r, ...noRole } = vault;
    expect(vaultSchema.safeParse(noRole).success).toBe(false);
  });

  it("members + invites (Wave M wire shapes)", () => {
    expect(vaultRoleSchema.options).toEqual(["owner", "editor", "viewer"]);
    const member = {
      userId: "u1",
      email: "a@example.com",
      name: "A",
      role: "editor",
      createdAt: "2026-07-10T00:00:00.000Z",
    };
    expect(memberListResponseSchema.parse({ members: [member] })).toEqual({ members: [member] });
    expect(memberUpdateRequestSchema.safeParse({ role: "viewer" }).success).toBe(true);
    expect(memberUpdateRequestSchema.safeParse({ role: "boss" }).success).toBe(false);

    const invite = {
      id: "i1",
      email: "b@example.com",
      role: "viewer",
      createdAt: "2026-07-10T00:00:00.000Z",
      expiresAt: "2026-07-24T00:00:00.000Z",
      invitedBy: "James",
    };
    expect(inviteListResponseSchema.parse({ invites: [invite] })).toEqual({ invites: [invite] });
    // Create/resend responses carry the ONE-TIME url next to the invite.
    expect(
      inviteCreateResponseSchema.parse({ invite, url: "https://x/invite/abc" }),
    ).toEqual({ invite, url: "https://x/invite/abc" });
    expect(inviteCreateRequestSchema.safeParse({ email: "not-an-email", role: "editor" }).success).toBe(false);
    expect(
      inviteAcceptResponseSchema.parse({ vaultId: "v1", slug: "s", role: "viewer", alreadyMember: false }),
    ).toEqual({ vaultId: "v1", slug: "s", role: "viewer", alreadyMember: false });
  });

  it("vault create/update requests validate name and optional slug", () => {
    expect(vaultCreateRequestSchema.safeParse({ name: "Acme" }).success).toBe(true);
    expect(vaultCreateRequestSchema.safeParse({ name: "Acme", slug: "acme" }).success).toBe(true);
    expect(vaultCreateRequestSchema.safeParse({ name: "" }).success).toBe(false);
    expect(vaultCreateRequestSchema.safeParse({}).success).toBe(false);
    expect(vaultUpdateRequestSchema.safeParse({}).success).toBe(true); // PATCH: all optional
    expect(vaultUpdateRequestSchema.safeParse({ slug: "" }).success).toBe(false);
  });

  it("api key shapes: plaintext only on create, never in the list", () => {
    const key = {
      id: "k1",
      vaultId: "v1",
      name: "ci-key",
      keyPrefix: "bz_a1B2c…",
      createdAt: "2026-07-10T00:00:00.000Z",
      lastUsedAt: null,
    };
    expect(apiKeySchema.parse(key)).toEqual(key);
    expect(apiKeyCreateResponseSchema.safeParse({ ...key, key: "bz_x".padEnd(35, "0") }).success).toBe(true);
    expect(apiKeyCreateResponseSchema.safeParse(key).success).toBe(false); // create MUST carry key
    expect(apiKeyListResponseSchema.safeParse({ keys: [key] }).success).toBe(true);
    expect(apiKeyCreateRequestSchema.safeParse({ name: "" }).success).toBe(false);
  });

  it("search query params coerce numeric strings and enforce bounds", () => {
    const parsed = searchQuerySchema.parse({ q: "auth", limit: "5" });
    expect(parsed).toMatchObject({ q: "auth", mode: "hybrid", limit: 5 });
    expect(searchQuerySchema.safeParse({ q: "" }).success).toBe(false);
    expect(searchQuerySchema.safeParse({ q: "x", limit: "51" }).success).toBe(false);
    expect(searchQuerySchema.safeParse({ q: "x", mode: "psychic" }).success).toBe(false);
    // The search type filter accepts the full 11-type ontology.
    expect(searchQuerySchema.safeParse({ q: "x", type: "domain" }).success).toBe(true);
    expect(searchQuerySchema.safeParse({ q: "x", type: "workflow" }).success).toBe(true);
    expect(searchQuerySchema.safeParse({ q: "x", type: "task" }).success).toBe(true);
  });

  it("related query params coerce depth and cap it at 3", () => {
    expect(relatedQuerySchema.parse({})).toEqual({ depth: 1 });
    expect(relatedQuerySchema.parse({ depth: "3", limit: "2" })).toEqual({ depth: 3, limit: 2 });
    expect(relatedQuerySchema.safeParse({ depth: "4" }).success).toBe(false);
    expect(relatedQuerySchema.safeParse({ depth: "0" }).success).toBe(false);
  });

  it("context request applies tool defaults; response is strict", () => {
    expect(contextRequestSchema.parse({ query: "auth" })).toMatchObject({ depth: 1, tokenBudget: 4000 });
    const bundle = {
      markdown: "## A (a)\n\nBody.",
      included: [{ id: "a", title: "A", type: "concept", status: "active", tags: [] }],
      truncated: false,
      approxTokens: 5,
    };
    expect(contextResponseSchema.parse(bundle)).toEqual(bundle);
    expect(contextResponseSchema.safeParse({ ...bundle, extra: 1 }).success).toBe(false);
  });

  it("apiConcept (GET .../concepts/:id) carries timestamps + body, never neighbors", () => {
    const wire = {
      id: "a",
      title: "A",
      type: "spec" as const,
      status: "active" as const,
      tags: [],
      codeAreas: ["src/**"],
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:00.000Z",
      body: "Body.",
    };
    expect(apiConceptSchema.parse(wire)).toEqual(wire);
    expect(apiConceptSchema.safeParse({ ...wire, neighbors: [] }).success).toBe(false);
  });

  it("concept list response reuses the list_concepts tool shape", () => {
    const payload = { count: 1, concepts: [META] };
    expect(conceptListResponseSchema.parse(payload)).toEqual(payload);
  });

  it("error envelope is { error }", () => {
    expect(apiErrorSchema.parse({ error: "vault not found" })).toEqual({ error: "vault not found" });
    expect(apiErrorSchema.safeParse({ message: "x" }).success).toBe(false);
  });
});

describe("CLI --json schemas round-trip", () => {
  const fullMeta = {
    id: "a",
    title: "A",
    type: "decision" as const,
    status: "active" as const,
    tags: ["x"],
    filePath: "/vault/concepts/a.md",
  };

  it("show: full concept + edge-level neighbors (pending → title null)", () => {
    const payload = {
      ...fullMeta,
      body: "Body.",
      neighbors: [
        { direction: "out", relation: "depends_on", id: "b", title: "B" },
        { direction: "out", relation: "related_to", id: "ghost", title: null },
      ],
    };
    expect(cliShowJsonSchema.parse(payload)).toEqual(payload);
  });

  it("reindex: VaultStats + embeddingStatus", () => {
    const payload = {
      concepts: 13,
      edges: 54,
      products: ["acme-crm"],
      tags: ["auth"],
      byType: { decision: 3 },
      onboarded: false,
      openTasks: 0,
      orphans: 0,
      orphanIds: [],
      embeddingStatus: "unavailable",
    };
    expect(cliReindexJsonSchema.parse(payload)).toEqual(payload);
    expect(cliReindexJsonSchema.safeParse({ ...payload, embeddingStatus: "maybe" }).success).toBe(false);
  });
});
