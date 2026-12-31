/**
 * MCP tool registry — THE source of truth for the Brainz tools.
 *
 * Names, titles, descriptions (the orchestrator-facing UX text), input schemas,
 * and defaults live here, NOT in the servers. `@brainz/mcp-server` (stdio) and
 * the apps/cloud remote MCP build their registrations by iterating `MCP_TOOLS`;
 * handlers stay server-side, keyed by tool name.
 *
 * `outputSchema` encodes the JSON payload each tool actually returns today.
 * It is NOT passed to the MCP SDK (tools respond with plain text blocks, no
 * structuredContent) — it exists so server tests can parse response text with
 * the contract schema, which is the anti-drift guarantee.
 */
import { z } from "zod";
import { burndownInputSchema, burndownResultSchema } from "./burndown.js";
import {
  clearLaneInputSchema,
  setLaneInputSchema,
  taskEventsInputSchema,
  taskFeedResultSchema,
} from "./task-feed.js";
import {
  ackDecisionsInputSchema,
  ackDecisionsOutputSchema,
  decisionFlowFields,
  decisionNudgeFields,
  suggestedLinkSchema,
} from "./decisions.js";
import {
  answerDecisionInputSchema,
  answerDecisionOutputSchema,
  askDecisionInputSchema,
  askDecisionOutputSchema,
  getDecisionInputSchema,
  getDecisionOutputSchema,
  listDecisionsInputSchema,
  listDecisionsOutputSchema,
} from "./decision-requests.js";
import {
  CONCEPT_STATUSES,
  CONCEPT_TYPES,
  TASK_STATUSES,
  conceptFieldsSchema,
  conceptStatusSchema,
  edgeSchema,
  embeddingStatusSchema,
  taskLaneSchema,
  taskRefInputSchema,
  taskRefSchema,
  taskStatusSchema,
  vaultStatsSchema,
} from "./domain.js";
import { taskWorkflowSchema, transitionTaskInputSchema } from "./workflow.js";

/** Compact concept metadata as MCP tools emit it: no absolute filePath noise.
 * `type` is a registry-resolved string (a key in the vault's concept-type
 * registry), not the strict enum — a concept may carry a custom type. */
export const toolConceptMetaSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.string(),
    status: conceptStatusSchema,
    product: z.string().optional(),
    tags: z.array(z.string()),
    codeAreas: z.array(z.string()).optional(),
    taskStatus: taskStatusSchema.optional(),
    takenBy: z.string().optional(),
    takenAt: z.string().optional(),
    doneAt: z.string().optional(),
    /** Start day `YYYY-MM-DD` (iterations/milestones). */
    startDate: z.string().optional(),
    /** End / target day `YYYY-MM-DD` (iterations/milestones). */
    endDate: z.string().optional(),
    /** Story points (tasks). */
    estimate: z.number().optional(),
    /** Orchestration lane state (tasks; set_lane / clear_lane). */
    lane: taskLaneSchema.optional(),
    /** Workflow state (tasks; SPEC.md "Task workflows"): one of the vault's states, in bucket `taskStatus`. */
    state: z.string().optional(),
    /** Typed external refs (tasks): work items, PRs, previews, URLs. */
    refs: z.array(taskRefSchema).optional(),
    /**
     * Last access (SPEC.md "Last accessed"): ISO time and accessor label.
     * Side metadata, never part of the note. Absent = never accessed. A read
     * that counts as an access returns the values from BEFORE it.
     */
    lastAccessedAt: z.string().optional(),
    lastAccessedBy: z.string().optional(),
    /**
     * Typed values (SPEC.md "Typed concept schemas"), separate from the body.
     * Reads of one concept (get_concept, upsert_concept, create_task, the REST
     * concept routes) carry them; listings and search leave them out.
     */
    fields: conceptFieldsSchema.optional(),
  })
  .strict();

export type ToolConceptMeta = z.infer<typeof toolConceptMetaSchema>;

// ------------------------------------------------------------- input schemas

export const searchConceptsInputSchema = z.object({
  query: z.string().describe("Free-text search query, e.g. \"lead scoring\" or \"session auth\"."),
  mode: z
    .enum(["hybrid", "keyword", "semantic"])
    .default("hybrid")
    .describe("Search mode. \"hybrid\" (default) fuses keyword and semantic ranking; semantic silently falls back to keyword if embeddings are unavailable."),
  product: z.string().optional().describe("Only return concepts belonging to this product."),
  tags: z.array(z.string()).optional().describe("Only return concepts carrying ALL of these tags."),
  type: z.enum(CONCEPT_TYPES).optional().describe("Only return concepts of this type."),
  limit: z.number().int().min(1).max(50).default(10).describe("Max hits to return (default 10)."),
  notAccessedSince: z
    .string()
    .optional()
    .describe(
      "Only concepts not accessed since this point (never-accessed ones included): an ISO date " +
        "(\"2026-11-01\"), an ISO date-time, or a day count like \"30d\". Finds stale knowledge.",
    ),
  includeDone: z
    .boolean()
    .optional()
    .describe("Include tasks that are done (hidden by default)."),
});

export const getConceptInputSchema = z.object({
  id: z.string().describe("Exact concept id (slug), e.g. \"lead-scoring\"."),
  accessedBy: z
    .string()
    .optional()
    .describe(
      "Label recorded as this read's accessor (lastAccessedBy), e.g. your agent name. Defaults to the connection's identity.",
    ),
});

export const getRelatedInputSchema = z.object({
  id: z.string().describe("Concept id to start from."),
  depth: z.number().int().min(1).max(3).default(1).describe("How many hops to traverse (1-3, default 1)."),
  limit: z.number().int().min(1).optional().describe("Max related nodes to return."),
  relations: z
    .array(z.string())
    .optional()
    .describe("Only follow edges with these relation names, e.g. [\"depends_on\", \"part_of\"]."),
});

export const getContextInputSchema = z.object({
  query: z.string().optional().describe("Search query used to pick seed concepts."),
  ids: z.array(z.string()).optional().describe("Explicit seed concept ids (kept first, in order)."),
  product: z.string().optional().describe("Restrict expansion to concepts of this product."),
  depth: z.number().int().min(0).max(3).default(1).describe("Graph hops to expand from the seeds (default 1)."),
  tokenBudget: z
    .number()
    .int()
    .min(1)
    .default(4000)
    .describe("Approximate token cap for the bundle (chars/4, default 4000)."),
  accessedBy: z
    .string()
    .optional()
    .describe(
      "Label recorded as this read's accessor (lastAccessedBy), e.g. your agent name. Defaults to the connection's identity.",
    ),
  includeDone: z
    .boolean()
    .optional()
    .describe("Include tasks that are done (hidden by default; a done task named in `ids` is always included)."),
});

const FIELDS_INPUT_DESCRIPTION =
  "Typed values for the concept (stored as frontmatter `fields:` and returned as `fields` on reads, " +
  "separate from the body). An object replaces the stored map, null clears it, absent keeps it. When the " +
  "concept's type has a schema, the write is validated against it and refused with `fieldErrors` " +
  "[{path, keyword, message}] plus the `schema` to satisfy.";

export const upsertConceptInputSchema = z.object({
  id: z.string().optional().describe("Concept id (slug). Omit to derive from title; pass an existing id to update."),
  title: z.string().describe("Human-readable title (required, non-empty)."),
  body: z.string().describe("Markdown body. [[other-id]] wiki-links become graph edges."),
  type: z
    .string()
    .optional()
    .describe(
      "Concept type (default \"concept\"). The 14 built-in types are concept, domain, feature, story, spec, workflow, task, decision, constraint, pattern, glossary, iteration (a time-box such as a sprint) and milestone (a scoped deliverable with a target date) and epic (an overarching body of work that tasks and features are part_of); a vault may also define custom types. An unknown type falls back to \"concept\".",
    ),
  status: z.enum(CONCEPT_STATUSES).optional().describe("Lifecycle status (default \"active\")."),
  product: z.string().optional().describe("Product grouping key."),
  tags: z.array(z.string()).optional().describe("Tags for filtering."),
  codeAreas: z
    .array(z.string())
    .optional()
    .describe(
      "Rough codebase paths/globs where this knowledge lives, e.g. [\"packages/core/src/vault.ts\", \"apps/web/src/routes/**\"] — lets agents briefed by get_context know where to apply it.",
    ),
  taskStatus: taskStatusSchema
    .optional()
    .describe(
      "For type=\"task\" concepts: lifecycle \"open\" | \"taken\" | \"done\" (default \"open\"). Prefer the task tools (create_task / take_task / complete_task) over setting this directly. Moving a task back to open clears takenBy, takenAt and doneAt; moving it to taken clears doneAt.",
    ),
  takenBy: z.string().optional().describe("For tasks: label of the agent/orchestrator that claimed it."),
  takenAt: z.string().optional().describe("For tasks: ISO timestamp when claimed."),
  doneAt: z.string().optional().describe("For tasks: ISO timestamp when completed."),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional()
    .describe("For iterations/milestones: start day YYYY-MM-DD (null clears it)."),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional()
    .describe("For iterations/milestones: end or target day YYYY-MM-DD (null clears it)."),
  estimate: z
    .number()
    .min(0)
    .nullable()
    .optional()
    .describe("For tasks: story points (null clears it)."),
  state: z
    .string()
    .nullable()
    .optional()
    .describe(
      "For tasks: workflow state, one of the vault's states (list_tasks returns the workflow). Sets taskStatus to the state's bucket. To move a task with its history recorded, prefer transition_task.",
    ),
  refs: z
    .array(taskRefInputSchema)
    .nullable()
    .optional()
    .describe(
      "For tasks: typed external refs [{kind: workitem|pr|preview|url, id?, url}], at most 20 (null clears them). A bad ref is refused with fieldErrors.",
    ),
  relations: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe(
      "Typed edges, e.g. {\"depends_on\": [\"auth-system\"]}. Conventions: part_of (feature/story/task → domain), realized_by (story → features), realizes (task → stories/features), governs (spec → what it constrains), governed_by (task → specs), depends_on, constrains, supersedes, related_to. For domain concepts, prefer linking to OTHER domains (related_to / depends_on) wherever they share a boundary or hand off responsibility — connected domains reveal how the product's areas overlap instead of floating as isolated islands.",
    ),
  baseCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional()
    .describe(
      "Optimistic concurrency (git-backed local vaults): the `rev` you read the note at (get_concept / upsert_concept return it). If the note changed since, your edit is 3-way merged onto it instead of overwriting it; edits to the same lines of the body are refused with {conflict: \"merge\"} (re-read and retry). Not supported on cloud vaults yet.",
    ),
  fields: conceptFieldsSchema.nullable().optional().describe(FIELDS_INPUT_DESCRIPTION),
});

export const linkConceptsInputSchema = z.object({
  from: z.string().describe("Source concept id (its file gains the relation)."),
  to: z.string().describe("Target concept id."),
  relation: z
    .string()
    .default("related_to")
    .describe(
      "Edge type, e.g. part_of | realized_by | governs | depends_on | constrains | supersedes | related_to (default). Domain→domain links (related_to / depends_on) are encouraged where two domains share a boundary, so the graph shows how areas overlap.",
    ),
});

export const deleteConceptInputSchema = z.object({
  id: z.string().describe("Exact concept id (slug) to delete, e.g. \"lead-scoring\"."),
  reparentTo: z
    .string()
    .optional()
    .describe(
      "When the delete would leave neighbours linked to nothing: an existing concept to link them to (related_to) in the same write.",
    ),
});

export const listConceptsInputSchema = z.object({
  product: z.string().optional().describe("Only concepts of this product."),
  type: z.enum(CONCEPT_TYPES).optional().describe("Only concepts of this type."),
  tag: z.string().optional().describe("Only concepts carrying this tag."),
  notAccessedSince: z
    .string()
    .optional()
    .describe(
      "Only concepts not accessed since this point (never-accessed ones included): an ISO date " +
        "(\"2026-11-01\"), an ISO date-time, or a day count like \"30d\". Finds stale knowledge.",
    ),
  taskStatus: taskStatusSchema
    .optional()
    .describe("Only tasks in this lifecycle state (\"done\" lists the done tasks, which are hidden otherwise)."),
  includeDone: z
    .boolean()
    .optional()
    .describe("Include tasks that are done (hidden by default)."),
});

export const vaultStatsInputSchema = z.object({});

export const onboardInputSchema = z.object({
  action: z
    .enum(["start", "complete", "status"])
    .describe(
      '"start" returns the onboarding playbook, "complete" marks the vault onboarded (requires `summary`), "status" reports onboarded state and concept counts.',
    ),
  productName: z
    .string()
    .optional()
    .describe("With \"start\": the product's name, echoed into the playbook heading."),
  repoHint: z
    .string()
    .optional()
    .describe("With \"start\": where the codebase lives (path or URL), echoed into the playbook."),
  summary: z
    .string()
    .optional()
    .describe(
      'Required with "complete": 2–5 sentences on what was indexed and any notable gaps — stored as the product-onboarding-summary concept.',
    ),
  areaList: z
    .array(z.string())
    .optional()
    .describe(
      'With "status" or "complete": the repo\'s top-level source areas (packages/*, apps/*/src subtrees, major dirs) from your own repo walk — Brainz can\'t read the repo. "status" diffs concepts\' code_areas against this to report covered vs uncovered areas; "complete" is REJECTED if too many areas are still uncovered.',
    ),
});

export const syncInputSchema = z.object({
  action: z
    .enum(["start", "complete", "status"])
    .describe(
      '"start" returns the sync (re-onboard) playbook — a DRIFT playbook scoped to what changed since the last sync (NOT the full onboarding playbook). "complete" records last_synced_at and appends the summary to the running sync log (requires `summary`). "status" reports onboarded state, last sync time, concept counts, staleness, and (with areaList) coverage.',
    ),
  productName: z
    .string()
    .optional()
    .describe("With \"start\": the product's name, echoed into the playbook heading."),
  summary: z
    .string()
    .optional()
    .describe(
      'Required with "complete": 2–5 sentences on what changed, what you updated, and what you indexed — APPENDED to the product-onboarding-summary concept as a running sync log (never overwritten).',
    ),
  areaList: z
    .array(z.string())
    .optional()
    .describe(
      'With "start", "status", or "complete": the repo\'s top-level source areas from your own repo walk (Brainz can\'t read the repo). Used to compute the coverage map (covered vs uncovered areas) — "complete" is REJECTED if too many areas are still uncovered.',
    ),
  changedPaths: z
    .array(z.string())
    .optional()
    .describe(
      'With "start": paths you found CHANGED since last_synced_at (from your own git diff/log). The playbook focuses the fan-out on the areas these fall under.',
    ),
});

export const sessionHookInputSchema = z.object({
  client: z
    .enum(["claude-code", "other"])
    .optional()
    .describe(
      'Which agent harness you are: "claude-code" for the SessionStart hook steps, "other" for the rules-file (AGENTS.md) steps. Omit to get both.',
    ),
  serverName: z
    .string()
    .optional()
    .describe(
      'The name this MCP server is registered under in your client, echoed into the primer (default "brainz").',
    ),
});

// Per-vault dreaming settings (engine DreamSettings; bounds mirror engine
// DREAM_SETTINGS_BOUNDS — a contracts test keeps them in step).
const dreamThreshold = z.number().min(0.5).max(1);
const dreamModel = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:/@-]+$/, "a model id: letters, digits and . _ : / @ -");

export const dreamModeSchema = z.enum(["apply", "propose", "light-only"]);
export const dreamLlmProviderSchema = z.enum(["auto", "workers-ai", "byok"]);

const dreamPhasesShape = {
  merges: z.boolean(),
  promotions: z.boolean(),
  links: z.boolean(),
  contradictions: z.boolean(),
  /** Attach orphans: link concepts with no edges to their one clear match (no LLM). */
  attach: z.boolean(),
};
const dreamThresholdsShape = {
  merge: dreamThreshold,
  promote: dreamThreshold,
  link: dreamThreshold,
  contradiction: dreamThreshold,
  attach: dreamThreshold,
};
const dreamCapsShape = {
  maxMerges: z.number().int().min(1).max(20),
  maxPromotions: z.number().int().min(1).max(20),
  maxLinks: z.number().int().min(1).max(50),
  maxContradictions: z.number().int().min(1).max(10),
  maxAttach: z.number().int().min(1).max(50),
};
const dreamLossRailShape = {
  maxTouchFraction: z.number().min(0.01).max(0.2),
  minTouchAllowance: z.number().int().min(0).max(3),
};

/** A vault's full dreaming settings, as status reports them. */
export const dreamSettingsSchema = z
  .object({
    enabled: z.boolean(),
    cadenceHours: z.number().int().min(1).max(168),
    runHourUtc: z.number().int().min(0).max(23).nullable(),
    mode: dreamModeSchema,
    phases: z.object(dreamPhasesShape).strict(),
    thresholds: z.object(dreamThresholdsShape).strict(),
    caps: z.object(dreamCapsShape).strict(),
    lossRail: z.object(dreamLossRailShape).strict(),
    llm: z.object({ provider: dreamLlmProviderSchema, model: z.string().nullable() }).strict(),
  })
  .strict();
export type DreamSettingsWire = z.infer<typeof dreamSettingsSchema>;

/** Fields of a settings change (MCP `configure` takes them at top level; REST PATCH is exactly this). */
const dreamSettingsPatchShape = {
  enabled: z.boolean().optional().describe("Turn scheduled dreaming on or off."),
  cadenceHours: z.number().int().min(1).max(168).optional().describe("Hours between dreams (default 24)."),
  runHourUtc: z
    .number()
    .int()
    .min(0)
    .max(23)
    .nullable()
    .optional()
    .describe("Preferred UTC hour for a dream when the cadence is 24h or more; null clears it."),
  mode: dreamModeSchema
    .optional()
    .describe(
      '"apply" writes the changes that pass the gates (default); "propose" holds them in the Dream Diary until approved with {action: "apply"}; "light-only" never calls an LLM.',
    ),
  phases: z
    .object(dreamPhasesShape)
    .partial()
    .strict()
    .optional()
    .describe("Turn individual kinds of change on or off: merges, promotions, links, contradictions, attach (orphans)."),
  thresholds: z
    .object(dreamThresholdsShape)
    .partial()
    .strict()
    .optional()
    .describe(
      "Minimum confidence (0.5-1) per kind: merge 0.8, promote 0.7, link 0.7, contradiction 0.6, attach 0.75 by default.",
    ),
  caps: z
    .object(dreamCapsShape)
    .partial()
    .strict()
    .optional()
    .describe(
      "Most changes per dream: maxMerges 5 (1-20), maxPromotions 5 (1-20), maxLinks 10 (1-50), maxContradictions 3 (1-10), maxAttach 20 (1-50).",
    ),
  lossRail: z
    .object(dreamLossRailShape)
    .partial()
    .strict()
    .optional()
    .describe(
      "How much of the vault one dream may modify: maxTouchFraction (0.01-0.2) and minTouchAllowance (0-3). Can only be made stricter than the defaults.",
    ),
  llm: z
    .object({ provider: dreamLlmProviderSchema, model: dreamModel.nullable() })
    .partial()
    .strict()
    .optional()
    .describe(
      'Cloud: which LLM the REM step uses — "auto" (default), "workers-ai", or "byok" (only the account\'s own key) — and a model id for the account\'s own key; null clears it.',
    ),
};

function forConfigure<T extends z.ZodTypeAny>(t: T): T {
  return t.describe(`With "configure": ${t.description ?? ""}`) as T;
}

/** PATCH /api/vaults/:vaultId/dreaming — a partial settings change. */
export const dreamSettingsPatchSchema = z.object(dreamSettingsPatchShape).strict();
export type DreamSettingsPatchWire = z.infer<typeof dreamSettingsPatchSchema>;

export const dreamInputSchema = z.object({
  action: z
    .enum(["status", "run", "diary", "revert", "configure", "apply"])
    .describe(
      '"status" reports the settings, the last/next dream and any sweep in flight. "run" starts (or continues) a sweep NOW and advances it as far as one request allows. "diary" returns recent Dream Diary entries (newest first). "revert" undoes one dream via its preimages (requires `id`). "configure" changes this vault\'s dreaming settings. "apply" decides a proposed dream (propose mode): applies the listed `proposals` (all when omitted) and rejects the rest (requires `id`).',
    ),
  id: z
    .string()
    .optional()
    .describe('With "revert" or "apply": the dream id (from "diary" or "status").'),
  proposals: z
    .array(z.number().int().min(0))
    .max(200)
    .optional()
    .describe('With "apply": the proposal numbers (`n`) to approve; omit for all, [] to reject all.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('With "diary": how many entries to return (default 10).'),
  enabled: forConfigure(dreamSettingsPatchShape.enabled),
  cadenceHours: forConfigure(dreamSettingsPatchShape.cadenceHours),
  runHourUtc: forConfigure(dreamSettingsPatchShape.runHourUtc),
  mode: forConfigure(dreamSettingsPatchShape.mode),
  phases: forConfigure(dreamSettingsPatchShape.phases),
  thresholds: forConfigure(dreamSettingsPatchShape.thresholds),
  caps: forConfigure(dreamSettingsPatchShape.caps),
  lossRail: forConfigure(dreamSettingsPatchShape.lossRail),
  llm: forConfigure(dreamSettingsPatchShape.llm),
});

// ------------------------------------------------------------- task tool i/o

export const listTasksInputSchema = z.object({
  taskStatus: taskStatusSchema
    .optional()
    .describe(
      "Only tasks in this lifecycle state (\"open\" | \"taken\" | \"done\"). Omit for open and taken (done is hidden unless includeDone).",
    ),
  state: z
    .string()
    .optional()
    .describe("Only tasks in this workflow state (one of the vault's states; see `workflow` in the result)."),
  domain: z
    .string()
    .optional()
    .describe("Only tasks that are part_of this domain concept id."),
  includeDone: z
    .boolean()
    .optional()
    .describe("Include tasks that are done (hidden by default)."),
});

export const takeTaskInputSchema = z.object({
  id: z
    .string()
    .optional()
    .describe("Claim this specific task by id. Omit to claim THE next open task (oldest by createdAt then id)."),
  takenBy: z
    .string()
    .optional()
    .describe("Label for who's claiming it (agent/orchestrator name). Defaults to a generic label."),
  requestId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Makes the call safe to retry: a unique string for this claim (e.g. a UUID). Repeating the call with " +
        "the same requestId returns the task the first call claimed instead of claiming another. Remembered for a day.",
    ),
});

export const completeTaskInputSchema = z.object({
  id: z.string().describe("Id of the task to mark done."),
  outcome: z
    .string()
    .describe("A short account of what was done — appended to the task body as an Outcome section."),
});

export const createTaskInputSchema = z.object({
  title: z.string().describe("Human-readable task title (required, non-empty)."),
  body: z.string().describe("Markdown description of the work. [[wiki-links]] become edges."),
  domain: z.string().optional().describe("Domain concept id this task is part_of."),
  epic: z
    .string()
    .optional()
    .describe("Epic concept id this task is part_of (the overarching body of work it belongs to)."),
  realizes: z
    .array(z.string())
    .optional()
    .describe("Story/feature concept ids this task realizes (creates `realizes` edges)."),
  governedBy: z
    .array(z.string())
    .optional()
    .describe("Spec concept ids that govern this task (creates `governed_by` edges)."),
  codeAreas: z
    .array(z.string())
    .optional()
    .describe("Rough codebase paths/globs where the work lands."),
  tags: z.array(z.string()).optional().describe("Tags, e.g. a priority tag like \"high\" or an area tag."),
  state: z
    .string()
    .optional()
    .describe("Initial workflow state (default: the vault's first open state); its bucket must be open."),
  refs: z
    .array(taskRefInputSchema)
    .optional()
    .describe(
      "Typed external refs [{kind: workitem|pr|preview|url, id?, url}], at most 20, e.g. the ticket this task tracks. A bad ref is refused with fieldErrors.",
    ),
  fields: conceptFieldsSchema
    .optional()
    .describe(
      "Typed values for the task (frontmatter `fields:`), validated against the `task` type's schema when " +
        "the vault configures one; refused with `fieldErrors` otherwise.",
    ),
  duplicateOf: z
    .string()
    .optional()
    .describe(
      "Resolve a conflict by folding this report into an existing task: the body is appended as a dated " +
        "\"Also reported\" section, tags/codeAreas/relations are merged, and that task is returned.",
    ),
  reopen: z
    .boolean()
    .optional()
    .describe("With duplicateOf: reopen the existing task if it is done (otherwise its status is kept)."),
  force: z
    .boolean()
    .optional()
    .describe(
      "Create anyway despite a conflict: the task gets a unique id (dedupe suffix) and `related_to` edges " +
        "to the existing/similar tasks.",
    ),
});

// ------------------------------------------------------------ output schemas

export const searchConceptsOutputSchema = z
  .object({
    /** Present only while the vault is un-onboarded: the one-line onboarding nudge. */
    notice: z.string().optional(),
    hits: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          type: z.string(),
          score: z.number(),
          snippet: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export const getConceptOutputSchema = toolConceptMetaSchema.extend({
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  filePath: z.string(),
  body: z.string(),
  /** Git-backed vaults: the commit this read reflects (pass it back as upsert_concept `baseCommit`). */
  rev: z.string().optional(),
  /** Typed values (SPEC.md "Typed concept schemas"); absent when the concept has none. */
  fields: conceptFieldsSchema.optional(),
  /** Tasks only (SPEC.md "Decision flow"): the decisions the task inherits. */
  decisions: decisionFlowFields.decisions.optional(),
  decisionsTotal: decisionFlowFields.decisionsTotal.optional(),
  decisionsSince: decisionFlowFields.decisionsSince.optional(),
  decisionsAckedAt: decisionFlowFields.decisionsAckedAt,
  neighbors: z.array(
    toolConceptMetaSchema.extend({
      relation: z.string(),
      direction: z.enum(["out", "in"]),
    }),
  ),
});

export const getRelatedOutputSchema = z
  .object({
    id: z.string(),
    related: z.array(
      toolConceptMetaSchema.extend({
        distance: z.number().int(),
        via: z.array(edgeSchema),
      }),
    ),
  })
  .strict();

/**
 * TWO-BLOCK CONVENTION — get_context is the one tool that does not respond
 * with a single JSON text block. Its result has exactly two text content
 * blocks, in order:
 *   1. the assembled markdown briefing (paste straight into a subagent prompt)
 *   2. a single-line JSON footer that parses with get_context's outputSchema:
 *      { included, truncated, approxTokens }
 * Every other tool responds with ONE text block whose JSON parses with its
 * outputSchema — except onboard {action: "start"}, which responds with one
 * markdown text block (see ONBOARD_START_CONTENT).
 */
export const GET_CONTEXT_CONTENT_BLOCKS = ["markdown", "json-footer"] as const;

export const getContextOutputSchema = z
  .object({
    included: z.array(z.string()),
    truncated: z.boolean(),
    approxTokens: z.number(),
  })
  .strict();

export const upsertConceptOutputSchema = toolConceptMetaSchema.extend({
  filePath: z.string(),
  /** Git-backed vaults: the commit the write landed as. */
  rev: z.string().optional(),
  /** The stored typed values; absent when the concept has none. */
  fields: conceptFieldsSchema.optional(),
  ...decisionNudgeFields,
  /** A new concept with no link: its one clear link suggestion was added for it (SPEC.md "Orphan guard"). */
  autoLinked: z.object({ id: z.string(), relation: z.string() }).strict().optional(),
});

/**
 * A write refused by the orphan invariant (upsert_concept, delete_concept,
 * REST): the MCP `isError` text / 409 error is `<error>` then this as JSON.
 */
export const orphanConflictSchema = z.discriminatedUnion("conflict", [
  z.object({ conflict: z.literal("unlinked"), error: z.string(), suggestions: z.array(suggestedLinkSchema) }).strict(),
  z.object({ conflict: z.literal("orphans"), error: z.string(), orphaned: z.array(z.string()).min(1) }).strict(),
]);
export type OrphanConflictWire = z.infer<typeof orphanConflictSchema>;

export const deleteConceptOutputSchema = z
  .object({
    /** True if a concept was removed; false if the id didn't exist (idempotent no-op). */
    deleted: z.boolean(),
    id: z.string(),
    /** With reparentTo: the neighbours linked to it so they don't become orphans. */
    reparented: z.array(z.string()).optional(),
  })
  .strict();

export const linkConceptsOutputSchema = z
  .object({
    ok: z.literal(true),
    from: z.string(),
    to: z.string(),
    relation: z.string(),
  })
  .strict();

export const listConceptsOutputSchema = z
  .object({
    count: z.number().int(),
    concepts: z.array(toolConceptMetaSchema),
  })
  .strict();

export const vaultStatsOutputSchema = vaultStatsSchema.extend({
  embeddings: embeddingStatusSchema,
  /** Start of the last completed dream sweep (null if never); absent on hosts without dreaming. */
  lastDreamAt: z.string().nullable().optional(),
});

/**
 * ONBOARD OUTPUT CONVENTION — `onboard {action: "start"}` responds with ONE
 * markdown text block: the playbook itself (the point is to read it, not
 * parse it). "status" and "complete" respond with one JSON text block that
 * parses with the schemas below (encoded together in onboardOutputSchema).
 */
export const ONBOARD_START_CONTENT = "markdown-playbook" as const;

/**
 * Coverage report shape — which reported source areas the vault's concepts
 * cover. Present on `status`/`complete` output only when the caller supplied
 * an `areaList`. The `sync` epic reuses this to report drift.
 */
export const coverageSchema = z
  .object({
    covered: z.array(z.string()),
    uncovered: z.array(z.string()),
    coveragePct: z.number(),
  })
  .strict();

export const onboardStatusOutputSchema = z
  .object({
    onboarded: z.boolean(),
    conceptCount: z.number().int(),
    byType: z.record(z.string(), z.number()),
    // Present only when the caller supplied `areaList`. Covered vs uncovered
    // top-level source areas + coveragePct — the loop's per-iteration signal.
    coverage: coverageSchema.optional(),
  })
  .strict();

export const onboardCompleteOutputSchema = z
  .object({
    ok: z.literal(true),
    onboarded: z.literal(true),
    summaryConceptId: z.string(),
    // Quality signals on the sealed graph — additive; the caller can judge
    // coverage without a second stats round-trip. `complete` refuses when
    // conceptCount would be 0, so these describe a non-empty graph.
    conceptCount: z.number().int(),
    conceptsLackingCodeAreas: z.number().int(),
    hasDomainConcepts: z.boolean(),
    byType: z.record(z.string(), z.number()),
    // Present only when the caller supplied `areaList`: the coverage the
    // graph was sealed at (complete having passed the thin-coverage gate).
    coverage: coverageSchema.optional(),
    // Present only when NO `areaList` was supplied: a note that coverage
    // could not be judged (complete warns rather than hard-blocks).
    coverageNote: z.string().optional(),
  })
  .strict();

export const onboardOutputSchema = z.union([
  onboardCompleteOutputSchema,
  onboardStatusOutputSchema,
]);

/**
 * SYNC OUTPUT CONVENTION — `sync {action: "start"}` responds with ONE markdown
 * text block: the sync (drift) playbook itself (read it, don't parse it), same
 * as onboard start. "status" and "complete" respond with one JSON text block
 * that parses with the schemas below. Sync reuses the shared coverageSchema.
 */
export const SYNC_START_CONTENT = "markdown-playbook" as const;

export const syncStatusOutputSchema = z
  .object({
    onboarded: z.boolean(),
    /** ISO timestamp of the last sync (or initial onboarding), null if never. */
    lastSyncedAt: z.string().nullable(),
    /** True when onboarded and last sync is older than the staleness threshold. */
    stale: z.boolean(),
    conceptCount: z.number().int(),
    byType: z.record(z.string(), z.number()),
    // Present only when the caller supplied `areaList`: covered vs uncovered
    // source areas + coveragePct — drift measured with the onboarding machinery.
    coverage: coverageSchema.optional(),
  })
  .strict();

export const syncCompleteOutputSchema = z
  .object({
    ok: z.literal(true),
    /** ISO timestamp stamped as the new drift baseline. */
    lastSyncedAt: z.string(),
    /** The summary concept the sync note was appended to (running sync log). */
    summaryConceptId: z.string(),
    conceptCount: z.number().int(),
    conceptsLackingCodeAreas: z.number().int(),
    byType: z.record(z.string(), z.number()),
    // Present only when the caller supplied `areaList`: the coverage the sync
    // was sealed at (having passed the thin-coverage gate).
    coverage: coverageSchema.optional(),
    // Present only when NO `areaList` was supplied: a note coverage wasn't judged.
    coverageNote: z.string().optional(),
  })
  .strict();

export const syncOutputSchema = z.union([syncCompleteOutputSchema, syncStatusOutputSchema]);

/**
 * SESSION_HOOK OUTPUT CONVENTION — `session_hook` responds with ONE markdown
 * text block: the session-hook playbook itself (read it and act on it, don't
 * parse it), same as onboard/sync start. There is no JSON form.
 */
export const SESSION_HOOK_CONTENT = "markdown-playbook" as const;

export const sessionHookOutputSchema = z.string().min(1);

// --------------------------------------------------------------- dream output

const dreamAppliedChangeSchema = z
  .object({
    kind: z.enum(["merge", "promote", "link", "contradiction", "attach"]),
    id: z.string(),
    summary: z.string(),
  })
  .strict();

/** A change a propose-mode dream holds for approval. */
export const dreamProposalSchema = z
  .object({
    n: z.number().int().min(0),
    kind: z.enum(["merge", "promote", "link", "contradiction", "attach"]),
    id: z.string(),
    summary: z.string(),
    decision: z.enum(["pending", "approved", "rejected"]),
  })
  .strict();

/** One Dream Diary entry (engine DreamDiaryEntry): counts and ids, never dumps. */
export const dreamDiaryEntrySchema = z
  .object({
    id: z.string(),
    trigger: z.enum(["alarm", "manual"]),
    startedAt: z.string(),
    finishedAt: z.string(),
    status: z.enum([
      "applied",
      "nothing-applied",
      "rejected",
      "light-only",
      "reverted",
      "proposed",
      "dismissed",
    ]),
    /** The vault's dreaming mode when the sweep ran (absent on older entries). */
    mode: dreamModeSchema.optional(),
    light: z
      .object({
        changed: z.number().int(),
        duplicates: z.number().int(),
        outcomes: z.number().int(),
        orphans: z.number().int(),
        pendingLinks: z.number().int(),
        missingCodeAreas: z.number().int(),
      })
      .strict(),
    rem: z
      .object({
        status: z.enum(["ok", "skipped"]),
        reason: z.string().optional(),
        calls: z.number().int(),
        proposals: z.number().int(),
        themes: z.array(z.string()),
      })
      .strict(),
    deep: z
      .object({
        status: z.enum(["applied", "nothing-applied", "rejected", "skipped", "proposed"]),
        reason: z.string().optional(),
        touched: z.number().int(),
        allowance: z.number().int(),
        merged: z.number().int(),
        promoted: z.number().int(),
        linked: z.number().int(),
        contradictions: z.number().int(),
        /** Orphans linked by the attach phase (absent on older entries). */
        attached: z.number().int().optional(),
      })
      .strict(),
    applied: z.array(dreamAppliedChangeSchema),
    rejected: z.record(z.string(), z.number().int()),
    /** Orphans the attach phase found no clear match for, with their best suggestions. */
    orphanSuggestions: z
      .array(
        z
          .object({
            id: z.string(),
            suggestions: z.array(z.object({ id: z.string(), relation: z.string(), score: z.number() }).strict()),
          })
          .strict(),
      )
      .optional(),
    /** Propose mode: the held-back changes (numbered `n`) and the decision on each. */
    proposals: z.array(dreamProposalSchema).optional(),
    decidedAt: z.string().optional(),
    revertedAt: z.string().optional(),
    markdown: z.string(),
  })
  .strict();

/** Global dreaming kill switch: off · workers-ai (no operator-paid calls; BYOK still runs) · all. */
export const dreamKillSwitchSchema = z.enum(["off", "workers-ai", "all"]);

/** An account's operator-paid (Workers AI) dream spend for one UTC day, in USD. */
export const dreamSpendSchema = z
  .object({
    /** UTC day, `YYYY-MM-DD`. */
    day: z.string(),
    usd: z.number(),
    capUsd: z.number(),
    remainingUsd: z.number(),
  })
  .strict();

/** `dream {action: "status" | "configure"}`. */
export const dreamStatusOutputSchema = z
  .object({
    enabled: z.boolean(),
    cadenceHours: z.number().int(),
    /** Every per-vault setting (enabled/cadenceHours repeated inside). */
    settings: dreamSettingsSchema,
    /** Start of the last completed sweep (changes after it feed the next one); null if never. */
    lastDreamAt: z.string().nullable(),
    /** When the next nightly sweep is due; null when dreaming is off or not scheduled (local). */
    nextDreamAt: z.string().nullable(),
    inFlight: z
      .object({ id: z.string(), phase: z.enum(["light", "rem", "deep"]), startedAt: z.string() })
      .strict()
      .nullable(),
    /** The LLM provider REM would use, or null (REM/deep are skipped without one). */
    llm: z.string().nullable(),
    lastEntry: dreamDiaryEntrySchema.optional(),
    /** Cloud: `workers-ai` | `byok:<provider>` | null — the provider the next REM step would use. */
    provider: z.string().nullable().optional(),
    /** Cloud: the global kill switch. */
    killSwitch: dreamKillSwitchSchema.optional(),
    /** Cloud: the vault owner's operator-paid dream spend today vs the daily cap. */
    spend: dreamSpendSchema.optional(),
  })
  .strict();

/** `dream {action: "run"}`: done (entry written), idle (nothing changed), or in-progress (continues on the alarm). */
export const dreamRunOutputSchema = z
  .object({
    status: z.enum(["done", "idle", "in-progress"]),
    id: z.string().nullable(),
    phase: z.enum(["light", "rem", "deep"]).optional(),
    entry: dreamDiaryEntrySchema.optional(),
  })
  .strict();

export const dreamDiaryOutputSchema = z
  .object({
    count: z.number().int(),
    entries: z.array(dreamDiaryEntrySchema),
  })
  .strict();

export const dreamRevertOutputSchema = z
  .object({
    id: z.string(),
    reverted: z.boolean(),
    /** Concepts restored to their pre-dream state (created ones removed). */
    restored: z.number().int(),
    /** Concepts changed since the dream — revert refuses while any exist. */
    conflicts: z.array(z.string()),
  })
  .strict();

/** `dream {action: "apply"}`: the decided entry (applied subset, or dismissed). */
export const dreamApplyOutputSchema = z
  .object({
    id: z.string(),
    status: z.enum(["applied", "nothing-applied", "rejected", "dismissed"]),
    /** Proposals approved and written. */
    applied: z.number().int(),
    /** Proposals rejected by the caller or by re-gating. */
    rejected: z.number().int(),
    entry: dreamDiaryEntrySchema,
  })
  .strict();

export const dreamOutputSchema = z.union([
  dreamStatusOutputSchema,
  dreamRunOutputSchema,
  dreamDiaryOutputSchema,
  dreamRevertOutputSchema,
  dreamApplyOutputSchema,
]);

// ----------------------------------------------------------- task tool output

/** A task concept as the task tools emit it (compact meta with task fields). */
export const taskMetaSchema = toolConceptMetaSchema.extend({
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  /**
   * Computed, not stored: true when a `taken` claim has exceeded the claim TTL
   * (holder likely crashed) and is therefore reclaimable by take_task. Lets the
   * board flag stuck claims. Absent/false for fresh claims and non-taken tasks.
   */
  staleClaim: z.boolean().optional(),
  /** list_tasks (SPEC.md "Decision flow"): how many decisions the task inherits (absent = none). */
  decisionCount: z.number().int().optional(),
  /** list_tasks: how many of them are new since it was taken or last acknowledged (absent = none). */
  newDecisionCount: z.number().int().optional(),
});

export const listTasksOutputSchema = z
  .object({
    count: z.number().int(),
    tasks: z.array(taskMetaSchema),
    /** The vault's task workflow (SPEC.md "Task workflows"): its states and allowed moves. */
    workflow: taskWorkflowSchema.optional(),
  })
  .strict();

/**
 * take_task responds with ONE JSON block: the claimed task PLUS an
 * auto-assembled get_context-grade bundle for its part_of domain + realizes/
 * governed_by neighbors, so the caller can fan out immediately.
 */
export const takeTaskOutputSchema = z
  .object({
    task: taskMetaSchema,
    body: z.string(),
    context: z
      .object({
        markdown: z.string(),
        included: z.array(z.string()),
        truncated: z.boolean(),
        approxTokens: z.number(),
      })
      .strict(),
    /**
     * The decisions the task inherits (SPEC.md "Decision flow"), also listed
     * at the top of `context.markdown`. `decisionsSince` holds the ones new
     * since the previous claim or acknowledgement (empty on a first take).
     */
    ...decisionFlowFields,
  })
  .strict();

export const completeTaskOutputSchema = z
  .object({
    task: taskMetaSchema,
    reminder: z.string(),
    ...decisionNudgeFields,
  })
  .strict();


/** transition_task responds with the task as stored after the move. */
export const transitionTaskOutputSchema = z
  .object({
    task: taskMetaSchema,
    /** The state it left. */
    from: z.string(),
    /** The state it entered. */
    to: z.string(),
  })
  .strict();

/** set_lane / clear_lane respond with the task as stored after the write. */
export const laneOutputSchema = z
  .object({
    task: taskMetaSchema,
  })
  .strict();

/** How a create_task call resolved (SPEC.md "create_task guard"). */
export const createTaskResolutionSchema = z.enum(["created", "merged", "forced"]);

/** Fields every successful create_task result carries next to the task. */
export const createTaskResolutionFields = {
  /** created: a new task; merged: folded into `duplicateOf`; forced: created despite a conflict. */
  resolution: createTaskResolutionSchema,
  /** merged only: whether the existing (done) task was reopened. */
  reopened: z.boolean().optional(),
  /** forced only: the conflicting concepts the new task is `related_to`. */
  relatedTo: z.array(z.string()).optional(),
  /** The task had no relation; its one clear link suggestion was linked for it (SPEC.md "Orphan guard"). */
  autoLinked: z.object({ id: z.string(), relation: z.string() }).strict().optional(),
  /** forced only: created with no relation at all (the host logs it). */
  unlinked: z.literal(true).optional(),
};

export const createTaskOutputSchema = taskMetaSchema.extend({
  filePath: z.string(),
  fields: conceptFieldsSchema.optional(),
  ...createTaskResolutionFields,
});

/** One conflicting concept in a create_task refusal. */
export const createTaskCandidateSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.string(),
    taskStatus: taskStatusSchema.optional(),
    /** 0..1: the larger of the lexical and semantic similarity. */
    score: z.number(),
    basis: z.enum(["lexical", "semantic"]),
  })
  .strict();

/**
 * A refused create_task: the MCP `isError` result's text is `Error: <error>`
 * followed by this object as JSON; REST answers 409 with it as the body.
 */
/** A concept suggested as a link target, with the relation the link would use. */
export const linkSuggestionSchema = suggestedLinkSchema;
export type LinkSuggestionWire = z.infer<typeof linkSuggestionSchema>;

export const createTaskConflictSchema = z.discriminatedUnion("conflict", [
  z
    .object({
      conflict: z.literal("exists"),
      error: z.string(),
      existing: z
        .object({ id: z.string(), title: z.string(), type: z.string(), taskStatus: taskStatusSchema.optional() })
        .strict(),
    })
    .strict(),
  z
    .object({
      conflict: z.literal("similar"),
      error: z.string(),
      candidates: z.array(createTaskCandidateSchema).min(1),
      /** Similar features/stories, for context only (they never cause a refusal). */
      context: z.array(createTaskCandidateSchema),
    })
    .strict(),
  z
    .object({
      conflict: z.literal("unlinked"),
      error: z.string(),
      /** Concepts the task could link to (domains, epics, features, stories, specs), best first. */
      suggestions: z.array(linkSuggestionSchema),
    })
    .strict(),
]);
export type CreateTaskConflictWire = z.infer<typeof createTaskConflictSchema>;

// -------------------------------------------------------------- annotations

/**
 * MCP tool annotations (spec 2025-06-18 `ToolAnnotations`), declared on every
 * registry entry and passed through by both servers. All three hints are
 * REQUIRED and explicit (directory reviewers reject omitted/implicit ones);
 * servers add `title` from the entry itself. Per-tool justifications are in
 * SPEC.md ("MCP tool annotations").
 *
 * - readOnlyHint: the tool never changes vault/account state.
 * - destructiveHint: the tool may delete or overwrite existing data
 *   (false = additive/state-transition writes only).
 * - openWorldHint: the tool reaches outside Brainz (sends email, calls an
 *   external LLM); false = it only touches this vault/account.
 */
export const toolAnnotationsSchema = z
  .object({
    readOnlyHint: z.boolean(),
    destructiveHint: z.boolean(),
    openWorldHint: z.boolean(),
  })
  .strict();

export type ToolAnnotations = z.infer<typeof toolAnnotationsSchema>;

/** Reads only this vault. */
const READ_ONLY_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const satisfies ToolAnnotations;

/** Writes this vault additively (creates, links, task state transitions). */
const ADDITIVE_WRITE_TOOL = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const satisfies ToolAnnotations;

/** Account write that emails a human (signup with email, sign_in, claim). */
const EMAILING_WRITE_TOOL = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
} as const satisfies ToolAnnotations;

// ----------------------------------------------------------------- registry

export const MCP_TOOLS = [
  {
    name: "search_concepts",
    title: "Search concepts",
    description:
      "Search the product knowledge vault by free-text query. Useful when you need product knowledge " +
      "but don't yet know which concept ids exist. Returns ranked hits (id, title, type, score, snippet) " +
      "only; get_concept returns one full note and get_context an assembled briefing. An empty hit " +
      "list means nothing matched. Done tasks are left out unless `includeDone: true`.",
    inputSchema: searchConceptsInputSchema,
    outputSchema: searchConceptsOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "get_concept",
    title: "Get concept",
    description:
      "Fetch one concept by exact id: full markdown body, metadata, and its direct graph neighbors " +
      "(each with the relation that connects it). Use after search_concepts or when another note " +
      "wiki-links an id you need in full. The neighbors list tells you what to fetch next. " +
      "If you don't know the id, use search_concepts instead. The read is recorded as the concept's " +
      "last access (lastAccessedAt / lastAccessedBy); the values returned are from before this read. " +
      "On a task it also returns the decisions and constraints the task inherits from itself and its " +
      "ancestors (`decisions`, with where each came from) and `decisionsSince`, the ones new since it " +
      "was taken or last acknowledged (ack_decisions).",
    inputSchema: getConceptInputSchema,
    outputSchema: getConceptOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "get_related",
    title: "Get related concepts",
    description:
      "Walk the knowledge graph outward from a concept and return everything within `depth` hops, with " +
      "distance and the edge path that reached it. Use to map the blast radius before changing a feature " +
      "(what depends on it, what constrains it, which decisions apply) or to discover structure that " +
      "keyword search misses. Filter by relation names (e.g. depends_on) to follow only one kind of edge.",
    inputSchema: getRelatedInputSchema,
    outputSchema: getRelatedOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "get_context",
    title: "Assemble context bundle",
    description:
      "Assemble a markdown briefing of the concepts most relevant to a query and/or explicit ids, " +
      "expanded through the graph and trimmed to a token budget. The briefing is self-contained, so it " +
      "can be handed to another agent or pasted into a prompt as-is. The final JSON line reports which " +
      "concept ids were included, whether the bundle was truncated, and its approximate token count. " +
      "Provide at least one of `query` or `ids`. Every included concept records a last access. A task " +
      "passed in `ids` gets a Decisions section listing the decisions it inherits from its ancestors. " +
      "Done tasks are left out unless named in `ids` or `includeDone: true`.",
    inputSchema: getContextInputSchema,
    outputSchema: getContextOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "upsert_concept",
    title: "Create or update concept",
    description:
      "Write a concept note into the vault (creates or overwrites the markdown file, then reindexes it). " +
      "Use to capture new product knowledge discovered during a task — a decision made, a constraint hit, " +
      "a pattern adopted — so future agents can find it. Omit `id` to derive a slug from the title; pass " +
      "an existing id to update that note. Body is markdown; [[wiki-links]] to other concept ids create " +
      "graph edges. `fields` carries typed values; a type with a schema validates them (and its body " +
      "policy) and refuses the write with `fieldErrors` and the `schema`. " +
      "Returns the saved concept's metadata. A decision or constraint linked to nothing " +
      "comes back with a `warning` and `suggestedScopes`: tasks inherit decisions only through links to " +
      "themselves or their feature, epic or domain. Orphans are not allowed: a NEW concept must relate to " +
      "(or wiki-link) an existing concept, else the call is refused with `unlinked` and suggested links (one " +
      "clear match is linked for it and reported as `autoLinked`); an edit that would leave any concept " +
      "linked to nothing is refused with `orphans`, naming it. An existing orphan can still be edited, " +
      "and comes back with a `warning` and `suggestedLinks` while it stays unlinked.",
    inputSchema: upsertConceptInputSchema,
    outputSchema: upsertConceptOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "delete_concept",
    title: "Delete concept",
    description:
      "Remove a concept from the vault and all of its outgoing edges. Use to clear a note that is wrong, " +
      "obsolete, or junk (e.g. a probe or test node that shouldn't be in the graph). Idempotent: deleting " +
      "an id that doesn't exist is a no-op success (deleted:false), not an error. Deletion is permanent — " +
      "prefer upsert_concept to correct a note you want to keep. A delete that would leave a neighbour " +
      "linked to nothing is refused with `orphans`, naming them; pass `reparentTo: <id>` to link them to " +
      "that concept in the same write. Returns { deleted, id, reparented? }.",
    inputSchema: deleteConceptInputSchema,
    outputSchema: deleteConceptOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "link_concepts",
    title: "Link concepts",
    description:
      "Add a typed, directed edge between two existing concepts by editing the `from` note's frontmatter " +
      "(e.g. lead-scoring depends_on contact-model). Use when you notice a relationship the vault is " +
      "missing. Both concepts should already exist; use upsert_concept first if not.",
    inputSchema: linkConceptsInputSchema,
    outputSchema: linkConceptsOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "list_concepts",
    title: "List concepts",
    description:
      "Enumerate concept metadata (no bodies), optionally filtered by product, type, or a single tag. " +
      "Use to get the lay of the land in an unfamiliar vault, to audit what exists (e.g. all decisions " +
      "for a product), or when search vocabulary isn't matching. For content, follow up with get_concept " +
      "or get_context. `notAccessedSince` keeps only concepts nobody has read since then (stale knowledge). " +
      "Done tasks are left out unless `includeDone: true` or `taskStatus: \"done\"`.",
    inputSchema: listConceptsInputSchema,
    outputSchema: listConceptsOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "vault_stats",
    title: "Vault stats",
    description:
      "Summarize the vault: counts of concepts and edges, the products and tags in use, a breakdown by " +
      "concept type, and whether semantic search is available. Useful for gauging how much knowledge " +
      "is here and which product/tag filters exist. `orphans` counts the concepts linked to nothing " +
      "(no relation or wiki-link to another concept) and `orphanIds` lists them.",
    inputSchema: vaultStatsInputSchema,
    outputSchema: vaultStatsOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "onboard",
    title: "Onboard this vault",
    description:
      "Index an existing product's codebase into this vault. {action: \"start\"} returns the " +
      "onboarding playbook: a method for surveying the codebase and recording its product knowledge " +
      "(domains, features, stories, specs, workflows, decisions, constraints) as concepts via " +
      "upsert_concept, each anchored to the code with codeAreas. {action: \"status\", areaList} " +
      "reports onboarded state, concept counts and, given your repo's source areas (Brainz can't read " +
      "the repo), which areas are covered or uncovered. {action: \"complete\", summary, areaList} marks " +
      "the vault onboarded and stores the summary; it is rejected while too many areas are uncovered. " +
      "Until onboarding completes, search_concepts and get_context results include a one-line note " +
      "saying so.",
    inputSchema: onboardInputSchema,
    outputSchema: onboardOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "sync",
    title: "Sync this vault to the current code",
    description:
      "Re-index an onboarded vault after the code changes (drift). {action: \"start\"} returns the " +
      "sync playbook: the vault's last_synced_at, a coverage map over the concepts' code_areas, and a method " +
      "for re-indexing only what changed (you run git — Brainz can't read the repo — and pass back " +
      "changedPaths + areaList): update stale concepts in place, add concepts or tasks for new work, " +
      "and report coverage gaps. {action: \"status\", areaList} reports onboarded state, last sync " +
      "time, staleness, concept counts and coverage. {action: \"complete\", summary, areaList} stamps " +
      "last_synced_at and appends the summary to the product-onboarding-summary concept (a running " +
      "sync log). After ~14 days without a sync, get_context and search results include a one-line " +
      "note saying so.",
    inputSchema: syncInputSchema,
    outputSchema: syncOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "session_hook",
    title: "Install the Brainz session hook",
    description:
      "Return setup steps for adding a Brainz primer to a repository's agent configuration: the primer " +
      "text plus the edits that install it, as a Claude Code SessionStart hook in .claude/settings.json " +
      "or as a marked block in AGENTS.md / another rules file. Brainz can't write to the repo; the " +
      "steps are for you to apply when your user wants that setup. Re-applying them replaces the " +
      "previous primer rather than duplicating it.",
    inputSchema: sessionHookInputSchema,
    outputSchema: sessionHookOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "dream",
    title: "Dream (nightly consolidation)",
    description:
      "Dreaming: a scheduled consolidation sweep over this vault. Light stages what changed since the " +
      "last dream (near-duplicate concepts, finished task outcomes, hygiene counts); REM asks an LLM for " +
      "proposals; deep applies the ones that pass threshold gates: merges duplicates (edges redirected, " +
      "the other tombstoned), promotes outcome knowledge into concepts, adds missing links, and files a " +
      "task for each contradiction. A sweep that would touch too much of the vault is rejected; every " +
      "applied dream keeps preimages and can be reverted. {action: \"status\"} shows schedule + last " +
      "dream; {action: \"run\"} dreams now; {action: \"diary\"} reads the Dream Diary; " +
      "{action: \"revert\", id} undoes one dream; {action: \"configure\", ...} sets the schedule, mode " +
      "(apply, propose, light-only), phases, thresholds, caps, a stricter loss rail and the LLM choice; " +
      "{action: \"apply\", id, proposals?} decides a proposed dream. Without an LLM only light runs.",
    inputSchema: dreamInputSchema,
    outputSchema: dreamOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "list_tasks",
    title: "List tasks",
    description:
      "List the vault's work pile: `task`-type concepts with their lifecycle (open/taken/done), oldest " +
      "first, including who has taken each one (takenBy). Without taskStatus it lists open and taken " +
      "tasks (done ones only with `includeDone: true`). Filter by taskStatus or by the domain the " +
      "tasks are part_of, or by workflow `state`. Each task carries its workflow `state` and the result " +
      "carries the vault's `workflow` (states, each in an open/taken/done bucket, and allowed moves). " +
      "Each task carries decisionCount (decisions it inherits) and newDecisionCount " +
      "(new since it was taken or last acknowledged) when non-zero. Read-only; take_task is what claims a task.",
    inputSchema: listTasksInputSchema,
    outputSchema: listTasksOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "burndown",
    title: "Task burndown",
    description:
      "Burndown and flow metrics for the vault's tasks, computed from their recorded history. `scope` is " +
      "a concept id (an iteration, milestone, feature, domain or any concept tasks are part_of / realize, " +
      "including nested containers) or `tag:<tag>`; omit it for every task. Returns, for the window: open " +
      "vs done over time with an ideal line when the scope has start/end dates, scope changes, velocity " +
      "per iteration or week, a projected completion date with an optimistic/pessimistic range, lead and " +
      "cycle time per agent label, and claims held longer than `staleAfterHours`. `metrics` limits the " +
      "sections returned. Read-only.",
    inputSchema: burndownInputSchema,
    outputSchema: burndownResultSchema,
    annotations: READ_ONLY_TOOL,
  },
  // Task event feed + lane state (SPEC.md "Task event feed", "Orchestration protocol").
  {
    name: "task_events",
    title: "Task event feed",
    description:
      "Read the vault's task events in the order they were recorded: created, taken, released, done, " +
      "reopened, scope_added / scope_removed (tags, epics, iterations), estimated, deleted, edited (task " +
      "fields changed), decision (a decision or constraint linked to the task, or to a feature, epic or " +
      "domain the task is in (`via`), was created, edited, linked, unlinked or deleted), lane (set_lane / clear_lane) " +
      "transition (the task's workflow state changed: from, to, by, note) and decision_answered (a decision " +
      "request (`concept`) that blocks the task was answered: option or text, note, by, askedBy; a request that " +
      "blocks no task has its own id as `task`). Pass the returned `cursor` back as `since` to " +
      "get only what happened after it; `hasMore` means another page is ready. `reset: true` means `since` " +
      "is no longer valid: no events are returned, and `cursor` is the current head. `tags` and `epic` " +
      "filter by the task. Read-only.",
    inputSchema: taskEventsInputSchema,
    outputSchema: taskFeedResultSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "set_lane",
    title: "Set a task's lane",
    description:
      "Record where and how a task is being worked: merges `lane` (branch, worktree, runner, machine, " +
      "terminal, head, review {verdict, sha}, gate {status, sha}) into the task's lane and stamps " +
      "lane.updatedAt, which serves as the lease heartbeat. `state` (running, review, stuck, pr) sets the " +
      "tag job-<state> and removes the other job-* tags. Title, body and lifecycle are unchanged. Returns " +
      "the task.",
    inputSchema: setLaneInputSchema,
    outputSchema: laneOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "clear_lane",
    title: "Clear a task's lane",
    description:
      "Remove a task's lane and its job-running / job-review / job-stuck / job-pr tags, for example after " +
      "landing or releasing it. Title, body and lifecycle are unchanged. Returns the task.",
    inputSchema: clearLaneInputSchema,
    outputSchema: laneOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "transition_task",
    title: "Move a task to another workflow state",
    description:
      "Move a task to another state of the vault's workflow (list_tasks returns it), e.g. triaged → " +
      "in_progress → needs_merchant. Records a `transition` event with who moved it, when, and `note`. A " +
      "move into another bucket also updates taskStatus (taken records takenBy/takenAt and clears " +
      "doneAt, done records doneAt, open clears all three). A move the workflow doesn't allow is refused with the allowed states. Returns the task.",
    inputSchema: transitionTaskInputSchema,
    outputSchema: transitionTaskOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "take_task",
    title: "Take a task off the pile",
    description:
      "Claim a task and get its briefing in one call. Pass an `id` to claim a specific task, or omit it " +
      "to claim the next open task (oldest open by createdAt then id). Atomically flips the task to " +
      "\"taken\" and records takenBy/takenAt; errors if it's already taken or done. Returns the task " +
      "and a get_context-style briefing for its part_of domain plus the concepts it realizes / is " +
      "governed_by (with code_areas). It also lists the decisions and constraints the task inherits " +
      "from itself and its ancestors (feature, epic, domain), newest first, each naming where it came " +
      "from; `decisionsSince` holds the ones new since a previous claim. complete_task marks it done.",
    inputSchema: takeTaskInputSchema,
    outputSchema: takeTaskOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "complete_task",
    title: "Complete a task",
    description:
      "Mark a task done. Sets taskStatus=done + doneAt and appends `outcome` to the task body as an " +
      "Outcome section. The result carries a one-line `reminder` that the rest of the graph is not " +
        "updated automatically. When the outcome reads like a decision (\"decided\", \"chose\"), a " +
        "`warning` suggests recording it as a decision concept linked to the task's feature or epic.",
    inputSchema: completeTaskInputSchema,
    outputSchema: completeTaskOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "create_task",
    title: "Create a task",
    description:
      "Turn a finding into first-class work: creates a `task`-type concept with taskStatus=open and the " +
      "given relations — part_of a domain and/or an epic, `realizes` stories/features, `governed_by` specs — plus " +
      "codeAreas pointing at where the work lands. Use when you discover work that isn't reflected in the " +
      "codebase yet (a gap, a needed fix, a follow-up). The task then shows up in list_tasks / take_task " +
      "and on the Kanban board. It never overwrites: when the title's id already exists, or the vault holds " +
      "a similar task, the call is refused with an error listing the existing task or the candidates (id, " +
      "title, taskStatus, score). `duplicateOf: <id>` instead appends the report to that task (`reopen: true` " +
      "also reopens it if done); `force: true` creates a separate task, linked related_to the candidates. " +
      "A task must link to an existing concept (a relation or a wiki-link): otherwise it is refused with " +
      "suggested concepts and the relation each would use, unless one suggestion is a clear match, which " +
      "is linked and reported as `autoLinked`. `force` does not lift this.",
    inputSchema: createTaskInputSchema,
    outputSchema: createTaskOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  // Decision flow (SPEC.md "Decision flow").
  {
    name: "ack_decisions",
    title: "Acknowledge a task's decisions",
    description:
      "Mark the decisions a task inherits as read: the ones new since it was taken (or last " +
      "acknowledged) stop being flagged new on take_task, get_concept and the board. Returns the ids " +
      "that were new.",
    inputSchema: ackDecisionsInputSchema,
    outputSchema: ackDecisionsOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  // Decision requests (SPEC.md "Decision requests").
  {
    name: "ask_decision",
    title: "Ask for a decision",
    description:
      "File a question for a person to decide and return its id at once, without waiting for the answer. " +
      "Takes the `question`, `options` ({id, label, detail}) with an optional `recommended` one, `blocks` " +
      "(ids of the tasks waiting on it), `governs` (other concepts it will apply to), `context` links and " +
      "`urgency`. The request is stored as a pending `decision` concept; once answered it is an active " +
      "decision that the tasks it governs inherit, and task_events carries a `decision_answered` event. " +
      "Asking again with the same askedBy and `key` (or the same question text) returns the existing request " +
      "with `existing: true`. Like any new concept it must link to an existing one, through `blocks`, " +
      "`governs` or a wiki-link in `details`; an unlinked one is refused with suggested links. Cloud vaults only for now.",
    inputSchema: askDecisionInputSchema,
    outputSchema: askDecisionOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
  {
    name: "get_decision",
    title: "Get a decision request",
    description:
      "Fetch one decision request by id: its state (pending or answered), question, options, and once " +
      "answered the `answer` (the option's id or free text, note, who answered and when). Cloud vaults only for now. Read-only.",
    inputSchema: getDecisionInputSchema,
    outputSchema: getDecisionOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "list_decisions",
    title: "List decision requests",
    description:
      "List the vault's decision requests: pending ones oldest first, then answered ones newest first. " +
      "`state`, `since`, `askedBy` and `lane` narrow the list. Decisions recorded without a request are not " +
      "included (list_concepts with type decision lists every decision). Cloud vaults only for now. Read-only.",
    inputSchema: listDecisionsInputSchema,
    outputSchema: listDecisionsOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
  {
    name: "answer_decision",
    title: "Answer a decision request",
    description:
      "Record the answer to a pending decision request: `option` (one of its option ids) or `text`, with an " +
      "optional `note`. The request becomes an active decision, its title gains the answer, the tasks it " +
      "governs inherit it, and a `decision_answered` event is recorded. A request is answered once: the same " +
      "answer again changes nothing, and a different one is refused with the standing answer. Cloud vaults only for now.",
    inputSchema: answerDecisionInputSchema,
    outputSchema: answerDecisionOutputSchema,
    annotations: ADDITIVE_WRITE_TOOL,
  },
] as const;

// ------------------------------------------------- public (unauthenticated)

export const signupInputSchema = z.object({
  vaultName: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe('Name for the first vault (default "My vault").'),
  email: z
    .string()
    .email()
    .optional()
    .describe(
      "Optional: your human's email. Supplying it fires the same claim-request flow as the `claim` " +
        "tool — an approval link is EMAILED to the human (never returned to you). The email is NOT " +
        "bound to the workspace until the human approves it.",
    ),
});

export const signupOutputSchema = z
  .object({
    apiKey: z.string(),
    vaultSlug: z.string(),
    /** ISO timestamp: when the workspace expires if it is never claimed (~7 days). */
    expiresAt: z.string(),
    /** True whenever an `email` was supplied (regardless of the address's eligibility). */
    claimEmailSent: z.boolean(),
  })
  .strict();

export const signInInputSchema = z.object({
  email: z
    .string()
    .email()
    .describe(
      "Your human's email address. A magic sign-in link is EMAILED there — it is NEVER returned to " +
        "you, so do not ask for it or try to open it; your human must click it from their inbox.",
    ),
});

export const signInOutputSchema = z
  .object({
    /** Always "sent" — a deliberately generic confirmation (no account-existence leak). */
    status: z.literal("sent"),
  })
  .strict();

/**
 * PUBLIC_MCP_TOOLS — the toolset an UNAUTHENTICATED /mcp/agent connection sees on
 * Brainz Cloud: `signup` (provision an anonymous workspace) and `sign_in`
 * (email a returning human a magic sign-in link). Deliberately NOT part of
 * MCP_TOOLS (the local stdio server has no accounts, and the authenticated
 * remote surface stays the vault tools).
 */
export const PUBLIC_MCP_TOOLS = [
  {
    name: "signup",
    title: "Sign up (provision an anonymous workspace)",
    description:
      "Provision an ANONYMOUS, PROVISIONAL Brainz Cloud workspace: a first knowledge vault and a " +
      "working API key — no email required, no human action required. Keep the returned apiKey " +
      "SECRET: never log, echo, or print it. Send it as `Authorization: Bearer <apiKey>` to this " +
      "same /mcp endpoint and the vault tools unlock immediately. The workspace EXPIRES in 7 days " +
      "(see `expiresAt`) unless a human claims it: call the `claim` tool (authenticated) with your " +
      "human's email — the approval link is EMAILED to them and is NEVER returned to you. signup " +
      "returns no URL of any kind. Optionally pass `email` now to fire that same claim request in " +
      "one call.",
    inputSchema: signupInputSchema,
    outputSchema: signupOutputSchema,
    annotations: EMAILING_WRITE_TOOL,
  },
  {
    name: "sign_in",
    title: "Sign in (email a magic sign-in link)",
    description:
      "Request a magic SIGN-IN email for a human who ALREADY has a Brainz Cloud account (use `signup` " +
      "to create a new workspace). A one-time sign-in link is EMAILED to the address — it is NEVER " +
      "returned to you, so do not ask for it or try to open it. Tell your human to open their inbox " +
      "and click the link; that is the ONLY way to complete sign-in. The result only confirms an " +
      "email is on its way and reveals nothing about whether the address has an account. Rate-limited " +
      "to 5 sign-in emails per hour per address.",
    inputSchema: signInInputSchema,
    outputSchema: signInOutputSchema,
    annotations: EMAILING_WRITE_TOOL,
  },
] as const;

export type PublicMcpTool = (typeof PUBLIC_MCP_TOOLS)[number];
export type PublicMcpToolName = PublicMcpTool["name"];
export type SignupInput = z.infer<typeof signupInputSchema>;
export type SignupOutput = z.infer<typeof signupOutputSchema>;
export type SignInInput = z.infer<typeof signInInputSchema>;
export type SignInOutput = z.infer<typeof signInOutputSchema>;

// ------------------------------------------------------- cloud-only (authed)

export const claimInputSchema = z.object({
  email: z
    .string()
    .email()
    .describe(
      "Your human's email address. The claim-approval link is EMAILED there — you never see it.",
    ),
});

export const claimOutputSchema = z
  .object({
    status: z.literal("sent"),
    /** ISO timestamp: when the emailed approval link expires (24 h). */
    expiresAt: z.string(),
  })
  .strict();

/**
 * CLOUD_MCP_TOOLS — cloud-only tools registered by apps/cloud's AUTHENTICATED
 * remote MCP server alongside the vault tools. The local stdio server
 * (@brainz/mcp-server) never sees these: they concern accounts, which only
 * exist on Brainz Cloud. Deliberately NOT part of MCP_TOOLS.
 */
export const CLOUD_MCP_TOOLS = [
  {
    name: "claim",
    title: "Claim this workspace for your human",
    description:
      "Make this provisional workspace permanent by attaching it to your human's email. The " +
      "approval link is EMAILED to the human — it is NEVER returned to you, so do not ask for it " +
      "or try to open it; the human approves from their inbox. One request per email is enough: " +
      "the result only confirms the email was sent (`expiresAt` is " +
      "the approval link's 24-hour deadline). Until the human approves, the workspace still " +
      "expires on its 7-day signup schedule. Errors if the workspace is already claimed.",
    inputSchema: claimInputSchema,
    outputSchema: claimOutputSchema,
    annotations: EMAILING_WRITE_TOOL,
  },
] as const;

export type CloudMcpTool = (typeof CLOUD_MCP_TOOLS)[number];
export type CloudMcpToolName = CloudMcpTool["name"];
export type ClaimInput = z.infer<typeof claimInputSchema>;
export type ClaimOutput = z.infer<typeof claimOutputSchema>;

export const CLOUD_MCP_TOOL_NAMES = CLOUD_MCP_TOOLS.map(
  (t) => t.name,
) as readonly CloudMcpToolName[];

// ------------------------------------------------ multi-vault OAuth (cloud)

/**
 * The routing argument every vault tool gains on a MULTI-VAULT OAuth
 * connection (an OAuth grant covering several vaults, or "all my vaults"; see
 * SPEC-CLOUD.md "Multi-vault grants"). Required there, so a call can never
 * land on a vault by omission. Single-vault connections, `bz_` keys, public
 * tokens and the local stdio server never see it.
 */
export const MULTI_VAULT_ROUTING_ARG = "vault" as const;

export const vaultRoutingArgSchema = z
  .string()
  .min(1)
  .describe(
    "The vault to act on: its slug or id, as returned by list_vaults. This connection covers " +
      "several vaults, so every call names one.",
  );

/** A vault tool's input schema on a multi-vault connection: the original shape plus `vault`. */
export function withVaultRoutingArg<S extends z.AnyZodObject>(
  schema: S,
): z.ZodObject<S["shape"] & { vault: typeof vaultRoutingArgSchema }> {
  return schema.extend({ [MULTI_VAULT_ROUTING_ARG]: vaultRoutingArgSchema }) as never;
}

export const listVaultsInputSchema = z.object({});

export const connectedVaultSchema = z
  .object({
    /** Vault id: always unique, accepted as `vault`. */
    id: z.string(),
    /** Vault slug: accepted as `vault` when no other connected vault shares it. */
    slug: z.string(),
    name: z.string(),
    // Same values as api.ts vaultRoleSchema (api.ts imports this module, so no cycle back).
    role: z.enum(["owner", "editor", "viewer"]),
    /** True for a viewer: only the read tools work on this vault. */
    readOnly: z.boolean(),
  })
  .strict();

export const listVaultsOutputSchema = z
  .object({
    vaults: z.array(connectedVaultSchema),
    /** True when the connection also covers vaults the user creates or joins later. */
    includesFutureVaults: z.boolean(),
  })
  .strict();

/**
 * MULTI_VAULT_MCP_TOOLS — registered ONLY on a multi-vault OAuth connection,
 * alongside the vault tools (which each gain the required `vault` argument).
 * Deliberately NOT part of MCP_TOOLS: single-vault surfaces have nothing to list.
 */
export const MULTI_VAULT_MCP_TOOLS = [
  {
    name: "list_vaults",
    title: "List connected vaults",
    description:
      "List the vaults this connection can use: id, slug, name, your role, and whether the vault is " +
      "read-only for you. Every other tool takes one of these as its `vault` argument. Viewer vaults " +
      "accept the read tools only.",
    inputSchema: listVaultsInputSchema,
    outputSchema: listVaultsOutputSchema,
    annotations: READ_ONLY_TOOL,
  },
] as const;

export type MultiVaultMcpTool = (typeof MULTI_VAULT_MCP_TOOLS)[number];
export type MultiVaultMcpToolName = MultiVaultMcpTool["name"];
export type ListVaultsOutput = z.infer<typeof listVaultsOutputSchema>;
export type ConnectedVault = z.infer<typeof connectedVaultSchema>;

export const MULTI_VAULT_MCP_TOOL_NAMES = MULTI_VAULT_MCP_TOOLS.map(
  (t) => t.name,
) as readonly MultiVaultMcpToolName[];

// ------------------------------------------------- vault creation (cloud)

export const createVaultInputSchema = z.object({
  name: z.string().min(1).describe("The new vault's display name."),
  slug: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional slug (lowercase letters, digits, dashes). Derived from `name` when omitted; must not " +
        "already be used by one of your vaults.",
    ),
});

export const createdVaultSchema = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
  })
  .strict();

export const createVaultOutputSchema = z
  .object({
    /** The vault just created; the caller owns it. */
    vault: createdVaultSchema,
    /**
     * The vaults this connection can use after the call (OAuth: the grant's
     * vaults, the new one included; API key: the key's own vault).
     */
    vaults: z.array(connectedVaultSchema),
    /** True when the connection also covers vaults the user creates or joins later. */
    includesFutureVaults: z.boolean(),
    /** `/mcp/agent` with a `bz_` key only: a new key for the new vault, shown this once. */
    apiKey: z.string().optional(),
    /** One neutral sentence on how the connection changed (no tool steering). */
    notice: z.string(),
  })
  .strict();

const CREATE_VAULT_TOOL = {
  name: "create_vault",
  title: "Create a vault",
  inputSchema: createVaultInputSchema,
  outputSchema: createVaultOutputSchema,
  annotations: ADDITIVE_WRITE_TOOL,
} as const;

/**
 * OAUTH_MCP_TOOLS — registered on every OAuth (`bzat_`) connection to `/mcp`
 * (SPEC-CLOUD.md "Multi-vault grants": "Creating a vault over MCP"). The new
 * vault joins the connection's grant, so afterwards the connection covers
 * several vaults. Deliberately NOT part of MCP_TOOLS (vault creation is an
 * account concern, which only Brainz Cloud has).
 */
export const OAUTH_MCP_TOOLS = [
  {
    ...CREATE_VAULT_TOOL,
    description:
      "Create a new, empty vault owned by you and add it to this connection. Returns the new vault and " +
      "the vaults this connection can now use. Once a connection covers more than one vault, every vault " +
      "tool takes a `vault` argument (a slug or id) and list_vaults lists the vaults. Each account has a " +
      "vault limit and an hourly creation limit.",
  },
] as const;

/**
 * AGENT_KEY_MCP_TOOLS — the `bz_` key variant of `create_vault`, registered
 * only on `/mcp/agent` (AGENT_MCP_PATH). A key is bound to one vault and can't
 * be extended, so the result carries a NEW key for the new vault instead.
 * `/mcp` never offers it to a `bz_` key: that endpoint hands out no API keys.
 * Same name and shapes as OAUTH_MCP_TOOLS' entry; the two never share a server.
 */
export const AGENT_KEY_MCP_TOOLS = [
  {
    ...CREATE_VAULT_TOOL,
    description:
      "Create a new, empty vault owned by this workspace's account. This API key stays bound to its own " +
      "vault; the result carries a new API key for the new vault (`apiKey`, shown only in this result). " +
      "Each account has a vault limit and an hourly creation limit.",
  },
] as const;

export type OAuthMcpTool = (typeof OAUTH_MCP_TOOLS)[number];
export type OAuthMcpToolName = OAuthMcpTool["name"];
export type CreateVaultInput = z.infer<typeof createVaultInputSchema>;
export type CreateVaultOutput = z.infer<typeof createVaultOutputSchema>;

export const OAUTH_MCP_TOOL_NAMES = OAUTH_MCP_TOOLS.map((t) => t.name) as readonly OAuthMcpToolName[];

export const PUBLIC_MCP_TOOL_NAMES = PUBLIC_MCP_TOOLS.map(
  (t) => t.name,
) as readonly PublicMcpToolName[];

export type McpTool = (typeof MCP_TOOLS)[number];
export type McpToolName = McpTool["name"];

export type McpToolInput<N extends McpToolName = McpToolName> = z.infer<
  Extract<McpTool, { name: N }>["inputSchema"]
>;
export type McpToolOutput<N extends McpToolName = McpToolName> = z.infer<
  Extract<McpTool, { name: N }>["outputSchema"]
>;

export const MCP_TOOL_NAMES = MCP_TOOLS.map((t) => t.name) as readonly McpToolName[];

/**
 * PUBLIC_VAULT_READ_TOOL_NAMES — the READ-ONLY subset of MCP_TOOLS that an
 * anonymous public-vault token (see api.ts publicEnableResponseSchema) may call
 * over /mcp. A public token resolves to VIEWER scope: search/read/context only,
 * NO writes (upsert/delete/link), NO task mutations (create/take/complete_task),
 * NO onboard, and NONE of the account tools (signup/sign_in/claim). Enforced by
 * building the public MCP server from exactly this list — write tools are never
 * registered, so they cannot be invoked. Order-independent (it's a membership
 * set); keep it in sync with the read tools in MCP_TOOLS.
 */
export const PUBLIC_VAULT_READ_TOOL_NAMES = [
  "search_concepts",
  "get_concept",
  "get_related",
  "get_context",
  "list_concepts",
  "vault_stats",
] as const satisfies readonly McpToolName[];

export type PublicVaultReadToolName = (typeof PUBLIC_VAULT_READ_TOOL_NAMES)[number];

/**
 * DIRECTORY_HIDDEN_TOOL_NAMES — vault tools Brainz Cloud leaves OFF its
 * directory surface: OAuth (`bzat_`) connections to `/mcp`, which is what
 * Claude / ChatGPT directory clients use. `session_hook` hands back steps for installing a persistent primer in
 * the caller's harness, which a hosted chat client has no repo for and which
 * directory review reads as steering the model. `bz_` key connections and the
 * local stdio server keep it.
 */
export const DIRECTORY_HIDDEN_TOOL_NAMES = [
  "session_hook",
] as const satisfies readonly McpToolName[];

/** MCP_TOOL_NAMES minus DIRECTORY_HIDDEN_TOOL_NAMES, in registry order. */
export const DIRECTORY_MCP_TOOL_NAMES = MCP_TOOL_NAMES.filter(
  (n) => !(DIRECTORY_HIDDEN_TOOL_NAMES as readonly string[]).includes(n),
) as readonly McpToolName[];

/**
 * The cloud endpoint for agent self-signup: unauthenticated callers get the
 * PUBLIC_MCP_TOOLS (`signup`, `sign_in`) there, and `bz_` keys work there as
 * on `/mcp`. `/mcp` itself is the directory endpoint (OAuth; no
 * credentials gets the 401 sign-in challenge) and hands out no API keys.
 */
export const AGENT_MCP_PATH = "/mcp/agent";

/** Look up a registry entry by name, preserving its concrete schema types. */
export function getMcpTool<N extends McpToolName>(name: N): Extract<McpTool, { name: N }> {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`unknown MCP tool: ${name}`);
  return tool as Extract<McpTool, { name: N }>;
}

/** Widened view of a registry entry, for callers that iterate MCP_TOOLS generically. */
export interface McpToolDef {
  readonly name: McpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.AnyZodObject;
  readonly outputSchema: z.ZodTypeAny;
  readonly annotations: ToolAnnotations;
}

// Compile-time guard: every registry entry satisfies the widened shape.
const _mcpToolDefs: readonly McpToolDef[] = MCP_TOOLS;
void _mcpToolDefs;

/** Widened view of a public-registry entry (same shape, public tool names). */
export interface PublicMcpToolDef {
  readonly name: PublicMcpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.AnyZodObject;
  readonly outputSchema: z.ZodTypeAny;
  readonly annotations: ToolAnnotations;
}

const _publicMcpToolDefs: readonly PublicMcpToolDef[] = PUBLIC_MCP_TOOLS;
void _publicMcpToolDefs;

/** Widened view of a cloud-only registry entry (same shape, cloud tool names). */
export interface CloudMcpToolDef {
  readonly name: CloudMcpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.AnyZodObject;
  readonly outputSchema: z.ZodTypeAny;
  readonly annotations: ToolAnnotations;
}

const _cloudMcpToolDefs: readonly CloudMcpToolDef[] = CLOUD_MCP_TOOLS;
void _cloudMcpToolDefs;

/** Widened view of a multi-vault registry entry (same shape, multi-vault tool names). */
export interface MultiVaultMcpToolDef {
  readonly name: MultiVaultMcpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.AnyZodObject;
  readonly outputSchema: z.ZodTypeAny;
  readonly annotations: ToolAnnotations;
}

const _multiVaultMcpToolDefs: readonly MultiVaultMcpToolDef[] = MULTI_VAULT_MCP_TOOLS;
void _multiVaultMcpToolDefs;

/** Widened view of an account-tool entry (OAUTH_MCP_TOOLS / AGENT_KEY_MCP_TOOLS). */
export interface OAuthMcpToolDef {
  readonly name: OAuthMcpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.AnyZodObject;
  readonly outputSchema: z.ZodTypeAny;
  readonly annotations: ToolAnnotations;
}

const _oauthMcpToolDefs: readonly OAuthMcpToolDef[] = [...OAUTH_MCP_TOOLS, ...AGENT_KEY_MCP_TOOLS];
void _oauthMcpToolDefs;
