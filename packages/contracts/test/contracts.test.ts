import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ONBOARDING_NOTICE,
  ONBOARDING_NUDGE,
  SYNC_STALENESS_NOTICE,
  SYNC_STALENESS_NUDGE,
  TASK_COMPLETE_NOTICE,
  TASK_COMPLETE_REMINDER,
} from "@brainz/engine";
import {
  BUILTIN_CONCEPT_TYPES,
  createTaskConflictSchema,
  taskGuardPatchSchema,
  taskGuardSettingsSchema,
  CANONICAL_RELATIONS,
  claimInputSchema,
  claimOutputSchema,
  CLOUD_MCP_TOOLS,
  MULTI_VAULT_MCP_TOOLS,
  OAUTH_MCP_TOOLS,
  AGENT_KEY_MCP_TOOLS,
  CLOUD_MCP_TOOL_NAMES,
  CONCEPT_TYPES,
  apiConceptSchema,
  conceptTypeCreateRequestSchema,
  conceptTypeUpdateRequestSchema,
  conceptTypeWriteResponseSchema,
  fieldsRefusalSchema,
  conceptTypeEntrySchema,
  CONTRACTS_VERSION,
  serviceKeyCreateRequestSchema,
  serviceKeyRevokeQuerySchema,
  serviceKeyVaultPrefixSchema,
  serviceVaultCreateRequestSchema,
  serviceVaultKeyCreateRequestSchema,
  AGENT_MCP_PATH,
  DIRECTORY_HIDDEN_TOOL_NAMES,
  DIRECTORY_MCP_TOOL_NAMES,
  slugifyTypeKey,
  MCP_TOOLS,
  MCP_TOOL_NAMES,
  cliValidateJsonSchema,
  conceptMetaSchema,
  getContextOutputSchema,
  getMcpTool,
  graphResponseSchema,
  onboardCompleteOutputSchema,
  onboardInputSchema,
  onboardStatusOutputSchema,
  syncInputSchema,
  syncStatusOutputSchema,
  syncCompleteOutputSchema,
  PUBLIC_MCP_TOOLS,
  PUBLIC_MCP_TOOL_NAMES,
  searchConceptsOutputSchema,
  signInInputSchema,
  signInOutputSchema,
  signupInputSchema,
  signupOutputSchema,
  toolConceptMetaSchema,
  upsertConceptInputSchema,
  vaultStatsOutputSchema,
  connectedAppsResponseSchema,
} from "../src/index.js";

describe("CONTRACTS_VERSION", () => {
  it('is "51"', () => {
    // 51: search_concepts, list_concepts and the REST search take any concept
    //     type as a filter (custom types too), not only the built-in ones.
    // 49: decision requests: the ask_decision / get_decision / list_decisions /
    //     answer_decision tools, REST `/decisions`
    //     and the `decision_answered` task feed kind (`option`, `text`, `askedBy`).
    // 47: `brainz transition --json` (cliTransitionJsonSchema) prints
    //     `{task: {…}, from, to}` like transition_task and REST, not
    //     `{task: <id>, from, to, taskStatus}`; cliWorkflowJsonSchema names the
    //     existing `brainz workflow --json` shape.
    // 46: a service key's `vaultPrefix` is required on create (it reserves the
    //     slug range its vaults live in).
    // 45: task workflow hardening — the `transition` feed event gains optional
    //     `actor` (the authenticated caller, host-set); upsert_concept /
    //     create_task take refs loosely (taskRefInputSchema) so a bad ref is a
    //     fieldErrors refusal, not a schema error. Additive.
    // 44: the type violations report gains an optional `schemaErrors`
    //     (stored patterns the matcher refuses).
    // 43: CLI --json schemas for git vaults — `brainz init --json`
    //     (cliInitJsonSchema, with `git` on --git), `brainz migrate --json`
    //     (cliMigrateJsonSchema) and `brainz task-events --json`
    //     (cliTaskEventsJsonSchema = the task_events output). Additive.
    // 42: service provisioning — `bzs_` service keys, /api/service/** shapes,
    //     and vault keys gain an optional `role` (editor | viewer).
    // 41: typed concept schemas — a type registry entry gains an optional
    //     `schema` ({version, fields, body?}); type create/update accept one and
    //     answer with `violations`; concepts gain optional `fields`
    //     (upsert_concept / create_task input, reads); a refused write is
    //     fieldsRefusalSchema (REST 422). Additive.
    // 40: git-backed local vaults — upsert_concept input gains optional
    //     `baseCommit` (a stale base 3-way merges; overlapping body edits are
    //     refused with {conflict: "merge"}); get_concept / upsert_concept output
    //     gain optional `rev`. Feed cursors from git vaults are `tf2.<sha>`.
    //     Cloud refuses `baseCommit` until it stores vaults in git.
    // 39: connected apps — `connectedAppSchema` / `connectedAppsResponseSchema`
    //     for GET /api/account/connected-apps (a user's OAuth grants).
    // 38: task workflows — concept meta gains `state` / `refs` (taskRefSchema);
    //     upsert_concept / create_task gain state / refs; list_tasks gains a
    //     `state` filter and returns the vault's `workflow`; new
    //     `transition_task` tool (transitionTaskInputSchema /
    //     transitionTaskOutputSchema); feed kind `transition` (from, to, note);
    //     REST GET/PUT/DELETE .../task-workflow (taskWorkflowSchema),
    //     POST .../tasks/:id/transition, board move action "transition".
    //     Additive.
    // 37: the orphan guard (create_task `unlinked` refusal + autoLinked /
    //     unlinked results, upsert suggestedLinks, vault_stats/validate
    //     orphans, graph node `orphan`, dream attach phase, POST
    //     …/orphans/attach) and done tasks hidden by default (includeDone on
    //     list_tasks / search_concepts / list_concepts / get_context / REST,
    //     list_concepts taskStatus).
    // 36: vaults gain optional `website` (the project's site; the graph's
    //     centre shows its favicon via GET /api/vaults/:id/icon).
    // 35: graph nodes gain optional createdAt / updatedAt / taskStatus /
    //     takenBy (the Gource replay); the graph.layoutKind pref gains
    //     "gource". Additive.
    // 34: decision flow — take_task output gains decisions / decisionsTotal /
    //     decisionsSince (+ decisionsAckedAt), get_concept gains them optionally
    //     (tasks), list_tasks meta gains decisionCount / newDecisionCount,
    //     upsert_concept / complete_task output gain warning / suggestedScopes,
    //     feed events gain `via`; new `ack_decisions` tool
    //     (ackDecisionsInputSchema / ackDecisionsOutputSchema), REST GET
    //     .../tasks/:id/decisions (taskDecisionsResponseSchema) and POST
    //     .../tasks/:id/decisions/ack. Breaking: take_task's decision fields
    //     are required.
    // 33: `graph.typeFilters` pref drops its 64-entry / 64-char caps (only the
    //     value byte cap bounds it), so vaults with many or long custom types save.
    // 32: last accessed — concept meta (conceptMetaSchema, toolConceptMetaSchema,
    //     so every concept/task shape) gains lastAccessedAt / lastAccessedBy;
    //     graph nodes gain lastAccessedAt; get_concept / get_context gain an
    //     optional `accessedBy`; list_concepts / search_concepts gain
    //     `notAccessedSince`. Additive.
    // 31: the graph's Radial/Force toggle as the account pref graph.layoutKind.
    // 30: per-account view preferences — PREF_REGISTRY / parsePrefKey /
    //     validatePref, prefsResponseSchema, prefPutRequestSchema,
    //     prefResponseSchema for GET /api/prefs and PUT|DELETE /api/prefs/:key.
    //     Additive.
    // 29: create guard — create_task gains duplicateOf / reopen / force; its
    //     output carries `resolution` (+ reopened / relatedTo); a refusal is
    //     createTaskConflictSchema (exists | similar with candidates); REST
    //     POST .../tasks answers taskCreateResponseSchema or 409; new
    //     taskGuardSettingsSchema (GET/PATCH .../task-guard). Breaking: the
    //     create_task output's `resolution` is required.
    // 28: task event feed + lane state — new `task_events`, `set_lane` and
    //     `clear_lane` MCP tools (taskEventsInputSchema / taskFeedResultSchema,
    //     setLaneInputSchema / clearLaneInputSchema / laneOutputSchema), REST
    //     GET .../task-events (taskEventsQuerySchema) and PUT|DELETE
    //     .../tasks/:id/lane (setLaneBodySchema); concept meta gains `lane`
    //     (taskLaneSchema); feed kinds edited / decision / lane. Additive.
    // 27: taskEventSchema gains optional `backfilled: true` (a persisted
    //     synthesized pre-log event; replays first at its instant). Additive.
    // 26: conceptMembershipRequestSchema `relation` gains "any" (replace the
    //     containers of a type across part_of AND realizes; "No epic" refused
    //     while an inherited one remains). Additive.
    // 25: epics — built-in type `epic` (the 14th); create_task gains an
    //     optional `epic` id (another part_of edge). Additive.
    // 24: burndown — new `burndown` MCP tool (burndownInputSchema +
    //     burndownResultSchema; GET .../burndown via burndownQuerySchema),
    //     taskEventSchema; built-in types gain `iteration` and `milestone`;
    //     concept meta + upsert_concept gain startDate / endDate / estimate.
    //     Additive.
    // 23: per-vault dreaming settings — dreamSettingsSchema /
    //     dreamSettingsPatchSchema; `dream configure` takes runHourUtc, mode,
    //     phases, thresholds, caps, lossRail, llm; status gains `settings`; new
    //     `apply` action (dreamApplyOutputSchema) for propose mode; diary
    //     entries gain status proposed/dismissed, mode, proposals, decidedAt.
    // 22: `create_vault` — OAUTH_MCP_TOOLS (OAuth connections; the new vault
    //     joins the grant) and AGENT_KEY_MCP_TOOLS (bz_ keys on /mcp/agent;
    //     returns a new key), createVaultInput/OutputSchema. Additive.
    // 21: support inbox — supportReplyRequestSchema / supportReplyResponseSchema
    //     for POST /api/support/replies (REST only, not an MCP tool). Additive.
    // 20: multi-vault OAuth grants — MULTI_VAULT_MCP_TOOLS (`list_vaults`) and
    //     the required `vault` routing arg (vaultRoutingArgSchema,
    //     withVaultRoutingArg) on multi-vault connections. Additive: every
    //     single-vault surface is unchanged.
    // 19: directory policy — /mcp hands out no API keys (signup/sign_in move to
    //     AGENT_MCP_PATH), DIRECTORY_HIDDEN_TOOL_NAMES / DIRECTORY_MCP_TOOL_NAMES
    //     (session_hook off OAuth + the unauthenticated listing), and tool
    //     descriptions reworded to describe rather than steer. Additive.
    // 18: OAuth 2.1 for remote MCP — new oauth.ts shapes (protected-resource +
    //     authorization-server metadata, client registration, token response,
    //     error body) and OAUTH_VAULT_SCOPE. Additive.
    // 17: MCP tool annotations — every MCP_TOOLS / PUBLIC_MCP_TOOLS /
    //     CLOUD_MCP_TOOLS entry declares readOnly/destructive/openWorld hints.
    // 16: dreaming spend controls — dream status gains optional provider /
    //     killSwitch / spend (dreamKillSwitchSchema, dreamSpendSchema); new
    //     account dreaming REST shapes (llmKeyPutRequestSchema, llmKeyInfoSchema,
    //     accountDreamingSchema). Additive.
    // 15: dreaming — new `dream` MCP tool (dreamInputSchema + dreamOutputSchema,
    //     dreamDiaryEntrySchema); vault_stats output gains optional lastDreamAt.
    //     Additive.
    // 14: session defaults — new `session_hook` MCP tool (sessionHookInputSchema
    //     + sessionHookOutputSchema) that hands the caller a playbook for
    //     installing a session-start hook in its own harness. Additive.
    // 13: sync / re-onboard — new `sync` MCP tool (syncInputSchema +
    //     syncStatusOutputSchema/syncCompleteOutputSchema) that hands the caller
    //     a drift playbook, records last_synced_at, and appends to the running
    //     sync log; status output gains lastSyncedAt + stale. Additive.
    // 12: public vaults — anonymous read-only via an unguessable, revocable
    //     token (publicStatusSchema, publicEnableResponseSchema) +
    //     PUBLIC_VAULT_READ_TOOL_NAMES (the viewer-scoped MCP read subset);
    //     AND Wave TR — per-vault user-definable concept-type registry: concept
    //     `type` is no longer a strict enum on the wire (validated string,
    //     registry-resolved, unknown → concept); graph payload gains an optional
    //     `types` registry; new type-registry schemas + CRUD.
    // 10: onboarding at scale (onboard input gains optional areaList;
    //     status/complete output gain optional coverage report) + delete_concept
    //     MCP tool (remove a concept + its edges; idempotent no-op on missing id).
    // 8: Wave M — vault membership & email invites (role on vault shapes,
    //    member/invite schemas + endpoints).
    expect(CONTRACTS_VERSION).toBe("51");
  });
});

describe("connectedAppsResponseSchema", () => {
  const app = {
    id: "g1",
    clientName: "Claude",
    clientKind: "dcr",
    vaultScope: "all",
    vaults: [{ id: "v1", slug: "alpha", name: "Alpha" }],
    createdAt: "2026-12-17T00:00:00.000Z",
    lastRefreshAt: null,
  };
  it("accepts a grant and rejects unknown fields or scopes", () => {
    expect(connectedAppsResponseSchema.safeParse({ apps: [app] }).success).toBe(true);
    expect(connectedAppsResponseSchema.safeParse({ apps: [{ ...app, secret: "x" }] }).success).toBe(false);
    expect(connectedAppsResponseSchema.safeParse({ apps: [{ ...app, vaultScope: "some" }] }).success).toBe(false);
  });
});

describe("MCP_TOOLS registry", () => {
  it("declares the spec'd tools, in registration order", () => {
    expect(MCP_TOOL_NAMES).toEqual([
      "search_concepts",
      "get_concept",
      "get_related",
      "get_context",
      "upsert_concept",
      "delete_concept",
      "link_concepts",
      "list_concepts",
      "vault_stats",
      "onboard",
      "sync",
      "session_hook",
      "dream",
      "list_tasks",
      "burndown",
      "task_events",
      "set_lane",
      "clear_lane",
      "transition_task",
      "take_task",
      "complete_task",
      "create_task",
      "ack_decisions",
      "ask_decision",
      "get_decision",
      "list_decisions",
      "answer_decision",
    ]);
  });

  it("every tool carries a title, a non-empty description, and zod schemas", () => {
    for (const tool of MCP_TOOLS) {
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(50);
      expect(tool.inputSchema).toBeInstanceOf(z.ZodObject);
      expect(tool.outputSchema).toBeInstanceOf(z.ZodType);
    }
  });

  it("getMcpTool returns the registry entry and throws on unknown names", () => {
    expect(getMcpTool("search_concepts").title).toBe("Search concepts");
    expect(() => getMcpTool("nope" as never)).toThrow(/unknown MCP tool/);
  });

  it("input schemas apply the documented defaults", () => {
    const search = getMcpTool("search_concepts").inputSchema.parse({ query: "auth" });
    expect(search).toMatchObject({ query: "auth", mode: "hybrid", limit: 10 });
    const context = getMcpTool("get_context").inputSchema.parse({ ids: ["mrr"] });
    expect(context).toMatchObject({ depth: 1, tokenBudget: 4000 });
    const link = getMcpTool("link_concepts").inputSchema.parse({ from: "a", to: "b" });
    expect(link.relation).toBe("related_to");
  });
});

describe("PUBLIC_MCP_TOOLS registry (unauthenticated /mcp surface)", () => {
  it("declares exactly two tools: signup + sign_in", () => {
    expect(PUBLIC_MCP_TOOL_NAMES).toEqual(["signup", "sign_in"]);
    expect(PUBLIC_MCP_TOOLS).toHaveLength(2);
  });

  it("neither public tool is one of the 9 authenticated vault tools", () => {
    expect(MCP_TOOL_NAMES).not.toContain("signup");
    expect(MCP_TOOL_NAMES).not.toContain("sign_in");
  });

  it("signup carries a title, an orchestrator-facing description, and zod schemas", () => {
    const [signup] = PUBLIC_MCP_TOOLS;
    expect(signup.title.length).toBeGreaterThan(0);
    expect(signup.description.length).toBeGreaterThan(50);
    // The description must teach the guardrail model: anonymous signup, 7-day
    // unclaimed expiry, persistence via the claim tool, keep the key secret,
    // and NEVER any URL in the result.
    expect(signup.description).toMatch(/apiKey/i);
    expect(signup.description).toMatch(/7 days?/i);
    expect(signup.description).toMatch(/claim/);
    expect(signup.description).toMatch(/never log|never returned/i);
    expect(signup.description).toMatch(/no URL/i);
    expect(signup.description).not.toMatch(/loginUrl/);
    expect(signup.inputSchema).toBeInstanceOf(z.ZodObject);
    expect(signup.outputSchema).toBeInstanceOf(z.ZodType);
  });

  it("signup input is fully optional (anonymous); email is validated when present", () => {
    expect(signupInputSchema.safeParse({}).success).toBe(true);
    expect(signupInputSchema.safeParse({ vaultName: "Acme brain" }).success).toBe(true);
    expect(signupInputSchema.safeParse({ email: "human@example.com" }).success).toBe(true);
    expect(
      signupInputSchema.safeParse({ email: "human@example.com", vaultName: "Acme brain" }).success,
    ).toBe(true);
    expect(signupInputSchema.safeParse({ email: "not-an-email" }).success).toBe(false);
    expect(signupInputSchema.safeParse({ vaultName: "" }).success).toBe(false);
  });

  it("signup output round-trips, is strict, and carries NO URL or email fields", () => {
    const payload = {
      apiKey: "bz_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      vaultSlug: "my-vault",
      expiresAt: "2026-07-17T00:00:00.000Z",
      claimEmailSent: false,
    };
    const parsed = signupOutputSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(payload);
    // A URL of any kind in the output is a contract violation (strict shape).
    expect(signupOutputSchema.safeParse({ ...payload, loginUrl: "https://x" }).success).toBe(false);
    expect(signupOutputSchema.safeParse({ ...payload, claimUrl: "https://x" }).success).toBe(false);
    expect(signupOutputSchema.safeParse({ ...payload, email: "h@x.com" }).success).toBe(false);
  });

  it("sign_in requires a valid email and its description says the link is EMAILED, never returned", () => {
    const signIn = PUBLIC_MCP_TOOLS.find((t) => t.name === "sign_in")!;
    expect(signIn).toBeDefined();
    expect(signIn.title.length).toBeGreaterThan(0);
    expect(signIn.description.length).toBeGreaterThan(50);
    // Teaches the guardrail model: the link is emailed and never handed back.
    expect(signIn.description).toMatch(/EMAIL/i);
    expect(signIn.description).toMatch(/NEVER returned/i);
    expect(signIn.description).toMatch(/inbox/i);
    // A valid email is required; anything else is rejected.
    expect(signInInputSchema.safeParse({ email: "human@example.com" }).success).toBe(true);
    expect(signInInputSchema.safeParse({ email: "nope" }).success).toBe(false);
    expect(signInInputSchema.safeParse({}).success).toBe(false);
  });

  it("sign_in output is the generic strict {status:'sent'} — NO URL leaks", () => {
    expect(signInOutputSchema.safeParse({ status: "sent" }).success).toBe(true);
    // Strict shape: a login URL of any kind is a contract violation.
    expect(signInOutputSchema.safeParse({ status: "sent", loginUrl: "https://x" }).success).toBe(
      false,
    );
    expect(signInOutputSchema.safeParse({ status: "sent", url: "https://x" }).success).toBe(false);
    // The status is a fixed literal — no other value is valid.
    expect(signInOutputSchema.safeParse({ status: "queued" }).success).toBe(false);
  });
});

describe("CLOUD_MCP_TOOLS registry (cloud-only authenticated surface)", () => {
  it("declares exactly one tool: claim — never part of MCP_TOOLS", () => {
    expect(CLOUD_MCP_TOOL_NAMES).toEqual(["claim"]);
    expect(CLOUD_MCP_TOOLS).toHaveLength(1);
    expect(MCP_TOOL_NAMES).not.toContain("claim");
  });

  it("claim's description tells the agent the link is emailed, never returned", () => {
    const [claim] = CLOUD_MCP_TOOLS;
    expect(claim.title.length).toBeGreaterThan(0);
    expect(claim.description).toMatch(/email/i);
    expect(claim.description).toMatch(/NEVER returned/i);
    expect(claim.description).toMatch(/human/i);
    expect(claim.description).toMatch(/one request per email/i);
  });

  it("claim input requires a valid email", () => {
    expect(claimInputSchema.safeParse({ email: "human@example.com" }).success).toBe(true);
    expect(claimInputSchema.safeParse({ email: "nope" }).success).toBe(false);
    expect(claimInputSchema.safeParse({}).success).toBe(false);
  });

  it("claim output is strict {status: 'sent', expiresAt} — no token, no URL", () => {
    const payload = { status: "sent", expiresAt: "2026-07-12T00:00:00.000Z" };
    expect(claimOutputSchema.safeParse(payload).success).toBe(true);
    expect(claimOutputSchema.safeParse({ ...payload, url: "https://x" }).success).toBe(false);
    expect(claimOutputSchema.safeParse({ ...payload, token: "t" }).success).toBe(false);
    expect(claimOutputSchema.safeParse({ status: "queued", expiresAt: payload.expiresAt }).success).toBe(false);
  });
});

describe("output schemas encode the shipped shapes", () => {
  it("search_concepts hits are compact (no filePath) and strict", () => {
    const ok = searchConceptsOutputSchema.safeParse({
      hits: [{ id: "a", title: "A", type: "feature", score: 1.5, snippet: "…" }],
    });
    expect(ok.success).toBe(true);
    const extra = searchConceptsOutputSchema.safeParse({
      hits: [{ id: "a", title: "A", type: "feature", score: 1, snippet: "", filePath: "/x" }],
    });
    expect(extra.success).toBe(false);
  });

  it("get_context's outputSchema is the JSON footer of the two-block response", () => {
    expect(
      getContextOutputSchema.safeParse({ included: ["a", "b"], truncated: false, approxTokens: 120 })
        .success,
    ).toBe(true);
    expect(getContextOutputSchema.safeParse({ included: ["a"] }).success).toBe(false);
  });

  it("vault_stats output uses the `embeddings` key and reports onboarded", () => {
    const parsed = vaultStatsOutputSchema.safeParse({
      concepts: 13,
      edges: 54,
      products: ["acme-crm"],
      tags: ["auth"],
      byType: { decision: 3 },
      onboarded: false,
      openTasks: 2,
      orphans: 1,
      orphanIds: ["lonely"],
      embeddings: "unavailable",
    });
    expect(parsed.success).toBe(true);
    // onboarded is part of the v3 shape — its absence is a contract violation.
    expect(
      vaultStatsOutputSchema.safeParse({
        concepts: 0,
        edges: 0,
        products: [],
        tags: [],
        byType: {},
        embeddings: "ready",
      }).success,
    ).toBe(false);
  });

  it("search_concepts allows the optional onboarding notice", () => {
    expect(
      searchConceptsOutputSchema.safeParse({ notice: "vault not onboarded", hits: [] }).success,
    ).toBe(true);
    expect(searchConceptsOutputSchema.safeParse({ hits: [] }).success).toBe(true);
  });
});

describe("product ontology (v3)", () => {
  it("has the 14 concept types, additive over the original 6", () => {
    expect(CONCEPT_TYPES).toHaveLength(14);
    for (const t of ["concept", "feature", "decision", "constraint", "pattern", "glossary"]) {
      expect(CONCEPT_TYPES).toContain(t);
    }
    for (const t of ["domain", "story", "spec", "workflow", "task", "iteration", "milestone", "epic"]) {
      expect(CONCEPT_TYPES).toContain(t);
    }
  });

  it("documents the canonical relations incl. realized_by, governs, and task relations", () => {
    expect(CANONICAL_RELATIONS).toContain("realized_by");
    expect(CANONICAL_RELATIONS).toContain("governs");
    expect(CANONICAL_RELATIONS).toContain("part_of");
    expect(CANONICAL_RELATIONS).toContain("realizes");
    expect(CANONICAL_RELATIONS).toContain("governed_by");
  });

  it("concept metas round-trip the optional task fields (strict otherwise)", () => {
    const meta = {
      id: "task-fix-auth",
      title: "Fix auth",
      type: "task",
      status: "active",
      tags: ["high"],
      taskStatus: "taken",
      takenBy: "fleet-1",
      takenAt: "2026-07-11T00:00:00.000Z",
      filePath: "/v/concepts/task-fix-auth.md",
    };
    const parsed = conceptMetaSchema.safeParse(meta);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.taskStatus).toBe("taken");
    expect(parsed.success && parsed.data.takenBy).toBe("fleet-1");
  });

  it("concept metas round-trip codeAreas (optional, strict otherwise)", () => {
    const meta = {
      id: "session-refresh",
      title: "Session Refresh",
      type: "feature",
      status: "active",
      tags: [],
      codeAreas: ["packages/auth/src/session.ts", "apps/web/src/hooks/**"],
      filePath: "/v/concepts/session-refresh.md",
    };
    const parsed = conceptMetaSchema.safeParse(meta);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.codeAreas).toEqual(meta.codeAreas);
    // Compact tool meta carries them too; omission stays valid.
    const { filePath: _fp, ...tool } = meta;
    expect(toolConceptMetaSchema.safeParse(tool).success).toBe(true);
    expect(toolConceptMetaSchema.safeParse({ ...tool, codeAreas: undefined }).success).toBe(true);
  });

  it("create_task takes an optional epic id", () => {
    const createTask = MCP_TOOLS.find((t) => t.name === "create_task")!;
    expect(createTask.inputSchema.safeParse({ title: "T", body: "", epic: "checkout-v2" }).success).toBe(true);
    expect(createTask.inputSchema.safeParse({ title: "T", body: "" }).success).toBe(true);
    expect(createTask.inputSchema.safeParse({ title: "T", body: "", epic: 7 }).success).toBe(false);
    expect(createTask.description).toContain("epic");
  });

  it("create_task takes duplicateOf / reopen / force and reports a resolution", () => {
    const createTask = MCP_TOOLS.find((t) => t.name === "create_task")!;
    expect(createTask.inputSchema.safeParse({ title: "T", body: "", duplicateOf: "t", reopen: true }).success).toBe(true);
    expect(createTask.inputSchema.safeParse({ title: "T", body: "", force: true }).success).toBe(true);
    expect(createTask.inputSchema.safeParse({ title: "T", body: "", force: "yes" }).success).toBe(false);
    const task = { id: "t", title: "T", type: "task", status: "active", tags: [], taskStatus: "open", filePath: "concepts/t.md" };
    expect(createTask.outputSchema.safeParse({ ...task, resolution: "created" }).success).toBe(true);
    expect(createTask.outputSchema.safeParse({ ...task, resolution: "merged", reopened: true }).success).toBe(true);
    expect(createTask.outputSchema.safeParse({ ...task, resolution: "forced", relatedTo: ["t-old"] }).success).toBe(true);
    expect(createTask.outputSchema.safeParse(task).success).toBe(false);
    expect(createTask.description).toMatch(/duplicateOf/);
    expect(createTask.description).toMatch(/force/);
  });

  it("createTaskConflictSchema parses both refusals and rejects an empty candidate list", () => {
    expect(
      createTaskConflictSchema.safeParse({
        conflict: "exists",
        error: "exists",
        existing: { id: "t", title: "T", type: "task", taskStatus: "done" },
      }).success,
    ).toBe(true);
    const candidate = { id: "t", title: "T", type: "task", taskStatus: "open", score: 0.8, basis: "lexical" };
    expect(
      createTaskConflictSchema.safeParse({ conflict: "similar", error: "similar", candidates: [candidate], context: [] }).success,
    ).toBe(true);
    expect(
      createTaskConflictSchema.safeParse({ conflict: "similar", error: "similar", candidates: [], context: [] }).success,
    ).toBe(false);
  });

  it("task guard settings bound their thresholds", () => {
    const settings = { similarity: true, lexicalThreshold: 0.7, semanticThreshold: 0.9, autoLinkThreshold: 0.75, autoLinkMargin: 0.15 };
    expect(taskGuardSettingsSchema.safeParse(settings).success).toBe(true);
    expect(taskGuardSettingsSchema.safeParse({ ...settings, autoLinkThreshold: 0.2 }).success).toBe(false);
    expect(taskGuardPatchSchema.safeParse({ autoLinkMargin: 0.9 }).success).toBe(false);
    expect(taskGuardPatchSchema.safeParse({ lexicalThreshold: 0.1 }).success).toBe(false);
    expect(taskGuardPatchSchema.safeParse({}).success).toBe(true);
  });

  it("upsert_concept input accepts the built-in types and codeAreas", () => {
    const parsed = upsertConceptInputSchema.safeParse({
      title: "Billing domain",
      body: "…",
      type: "domain",
      codeAreas: ["apps/billing/**"],
      relations: { governs: ["invoicing"] },
    });
    expect(parsed.success).toBe(true);
  });

  it("upsert_concept `type` is a registry-validated string, not a strict enum (Wave TR)", () => {
    // Wire safety moved from the schema to the vault type registry: any string
    // is accepted at the boundary; the VaultDO resolves an unknown/removed type
    // to "concept". A custom registry type must be accepted here.
    expect(
      upsertConceptInputSchema.safeParse({ title: "x", body: "", type: "risk-item" }).success,
    ).toBe(true);
    // Still enforces that `type` is a STRING when present.
    expect(
      upsertConceptInputSchema.safeParse({ title: "x", body: "", type: 42 }).success,
    ).toBe(false);
  });
});

describe("onboard tool contract", () => {
  it("is the 9th tool with an agent-facing description", () => {
    const onboard = getMcpTool("onboard");
    expect(onboard.description).toMatch(/playbook/i);
    expect(onboard.description).toMatch(/upsert_concept/);
  });

  it("input takes start/complete/status actions", () => {
    expect(onboardInputSchema.safeParse({ action: "start", productName: "Acme" }).success).toBe(
      true,
    );
    expect(onboardInputSchema.safeParse({ action: "complete", summary: "done" }).success).toBe(
      true,
    );
    expect(onboardInputSchema.safeParse({ action: "status" }).success).toBe(true);
    expect(onboardInputSchema.safeParse({ action: "restart" }).success).toBe(false);
  });

  it("input accepts an optional areaList (status/complete continue loop)", () => {
    expect(
      onboardInputSchema.safeParse({ action: "status", areaList: ["packages/engine", "apps/cloud/src"] })
        .success,
    ).toBe(true);
    expect(
      onboardInputSchema.safeParse({ action: "complete", summary: "done", areaList: ["packages/engine"] })
        .success,
    ).toBe(true);
    // areaList must be strings.
    expect(onboardInputSchema.safeParse({ action: "status", areaList: [1, 2] }).success).toBe(false);
  });

  it("status/complete outputs round-trip an optional coverage report", () => {
    const coverage = { covered: ["packages/engine"], uncovered: ["apps/cloud/src"], coveragePct: 50 };
    expect(
      onboardStatusOutputSchema.safeParse({
        onboarded: false,
        conceptCount: 3,
        byType: { feature: 3 },
        coverage,
      }).success,
    ).toBe(true);
    expect(
      onboardCompleteOutputSchema.safeParse({
        ok: true,
        onboarded: true,
        summaryConceptId: "product-onboarding-summary",
        conceptCount: 3,
        conceptsLackingCodeAreas: 0,
        hasDomainConcepts: true,
        byType: { domain: 1, feature: 2 },
        coverage,
      }).success,
    ).toBe(true);
    // coverageNote (the no-areaList warning path) also validates.
    expect(
      onboardCompleteOutputSchema.safeParse({
        ok: true,
        onboarded: true,
        summaryConceptId: "product-onboarding-summary",
        conceptCount: 3,
        conceptsLackingCodeAreas: 0,
        hasDomainConcepts: true,
        byType: { domain: 1, feature: 2 },
        coverageNote: "no areaList supplied",
      }).success,
    ).toBe(true);
    // coverage is strict: unknown keys rejected.
    expect(
      onboardStatusOutputSchema.safeParse({
        onboarded: false,
        conceptCount: 0,
        byType: {},
        coverage: { covered: [], uncovered: [], coveragePct: 0, extra: true },
      }).success,
    ).toBe(false);
  });

  it("status/complete outputs are strict", () => {
    expect(
      onboardStatusOutputSchema.safeParse({
        onboarded: false,
        conceptCount: 3,
        byType: { domain: 1, feature: 2 },
      }).success,
    ).toBe(true);
    expect(
      onboardCompleteOutputSchema.safeParse({
        ok: true,
        onboarded: true,
        summaryConceptId: "product-onboarding-summary",
        conceptCount: 3,
        conceptsLackingCodeAreas: 1,
        hasDomainConcepts: true,
        byType: { domain: 1, feature: 2 },
      }).success,
    ).toBe(true);
    // Quality signals are required; the pre-signals shape no longer validates.
    expect(
      onboardCompleteOutputSchema.safeParse({
        ok: true,
        onboarded: true,
        summaryConceptId: "product-onboarding-summary",
      }).success,
    ).toBe(false);
    expect(
      onboardCompleteOutputSchema.safeParse({ ok: true, onboarded: false }).success,
    ).toBe(false);
  });
});

describe("sync tool contract", () => {
  it("is registered with a drift-playbook description", () => {
    const sync = getMcpTool("sync");
    expect(sync.description).toMatch(/drift/i);
    expect(sync.description).toMatch(/last_synced_at/);
    expect(sync.description).toMatch(/product-onboarding-summary/);
  });

  it("input takes start/complete/status actions and rejects unknown", () => {
    expect(syncInputSchema.safeParse({ action: "start", productName: "Acme" }).success).toBe(true);
    expect(syncInputSchema.safeParse({ action: "complete", summary: "resynced" }).success).toBe(
      true,
    );
    expect(syncInputSchema.safeParse({ action: "status" }).success).toBe(true);
    expect(syncInputSchema.safeParse({ action: "restart" }).success).toBe(false);
  });

  it("input accepts optional areaList + changedPaths (drift focus)", () => {
    expect(
      syncInputSchema.safeParse({
        action: "start",
        areaList: ["packages/engine", "apps/cloud/src"],
        changedPaths: ["apps/cloud/src/lib/server/mcp.ts"],
      }).success,
    ).toBe(true);
    // both must be string arrays.
    expect(syncInputSchema.safeParse({ action: "start", changedPaths: [1] }).success).toBe(false);
    expect(syncInputSchema.safeParse({ action: "status", areaList: [2] }).success).toBe(false);
  });

  it("status output round-trips lastSyncedAt + stale + optional coverage", () => {
    const coverage = {
      covered: ["packages/engine"],
      uncovered: ["apps/cloud/src"],
      coveragePct: 50,
    };
    expect(
      syncStatusOutputSchema.safeParse({
        onboarded: true,
        lastSyncedAt: "2026-07-01T00:00:00.000Z",
        stale: false,
        conceptCount: 3,
        byType: { feature: 3 },
        coverage,
      }).success,
    ).toBe(true);
    // lastSyncedAt is nullable (never synced).
    expect(
      syncStatusOutputSchema.safeParse({
        onboarded: false,
        lastSyncedAt: null,
        stale: false,
        conceptCount: 0,
        byType: {},
      }).success,
    ).toBe(true);
    // strict: unknown coverage keys rejected.
    expect(
      syncStatusOutputSchema.safeParse({
        onboarded: true,
        lastSyncedAt: null,
        stale: true,
        conceptCount: 0,
        byType: {},
        coverage: { covered: [], uncovered: [], coveragePct: 0, extra: true },
      }).success,
    ).toBe(false);
  });

  it("complete output round-trips lastSyncedAt + quality signals", () => {
    expect(
      syncCompleteOutputSchema.safeParse({
        ok: true,
        lastSyncedAt: "2026-07-12T00:00:00.000Z",
        summaryConceptId: "product-onboarding-summary",
        conceptCount: 5,
        conceptsLackingCodeAreas: 0,
        byType: { domain: 1, feature: 4 },
        coverage: { covered: ["packages/engine"], uncovered: [], coveragePct: 100 },
      }).success,
    ).toBe(true);
    // coverageNote (no-areaList path) validates too.
    expect(
      syncCompleteOutputSchema.safeParse({
        ok: true,
        lastSyncedAt: "2026-07-12T00:00:00.000Z",
        summaryConceptId: "product-onboarding-summary",
        conceptCount: 5,
        conceptsLackingCodeAreas: 1,
        byType: { feature: 5 },
        coverageNote: "no areaList supplied",
      }).success,
    ).toBe(true);
    // lastSyncedAt is required on complete.
    expect(
      syncCompleteOutputSchema.safeParse({
        ok: true,
        summaryConceptId: "product-onboarding-summary",
        conceptCount: 5,
        conceptsLackingCodeAreas: 0,
        byType: {},
      }).success,
    ).toBe(false);
  });
});

describe("graph payload matches packages/web's /api/graph shape", () => {
  it("accepts concept and pending nodes", () => {
    const parsed = graphResponseSchema.safeParse({
      nodes: [
        { id: "auth-system", title: "Auth System", type: "concept", product: "acme-crm", tags: ["auth"], degree: 3 },
        { id: "csv-parser", title: "csv-parser", type: "pending", tags: [], degree: 1, pending: true },
      ],
      edges: [{ from: "auth-system", to: "csv-parser", relation: "related_to" }],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects pending: false (shipped shape omits the key instead)", () => {
    const parsed = graphResponseSchema.safeParse({
      nodes: [{ id: "x", title: "x", type: "pending", tags: [], degree: 0, pending: false }],
      edges: [],
    });
    expect(parsed.success).toBe(false);
  });
});

describe("cli --json schemas", () => {
  it("validate report round-trips", () => {
    const parsed = cliValidateJsonSchema.safeParse({
      ok: true,
      errors: [],
      warnings: [{ message: "broken link: a —related_to→ b (no such concept; treated as pending)" }],
      concepts: 13,
      edges: 54,
      orphans: 0,
      orphanIds: [],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("concept-type registry (Wave TR)", () => {
  it("seeds exactly the 14 built-ins in canonical order with today's colors", () => {
    expect(BUILTIN_CONCEPT_TYPES.map((t) => t.key)).toEqual([...CONCEPT_TYPES]);
    const byKey = Object.fromEntries(BUILTIN_CONCEPT_TYPES.map((t) => [t.key, t]));
    // Colors mirror graph-data TYPE_COLORS / app.css --node-* tokens.
    expect(byKey.domain.color).toBe("#60a5fa");
    expect(byKey.concept.color).toBe("#a78bfa");
    expect(byKey.glossary.color).toBe("#f472b6");
    expect(byKey.epic.color).toBe("#fb7185");
  });

  it("epic shares the feature tier (no new LOD tier: the seed still reproduces the ranks)", () => {
    const w = Object.fromEntries(BUILTIN_CONCEPT_TYPES.map((t) => [t.key, t.weight]));
    expect(w.epic).toBe(w.feature);
    expect(new Set(BUILTIN_CONCEPT_TYPES.map((t) => t.weight))).toEqual(new Set([100, 80, 60, 40]));
  });

  it("weights mirror the signal ranking: domain highest, glossary/concept/task lowest", () => {
    const w = Object.fromEntries(BUILTIN_CONCEPT_TYPES.map((t) => [t.key, t.weight]));
    expect(w.domain).toBe(100);
    expect(w.feature).toBe(80);
    expect(w.spec).toBe(80);
    expect(w.constraint).toBe(80);
    expect(w.story).toBe(60);
    expect(w.glossary).toBe(40);
    expect(w.concept).toBe(40);
    expect(w.task).toBe(40);
    // Strict tiering: domain > feature-tier > story-tier > leaf-tier.
    expect(w.domain).toBeGreaterThan(w.feature);
    expect(w.feature).toBeGreaterThan(w.story);
    expect(w.story).toBeGreaterThan(w.glossary);
  });

  it("slugifyTypeKey lowercases + dashes non-alnum + trims edges", () => {
    expect(slugifyTypeKey("Risk Item!")).toBe("risk-item");
    expect(slugifyTypeKey("  Spike/POC  ")).toBe("spike-poc");
    expect(slugifyTypeKey("feature")).toBe("feature");
  });

  it("typed schemas: entry schema, update/clear, refusal and violations shapes", () => {
    const schema = {
      version: 2,
      fields: { type: "object", properties: { s: { type: "string" } } },
      body: { policy: "capped", maxLength: 10 },
    };
    const entry = { key: "risk", label: "Risk", color: "#f00", weight: 40, order: 1, hidden: false, builtin: false };
    expect(conceptTypeEntrySchema.safeParse({ ...entry, schema }).success).toBe(true);
    expect(
      conceptTypeEntrySchema.safeParse({ ...entry, schema: { ...schema, body: { policy: "capped" } } }).success,
    ).toBe(false);
    expect(conceptTypeUpdateRequestSchema.safeParse({ schema: null }).success).toBe(true);
    expect(conceptTypeUpdateRequestSchema.safeParse({ schema: { fields: {}, version: 3 } }).success).toBe(false);
    const violations = { type: "risk", schemaVersion: 2, count: 1, violations: [{ id: "a", title: "A", errors: [] }] };
    expect(conceptTypeWriteResponseSchema.safeParse({ ...entry, schema, violations }).success).toBe(true);
    expect(
      fieldsRefusalSchema.safeParse({
        error: "e",
        fieldErrors: [{ path: "fields.s", keyword: "type", message: "expected string" }],
        type: "risk",
        schemaVersion: 2,
        schema,
      }).success,
    ).toBe(true);
    expect(fieldsRefusalSchema.safeParse({ error: "e", fieldErrors: [] }).success).toBe(false);
    expect(upsertConceptInputSchema.safeParse({ title: "t", body: "", fields: { a: 1 } }).success).toBe(true);
    expect(upsertConceptInputSchema.safeParse({ title: "t", body: "", fields: null }).success).toBe(true);
    expect(apiConceptSchema.safeParse({ id: "a", title: "A", type: "risk", status: "active", tags: [], body: "", fields: { a: 1 } }).success).toBe(true);
  });

  it("entry + create schemas are strict and shaped as documented", () => {
    const entry = {
      key: "risk",
      label: "Risk",
      color: "#ff0000",
      weight: 90,
      order: 11,
      hidden: false,
      builtin: false,
    };
    expect(conceptTypeEntrySchema.safeParse(entry).success).toBe(true);
    expect(conceptTypeEntrySchema.safeParse({ ...entry, extra: 1 }).success).toBe(false);
    expect(
      conceptTypeCreateRequestSchema.safeParse({ key: "risk", label: "Risk", color: "#f00" }).success,
    ).toBe(true);
    expect(conceptTypeCreateRequestSchema.safeParse({ label: "Risk", color: "#f00" }).success).toBe(
      false,
    );
  });

  it("graph payload accepts an optional types registry", () => {
    const ok = graphResponseSchema.safeParse({
      nodes: [{ id: "a", title: "A", type: "risk", tags: [], degree: 0 }],
      edges: [],
      types: [
        { key: "risk", label: "Risk", color: "#f00", weight: 90, order: 0, hidden: false, builtin: false },
      ],
    });
    expect(ok.success).toBe(true);
    // A custom `type` string on a node is allowed (no longer a strict enum).
    expect(
      graphResponseSchema.safeParse({
        nodes: [{ id: "a", title: "A", type: "totally-custom", tags: [], degree: 0 }],
        edges: [],
      }).success,
    ).toBe(true);
  });
});

describe("dreaming spend controls", () => {
  it("dream status accepts the cloud spend fields and stays strict", async () => {
    const { dreamStatusOutputSchema } = await import("../src/index.js");
    const { DREAM_SETTINGS_DEFAULTS } = await import("@brainz/engine");
    const base = {
      enabled: true,
      cadenceHours: 24,
      settings: DREAM_SETTINGS_DEFAULTS,
      lastDreamAt: null,
      nextDreamAt: null,
      inFlight: null,
      llm: null,
    };
    expect(dreamStatusOutputSchema.safeParse(base).success).toBe(true);
    expect(
      dreamStatusOutputSchema.safeParse({
        ...base,
        provider: "workers-ai",
        killSwitch: "off",
        spend: { day: "2026-10-28", usd: 0.12, capUsd: 1, remainingUsd: 0.88 },
      }).success,
    ).toBe(true);
    expect(dreamStatusOutputSchema.safeParse({ ...base, killSwitch: "maybe" }).success).toBe(false);
  });

  it("llm-key PUT requires baseUrl + model for OpenAI-compatible keys, https only", async () => {
    const { llmKeyPutRequestSchema } = await import("../src/index.js");
    expect(llmKeyPutRequestSchema.safeParse({ provider: "anthropic", apiKey: "sk-ant-abcdefgh" }).success).toBe(true);
    expect(llmKeyPutRequestSchema.safeParse({ provider: "openai", apiKey: "sk-abcdefghij" }).success).toBe(false);
    expect(
      llmKeyPutRequestSchema.safeParse({
        provider: "openai",
        apiKey: "sk-abcdefghij",
        baseUrl: "http://example.com/v1",
        model: "gpt",
      }).success,
    ).toBe(false);
    expect(
      llmKeyPutRequestSchema.safeParse({
        provider: "openai",
        apiKey: "sk-abcdefghij",
        baseUrl: "https://api.example.com/v1",
        model: "gpt",
      }).success,
    ).toBe(true);
  });
});

describe("per-vault dreaming settings", () => {
  it("engine defaults are a valid settings object", async () => {
    const { dreamSettingsSchema } = await import("../src/index.js");
    const { DREAM_SETTINGS_DEFAULTS } = await import("@brainz/engine");
    expect(dreamSettingsSchema.safeParse(DREAM_SETTINGS_DEFAULTS).success).toBe(true);
  });

  it("wire bounds match the engine's DREAM_SETTINGS_BOUNDS", async () => {
    const { dreamSettingsPatchSchema } = await import("../src/index.js");
    const { DREAM_SETTINGS_BOUNDS: B } = await import("@brainz/engine");
    const ok = (patch: unknown) => dreamSettingsPatchSchema.safeParse(patch).success;
    const edges: [string, (v: number) => unknown, readonly [number, number], number][] = [
      ["cadenceHours", (v) => ({ cadenceHours: v }), B.cadenceHours, 1],
      ["runHourUtc", (v) => ({ runHourUtc: v }), B.runHourUtc, 1],
      ["merge", (v) => ({ thresholds: { merge: v } }), B.threshold, 0.01],
      ["contradiction", (v) => ({ thresholds: { contradiction: v } }), B.threshold, 0.01],
      ["maxMerges", (v) => ({ caps: { maxMerges: v } }), B.maxMerges, 1],
      ["maxPromotions", (v) => ({ caps: { maxPromotions: v } }), B.maxPromotions, 1],
      ["maxLinks", (v) => ({ caps: { maxLinks: v } }), B.maxLinks, 1],
      ["maxContradictions", (v) => ({ caps: { maxContradictions: v } }), B.maxContradictions, 1],
      ["maxTouchFraction", (v) => ({ lossRail: { maxTouchFraction: v } }), B.maxTouchFraction, 0.001],
      ["minTouchAllowance", (v) => ({ lossRail: { minTouchAllowance: v } }), B.minTouchAllowance, 1],
    ];
    for (const [name, make, [lo, hi], step] of edges) {
      expect(ok(make(lo)), `${name} min`).toBe(true);
      expect(ok(make(hi)), `${name} max`).toBe(true);
      expect(ok(make(lo - step)), `${name} below`).toBe(false);
      expect(ok(make(hi + step)), `${name} above`).toBe(false);
    }
  });

  it("rejects unknown fields, bad modes and model ids; accepts null clears", async () => {
    const { dreamSettingsPatchSchema, dreamInputSchema } = await import("../src/index.js");
    const ok = (patch: unknown) => dreamSettingsPatchSchema.safeParse(patch).success;
    expect(ok({ mode: "propose", runHourUtc: null, llm: { provider: "byok", model: null } })).toBe(true);
    expect(ok({ mode: "dream-harder" })).toBe(false);
    expect(ok({ phases: { naps: true } })).toBe(false);
    expect(ok({ llm: { model: "has spaces" } })).toBe(false);
    expect(ok({ llm: { provider: "gemini" } })).toBe(false);
    expect(ok({ surprise: 1 })).toBe(false);
    expect(
      dreamInputSchema.safeParse({ action: "configure", mode: "light-only", caps: { maxLinks: 3 } }).success,
    ).toBe(true);
    expect(dreamInputSchema.safeParse({ action: "apply", id: "dream-1", proposals: [0, 2] }).success).toBe(true);
    expect(dreamInputSchema.safeParse({ action: "apply", id: "dream-1", proposals: [-1] }).success).toBe(false);
  });

  it("dream apply output and proposed diary entries validate", async () => {
    const { dreamApplyOutputSchema, dreamOutputSchema } = await import("../src/index.js");
    const entry = {
      id: "dream-1",
      trigger: "manual",
      startedAt: "2026-10-30T03:00:00.000Z",
      finishedAt: "2026-10-30T03:00:01.000Z",
      status: "applied",
      mode: "propose",
      light: { changed: 2, duplicates: 1, outcomes: 0, orphans: 0, pendingLinks: 0, missingCodeAreas: 0 },
      rem: { status: "ok", calls: 1, proposals: 1, themes: [] },
      deep: { status: "applied", touched: 2, allowance: 3, merged: 1, promoted: 0, linked: 0, contradictions: 0 },
      applied: [{ kind: "merge", id: "a", summary: "merged b into a" }],
      rejected: {},
      proposals: [{ n: 0, kind: "merge", id: "a", summary: "merged b into a", decision: "approved" }],
      decidedAt: "2026-10-30T04:00:00.000Z",
      markdown: "## Dream dream-1 — applied\n",
    };
    const out = { id: "dream-1", status: "applied", applied: 1, rejected: 0, entry };
    expect(dreamApplyOutputSchema.safeParse(out).success).toBe(true);
    expect(dreamOutputSchema.safeParse(out).success).toBe(true);
    expect(
      dreamApplyOutputSchema.safeParse({ ...out, entry: { ...entry, proposals: [{ n: 0, decision: "maybe" }] } })
        .success,
    ).toBe(false);
  });
});

describe("directory surfaces", () => {
  it("hide exactly session_hook from the directory tool list", () => {
    expect([...DIRECTORY_HIDDEN_TOOL_NAMES]).toEqual(["session_hook"]);
    expect(DIRECTORY_MCP_TOOL_NAMES).toEqual(MCP_TOOL_NAMES.filter((n) => n !== "session_hook"));
    expect(AGENT_MCP_PATH).toBe("/mcp/agent");
  });

  // Anthropic rejects descriptions that "tell Claude how to behave"; OpenAI
  // rejects "overly broad triggering beyond the explicit user intent". These
  // phrasings are the ones the directory policy review removed.
  it("tool descriptions describe the tool instead of steering the model", () => {
    const steering = [
      /\bTHE tool\b/,
      /\bevery (future )?session\b/i,
      /don't wait to be asked/i,
      /\bdo NOT\b/,
      /\bStep 1\b/,
      /before moving on/i,
      /don't just read/i,
      /THE CONTRACT/,
      /\bUse this first\b/i,
      /\bCall (this )?once\b/i,
    ];
    for (const tool of [
      ...MCP_TOOLS,
      ...CLOUD_MCP_TOOLS,
      ...MULTI_VAULT_MCP_TOOLS,
      ...OAUTH_MCP_TOOLS,
      ...AGENT_KEY_MCP_TOOLS,
    ]) {
      for (const re of steering) {
        expect(`${tool.name}: ${tool.description}`).not.toMatch(re);
      }
    }
  });

  // Anthropic rejects results that "instruct Claude to call external software
  // or tools the user didn't request". Cloud OAuth and public-vault connections
  // send the neutral notices; the directive nudges stay on bz_ keys and stdio.
  // complete_task's `reminder` follows the same split.
  it("directory notices state the fact without telling the model to call a tool", () => {
    const callsATool = [
      /\bcall\b/i,
      /\brun\b/i,
      /\{"action"/,
      /\bthe (onboard|sync) tool\b/i,
      /\bnow (index|do|call|run|use)\b/i,
      // Naming any tool reads as "go call it".
      ...[...MCP_TOOL_NAMES, ...CLOUD_MCP_TOOL_NAMES].map(
        (name) => new RegExp(`\\b${name}\\b`),
      ),
    ];
    for (const notice of [ONBOARDING_NOTICE, SYNC_STALENESS_NOTICE, TASK_COMPLETE_NOTICE]) {
      expect(notice).not.toContain("\n");
      for (const re of callsATool) expect(notice).not.toMatch(re);
    }
    // The lint bites: each directive nudge trips it.
    for (const nudge of [ONBOARDING_NUDGE, SYNC_STALENESS_NUDGE, TASK_COMPLETE_REMINDER]) {
      expect(callsATool.some((re) => re.test(nudge))).toBe(true);
    }
  });
});

describe("service provisioning shapes (contracts 42, 46)", () => {
  it("normalizes a vault prefix and refuses bad ones", () => {
    expect(serviceKeyVaultPrefixSchema.parse("nf-store-*")).toBe("nf-store-");
    expect(serviceKeyVaultPrefixSchema.parse(" nf-store- ")).toBe("nf-store-");
    expect(serviceKeyVaultPrefixSchema.safeParse("*").success).toBe(false);
    expect(serviceKeyVaultPrefixSchema.safeParse("NF_store").success).toBe(false);
    expect(serviceKeyVaultPrefixSchema.safeParse("-x").success).toBe(false);
  });

  it("a service key needs at least one known scope", () => {
    expect(serviceKeyCreateRequestSchema.safeParse({ name: "nf", scopes: [] }).success).toBe(false);
    expect(serviceKeyCreateRequestSchema.safeParse({ name: "nf", scopes: ["vaults:delete"] }).success).toBe(false);
    expect(
      serviceKeyCreateRequestSchema.parse({ name: "nf", scopes: ["vaults:create", "keys:mint"], vaultPrefix: "nf-*" }),
    ).toEqual({ name: "nf", scopes: ["vaults:create", "keys:mint"], vaultPrefix: "nf-" });
  });

  it("a revoke keeps the minted vault keys unless asked", () => {
    expect(serviceKeyRevokeQuerySchema.parse({})).toEqual({ mintedKeys: "keep" });
    expect(serviceKeyRevokeQuerySchema.parse({ mintedKeys: "revoke" })).toEqual({ mintedKeys: "revoke" });
    expect(serviceKeyRevokeQuerySchema.safeParse({ mintedKeys: "all" }).success).toBe(false);
  });

  it("a service key needs a vault prefix (contracts 46)", () => {
    expect(serviceKeyCreateRequestSchema.safeParse({ name: "nf", scopes: ["vaults:create"] }).success).toBe(false);
    expect(serviceKeyCreateRequestSchema.safeParse({ name: "nf", scopes: ["vaults:create"], vaultPrefix: null }).success).toBe(false);
    expect(serviceKeyCreateRequestSchema.safeParse({ name: "nf", scopes: ["vaults:create"], vaultPrefix: "" }).success).toBe(false);
  });

  it("a vault-scoped key is viewer or editor, never owner", () => {
    expect(serviceVaultKeyCreateRequestSchema.safeParse({ role: "viewer", label: "store 1" }).success).toBe(true);
    expect(serviceVaultKeyCreateRequestSchema.safeParse({ role: "owner", label: "store 1" }).success).toBe(false);
    expect(serviceVaultKeyCreateRequestSchema.safeParse({ role: "editor", label: "" }).success).toBe(false);
  });

  it("caps vault metadata at 32 string keys", () => {
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"]));
    expect(serviceVaultCreateRequestSchema.safeParse({ name: "x", metadata: many }).success).toBe(false);
    expect(serviceVaultCreateRequestSchema.safeParse({ name: "x", metadata: { store: 42 } }).success).toBe(false);
    expect(serviceVaultCreateRequestSchema.parse({ name: "x", metadata: { store: "42" } })).toMatchObject({
      metadata: { store: "42" },
    });
  });
});
