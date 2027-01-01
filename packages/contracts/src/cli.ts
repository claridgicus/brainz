/**
 * CLI `--json` output shapes, exactly as `brainz <cmd> --json` prints them
 * today. Where the CLI emits engine domain values verbatim (search, related,
 * context) these are just the domain schemas from ./domain.js.
 */
import { z } from "zod";
import {
  conceptSchema,
  contextBundleSchema,
  embeddingStatusSchema,
  relatedNodeSchema,
  searchHitSchema,
  vaultStatsSchema,
} from "./domain.js";
import { apiKeyCreateResponseSchema, orphanAttachReportSchema, serviceKeySchema, vaultSchema } from "./api.js";
import { createTaskResolutionFields, transitionTaskOutputSchema } from "./mcp.js";
import { taskFeedResultSchema } from "./task-feed.js";
import { taskWorkflowResponseSchema } from "./workflow.js";

/** `brainz search <query> --json` → SearchHit[] (full metas, incl. filePath). */
export const cliSearchJsonSchema = z.array(searchHitSchema);
export type CliSearchJson = z.infer<typeof cliSearchJsonSchema>;

/** One neighbor row in `brainz show --json`; `title: null` → pending concept. */
export const cliShowNeighborSchema = z
  .object({
    direction: z.enum(["out", "in"]),
    relation: z.string(),
    id: z.string(),
    title: z.string().nullable(),
  })
  .strict();
export type CliShowNeighbor = z.infer<typeof cliShowNeighborSchema>;

/** `brainz show <id> --json` → the full Concept plus its edge-level neighbors. */
export const cliShowJsonSchema = conceptSchema.extend({
  neighbors: z.array(cliShowNeighborSchema),
});
export type CliShowJson = z.infer<typeof cliShowJsonSchema>;

/**
 * `brainz create-task <title> --json` → the saved Concept plus how the guard
 * resolved it. A refusal exits 1 and prints createTaskConflictSchema (mcp.ts).
 */
export const cliCreateTaskJsonSchema = conceptSchema.extend(createTaskResolutionFields);
export type CliCreateTaskJson = z.infer<typeof cliCreateTaskJsonSchema>;

/** `brainz related <id> --json` → RelatedNode[]. */
export const cliRelatedJsonSchema = z.array(relatedNodeSchema);
export type CliRelatedJson = z.infer<typeof cliRelatedJsonSchema>;

/** `brainz context --json` → the full ContextBundle. */
export const cliContextJsonSchema = contextBundleSchema;
export type CliContextJson = z.infer<typeof cliContextJsonSchema>;

export const cliValidationIssueSchema = z
  .object({
    message: z.string(),
    /** File path relative to the vault dir, when the issue maps to one file. */
    file: z.string().optional(),
  })
  .strict();
export type CliValidationIssue = z.infer<typeof cliValidationIssueSchema>;

/** `brainz validate --json` → the validation report (ok === no errors). */
export const cliValidateJsonSchema = z
  .object({
    ok: z.boolean(),
    errors: z.array(cliValidationIssueSchema),
    warnings: z.array(cliValidationIssueSchema),
    concepts: z.number().int(),
    edges: z.number().int(),
    /** Concepts linked to nothing in the graph (never an error or warning). */
    orphans: z.number().int(),
    /** Their ids, sorted (capped at 200). */
    orphanIds: z.array(z.string()),
  })
  .strict();
export type CliValidateJson = z.infer<typeof cliValidateJsonSchema>;

/** `brainz reindex --json` → VaultStats plus `embeddingStatus`. */
export const cliReindexJsonSchema = vaultStatsSchema.extend({
  embeddingStatus: embeddingStatusSchema,
});
export type CliReindexJson = z.infer<typeof cliReindexJsonSchema>;

/** `brainz orphans [--attach [--dry-run]] --json` → the orphan backfill report (same as REST POST …/orphans/attach). */
export const cliOrphansJsonSchema = orphanAttachReportSchema;
export type CliOrphansJson = z.infer<typeof cliOrphansJsonSchema>;

/**
 * `brainz add --json` → the saved Concept, plus `autoLinked` when the orphan
 * guard linked a new concept to its one clear match (SPEC.md "Orphan guard").
 */
export const cliAddJsonSchema = conceptSchema.extend({
  autoLinked: z.object({ id: z.string(), relation: z.string() }).strict().optional(),
});
export type CliAddJson = z.infer<typeof cliAddJsonSchema>;

/** The `git` field of `brainz init --git --json`: the new repository's branch and its first commit. */
export const cliInitGitSchema = z
  .object({
    branch: z.string(),
    /** The import commit; null when nothing was committed. */
    commit: z.string().nullable(),
  })
  .strict();
export type CliInitGit = z.infer<typeof cliInitGitSchema>;

/** `brainz init [dir] [--git] --json` → what was scaffolded (paths relative to `dir`), plus `git` with --git. */
export const cliInitJsonSchema = z
  .object({
    dir: z.string(),
    created: z.array(z.string()),
    skipped: z.array(z.string()),
    git: cliInitGitSchema.optional(),
  })
  .strict();
export type CliInitJson = z.infer<typeof cliInitJsonSchema>;

/** `brainz migrate --json` → the migration report (core MigrateResult). */
export const cliMigrateJsonSchema = z
  .object({
    /** `already`: the vault was on git; nothing was written. */
    status: z.enum(["migrated", "already"]),
    dir: z.string(),
    branch: z.string(),
    /** The import commit (the branch head after migrating). */
    commit: z.string().nullable(),
    /** History commits replayed from history/task-events.jsonl. */
    historyCommits: z.number().int().nonnegative(),
    /** Legacy task events those commits carry. */
    events: z.number().int().nonnegative(),
    concepts: z.number().int().nonnegative(),
    edges: z.number().int().nonnegative(),
  })
  .strict();
export type CliMigrateJson = z.infer<typeof cliMigrateJsonSchema>;

/** `brainz task-events --json` → the task feed page, the same shape as the `task_events` MCP tool. */
export const cliTaskEventsJsonSchema = taskFeedResultSchema;
export type CliTaskEventsJson = z.infer<typeof cliTaskEventsJsonSchema>;

/** `brainz transition <id> <to> --json` → `{task, from, to}`, the same shape as the `transition_task` MCP tool. */
export const cliTransitionJsonSchema = transitionTaskOutputSchema;
export type CliTransitionJson = z.infer<typeof cliTransitionJsonSchema>;

/** `brainz workflow [--set | --reset] --json` → `{workflow, isDefault}`, the same shape as REST …/task-workflow. */
export const cliWorkflowJsonSchema = taskWorkflowResponseSchema;
export type CliWorkflowJson = z.infer<typeof cliWorkflowJsonSchema>;

/** `brainz login --json` (stdout once approved; the code to approve goes to stderr). Never the token. */
export const cliLoginJsonSchema = z
  .object({ server: z.string(), email: z.string(), credentials: z.string() })
  .strict();
export type CliLoginJson = z.infer<typeof cliLoginJsonSchema>;

/** `brainz logout --json`; `loggedOut: false` when this machine was not signed in. */
export const cliLogoutJsonSchema = z.object({ loggedOut: z.boolean() }).strict();
export type CliLogoutJson = z.infer<typeof cliLogoutJsonSchema>;

/** `brainz vault create --json` → the vault, as POST /api/vaults returns it. */
export const cliVaultCreateJsonSchema = vaultSchema;
export type CliVaultCreateJson = z.infer<typeof cliVaultCreateJsonSchema>;

/** `brainz key create --json`: where the key was written, never the key. */
export const cliKeyCreateJsonSchema = apiKeyCreateResponseSchema
  .pick({ id: true, name: true, keyPrefix: true, vaultId: true })
  .extend({ vaultSlug: z.string(), file: z.string() })
  .strict();
export type CliKeyCreateJson = z.infer<typeof cliKeyCreateJsonSchema>;

/** `brainz service-key create --json`: where the key was written, never the key. */
export const cliServiceKeyCreateJsonSchema = serviceKeySchema
  .pick({ id: true, name: true, keyPrefix: true, scopes: true, vaultPrefix: true })
  .extend({ file: z.string() })
  .strict();
export type CliServiceKeyCreateJson = z.infer<typeof cliServiceKeyCreateJsonSchema>;
