/**
 * Zod schemas for the engine's domain types (SPEC.md contract).
 *
 * These mirror `@brainz/engine`'s TypeScript types exactly — compile-time
 * assertions below fail the build if either side drifts. Wire-shape schemas
 * (MCP tools, REST API, CLI --json) compose these.
 */
import type {
  Concept,
  ConceptMeta,
  ConceptStatus,
  ConceptType,
  ContextBundle,
  Edge,
  RelatedNode,
  SearchHit,
  TaskRef,
  TaskStatus,
  VaultStats,
} from "@brainz/engine";
import { z } from "zod";

// Re-export the domain types so wire-shape consumers need only @brainz/contracts.
export type {
  Concept,
  ConceptMeta,
  ConceptStatus,
  ConceptType,
  ContextBundle,
  Edge,
  RelatedNode,
  SearchHit,
  TaskRef,
  TaskRefKind,
  TaskStatus,
  VaultStats,
} from "@brainz/engine";

export const CONCEPT_TYPES = [
  "concept",
  "domain",
  "feature",
  "story",
  "spec",
  "workflow",
  "task",
  "decision",
  "constraint",
  "pattern",
  "glossary",
  "iteration",
  "milestone",
  "epic",
] as const satisfies readonly ConceptType[];

export const TASK_STATUSES = [
  "open",
  "taken",
  "done",
] as const satisfies readonly TaskStatus[];

/**
 * Canonical relation names — documented conventions, not an enum: relations
 * stay free-form strings on the wire. `part_of` hangs features/stories/
 * workflows off domains, `realized_by` maps a story to the features that
 * deliver it, and `governs` points a spec at what it constrains.
 */
export const CANONICAL_RELATIONS = [
  "part_of",
  "realized_by",
  "realizes",
  "governs",
  "governed_by",
  "depends_on",
  "constrains",
  "supersedes",
  "related_to",
] as const;

export const CONCEPT_STATUSES = [
  "active",
  "draft",
  "deprecated",
] as const satisfies readonly ConceptStatus[];

// ---------------------------------------------------------------------------
// Per-vault concept-type registry (Wave TR).
//
// Concept types are DATA, not a hardcoded enum: each vault owns a registry of
// types (key, label, color, weight, order, hidden) seeded on first init with
// the 11 built-ins below — their CURRENT graph colors and weights that mirror
// today's semantic-zoom signal ranking. `CONCEPT_TYPES` stays the DEFAULT set /
// the TS `ConceptType` union (the ontology onboarding still teaches); the
// RUNTIME validation of a concept's `type` is registry-based (see the VaultDO):
// an unknown/removed type falls back to `concept`, matching prior behavior.
//
// WEIGHT is the single knob that drives the graph's semantic-zoom LOD (higher
// weight = higher signal = revealed earlier / at lower zoom), the chip order,
// the default-visible set, and node sizing. The seed weights below reproduce
// today's signal ranking EXACTLY: domain (rank 0) highest; feature/spec/
// constraint (rank 1); story/workflow/pattern/decision (rank 2); glossary/
// concept/task (rank 3) lowest.
// ---------------------------------------------------------------------------

/** A single concept-type registry entry (seed shape: key/label/color/weight). */
export interface ConceptTypeSeed {
  key: string;
  label: string;
  color: string;
  weight: number;
}

/**
 * The 14 built-in concept types, in canonical order, with their CURRENT graph
 * colors (mirror src/app.css `--node-*` + graph-data TYPE_COLORS) and weights
 * mirroring the semantic-zoom signal ranking. Seeded verbatim into every
 * vault's registry so a fresh/backfilled vault behaves identically to today.
 *
 * Weight tiers (higher = higher signal, revealed earlier):
 *   100  domain
 *    80  feature, spec, constraint, milestone, epic
 *    60  story, workflow, pattern, decision, iteration
 *    40  glossary, concept, task
 */
export const BUILTIN_CONCEPT_TYPES: readonly ConceptTypeSeed[] = [
  { key: "concept", label: "Concept", color: "#a78bfa", weight: 40 },
  { key: "domain", label: "Domain", color: "#60a5fa", weight: 100 },
  { key: "feature", label: "Feature", color: "#34d399", weight: 80 },
  { key: "story", label: "Story", color: "#a3e635", weight: 60 },
  { key: "spec", label: "Spec", color: "#2dd4bf", weight: 80 },
  { key: "workflow", label: "Workflow", color: "#fb923c", weight: 60 },
  { key: "task", label: "Task", color: "#f59e0b", weight: 40 },
  { key: "decision", label: "Decision", color: "#fbbf24", weight: 60 },
  { key: "constraint", label: "Constraint", color: "#f87171", weight: 80 },
  { key: "pattern", label: "Pattern", color: "#22d3ee", weight: 60 },
  { key: "glossary", label: "Glossary", color: "#f472b6", weight: 40 },
  { key: "iteration", label: "Iteration", color: "#818cf8", weight: 60 },
  { key: "milestone", label: "Milestone", color: "#e879f9", weight: 80 },
  { key: "epic", label: "Epic", color: "#fb7185", weight: 80 },
] as const;

/** The `pending` pseudo-type color (edge targets with no concept yet). Not a
 * registry entry (never user-editable) but consumers need its color/weight. */
export const PENDING_TYPE_COLOR = "#6b7280";
/** Weight of the `pending` pseudo-type: below every real type (revealed last). */
export const PENDING_TYPE_WEIGHT = 20;

/** Slugify a user-supplied type key: lowercase, non-alnum → single dash. */
export function slugifyTypeKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// ---------------------------------------------------------------------------
// Typed concept schemas (SPEC.md "Typed concept schemas").
//
// A type may carry a schema: a JSON Schema subset over the concept's typed
// `fields` map plus a body policy. The zod shapes here only fix the envelope;
// the subset itself (supported keywords, bounds, patterns) is checked by
// engine `validateTypeSchema` on the server, which refuses with fieldErrors.
// ---------------------------------------------------------------------------

/** Typed concept values (frontmatter `fields:`): a JSON object. */
export const conceptFieldsSchema = z.record(z.string(), z.unknown());

/** What a concept body may hold under a typed schema. */
export const bodyPolicySchema = z.discriminatedUnion("policy", [
  z.object({ policy: z.literal("optional") }).strict(),
  z.object({ policy: z.literal("capped"), maxLength: z.number().int().min(1) }).strict(),
  z.object({ policy: z.literal("forbidden") }).strict(),
]);

/** A type schema as a caller submits it; the server assigns `version`. */
export const typeSchemaInputSchema = z
  .object({
    /** An object schema (JSON Schema subset) over the concept's `fields`. */
    fields: z.record(z.string(), z.unknown()),
    body: bodyPolicySchema.optional(),
  })
  .strict();
export type TypeSchemaInputWire = z.infer<typeof typeSchemaInputSchema>;

/** A stored type schema: 1 on the first schema, +1 on every change (clearing included). */
export const typeSchemaSchema = typeSchemaInputSchema.extend({
  version: z.number().int().min(1),
});
export type TypeSchemaWire = z.infer<typeof typeSchemaSchema>;

/** One field-level error: `path` is `fields.<name>[i].<sub>` or `body` (or a path into a schema). */
export const fieldErrorSchema = z
  .object({ path: z.string(), keyword: z.string(), message: z.string() })
  .strict();
export type FieldErrorWire = z.infer<typeof fieldErrorSchema>;

/**
 * A write refused by its type's schema (or a schema refused as invalid): the
 * MCP `isError` text is `Error: <error>` followed by this object as JSON;
 * REST answers 422 with it as the body.
 */
export const fieldsRefusalSchema = z
  .object({
    error: z.string(),
    fieldErrors: z.array(fieldErrorSchema).min(1),
    /** The concept type whose schema refused the write (absent for an invalid schema). */
    type: z.string().optional(),
    /** That type's schema version. */
    schemaVersion: z.number().int().optional(),
    /** The schema the write must satisfy, so the caller can fix the write in one go. */
    schema: typeSchemaSchema.optional(),
  })
  .strict();
export type FieldsRefusal = z.infer<typeof fieldsRefusalSchema>;

/** Existing concepts that fail a type's current schema (reported, never broken). */
export const typeSchemaViolationsSchema = z
  .object({
    type: z.string(),
    schemaVersion: z.number().int().nullable(),
    /** How many concepts of the type fail; `violations` lists the first 200. */
    count: z.number().int(),
    violations: z.array(
      z
        .object({ id: z.string(), title: z.string(), errors: z.array(fieldErrorSchema) })
        .strict(),
    ),
    /**
     * Problems of the stored schema itself, present only when there are some:
     * patterns the matcher now refuses (saved before a check or cap existed),
     * which fail every write that sets their field. Paths point into the schema.
     */
    schemaErrors: z.array(fieldErrorSchema).optional(),
  })
  .strict();
export type TypeSchemaViolations = z.infer<typeof typeSchemaViolationsSchema>;

/** One concept-type registry entry as it crosses the wire / lands in the UI. */
export const conceptTypeEntrySchema = z
  .object({
    /** Stable slug key stored on concepts (e.g. "feature", "risk"). */
    key: z.string().min(1),
    /** Human-facing label shown on chips / settings. */
    label: z.string().min(1),
    /** Node/chip fill color (any CSS color; hex in the seed). */
    color: z.string().min(1),
    /** Semantic-zoom weight: higher = higher signal, revealed earlier + larger. */
    weight: z.number(),
    /** Explicit sort order for chips / settings (ascending). */
    order: z.number().int(),
    /** Hidden from the graph + chips (built-ins are hidden, never deleted). */
    hidden: z.boolean(),
    /** True for the seeded built-in types: re-weightable/hideable, not hard-deletable. */
    builtin: z.boolean(),
    /** The type's typed-field schema; absent = schemaless (any `fields` map is stored as given). */
    schema: typeSchemaSchema.optional(),
  })
  .strict();
export type ConceptTypeEntry = z.infer<typeof conceptTypeEntrySchema>;

export const conceptTypeListSchema = z
  .object({ types: z.array(conceptTypeEntrySchema) })
  .strict();
export type ConceptTypeList = z.infer<typeof conceptTypeListSchema>;

/** POST /api/vaults/:id/types body — create a custom type. */
export const conceptTypeCreateRequestSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    color: z.string().min(1),
    weight: z.number().optional(),
    order: z.number().int().optional(),
    hidden: z.boolean().optional(),
    /** Optional typed-field schema for the new type. */
    schema: typeSchemaInputSchema.optional(),
  })
  .strict();
export type ConceptTypeCreateRequest = z.infer<typeof conceptTypeCreateRequestSchema>;

/** PATCH /api/vaults/:id/types/:key body — edit any type (built-in or custom). */
export const conceptTypeUpdateRequestSchema = z
  .object({
    label: z.string().min(1).optional(),
    color: z.string().min(1).optional(),
    weight: z.number().optional(),
    order: z.number().int().optional(),
    hidden: z.boolean().optional(),
    /** Set or replace the type's schema (bumps its version); null removes it. */
    schema: typeSchemaInputSchema.nullable().optional(),
  })
  .strict();
export type ConceptTypeUpdateRequest = z.infer<typeof conceptTypeUpdateRequestSchema>;

/**
 * POST/PATCH .../types response: the entry, plus — when the call set or
 * changed the schema — the existing concepts of the type that fail it.
 */
export const conceptTypeWriteResponseSchema = conceptTypeEntrySchema.extend({
  violations: typeSchemaViolationsSchema.optional(),
});
export type ConceptTypeWriteResponse = z.infer<typeof conceptTypeWriteResponseSchema>;

export const SEARCH_MODES = ["hybrid", "keyword", "semantic"] as const;

/**
 * Vault embedding availability, as reported by stats/reindex surfaces.
 * - `ready`        — the embedding model answered and vectors are stored.
 * - `unavailable`  — no AI binding, or a call failed; search is keyword-only.
 * - `rate-limited` — the per-vault rolling-hour embed cap was hit, so embeds
 *   are skipped and search degrades to keyword-only until the window clears.
 */
export const EMBEDDING_STATUSES = ["ready", "unavailable", "rate-limited"] as const;

export const conceptTypeSchema = z.enum(CONCEPT_TYPES);
export const conceptStatusSchema = z.enum(CONCEPT_STATUSES);
export const taskStatusSchema = z.enum(TASK_STATUSES);
export const searchModeSchema = z.enum(SEARCH_MODES);
export const embeddingStatusSchema = z.enum(EMBEDDING_STATUSES);

export type SearchMode = z.infer<typeof searchModeSchema>;
export type EmbeddingStatus = z.infer<typeof embeddingStatusSchema>;

export const edgeSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    relation: z.string(),
  })
  .strict();

/**
 * A task's orchestration lane (SPEC.md "Orchestration protocol"), frontmatter
 * `lane`. Free-form strings so any runner can fill it; written by set_lane.
 */
export const taskLaneSchema = z
  .object({
    branch: z.string().optional(),
    worktree: z.string().optional(),
    runner: z.string().optional(),
    machine: z.string().optional(),
    terminal: z.string().optional(),
    head: z.string().optional(),
    review: z.object({ verdict: z.string().optional(), sha: z.string().optional() }).strict().optional(),
    gate: z.object({ status: z.string().optional(), sha: z.string().optional() }).strict().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();

/** What a task ref points at (SPEC.md "Task workflows"). */
export const TASK_REF_KINDS = ["workitem", "pr", "preview", "url"] as const;

/** A task's typed external ref: `{kind, id?, url}` (frontmatter `refs`). */
export const taskRefSchema = z
  .object({
    kind: z.enum(TASK_REF_KINDS),
    id: z.string().max(2000).optional(),
    url: z.string().url().max(2000),
  })
  .strict();

/**
 * A task ref as a WRITE takes it (upsert_concept, create_task and their REST
 * routes): shaped like {@link taskRefSchema} but loose, so a bad `kind`, a
 * non-http `url`, an unknown key or more than 20 refs reach the host's
 * validator and come back as `fieldErrors` (`refs/0/kind` …) like every other
 * typed-field refusal, not as a schema error. Reads use {@link taskRefSchema}.
 */
export const taskRefInputSchema = z
  .object({
    kind: z.string().describe(`One of ${TASK_REF_KINDS.join(", ")}.`),
    id: z.string().optional(),
    url: z.string().describe("An http(s) URL."),
  })
  .passthrough();

/** Full concept metadata as the local vault emits it (includes absolute filePath). */
export const conceptMetaSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: conceptTypeSchema,
    status: conceptStatusSchema,
    product: z.string().optional(),
    tags: z.array(z.string()),
    codeAreas: z.array(z.string()).optional(),
    taskStatus: taskStatusSchema.optional(),
    takenBy: z.string().optional(),
    takenAt: z.string().optional(),
    doneAt: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    estimate: z.number().optional(),
    lane: taskLaneSchema.optional(),
    state: z.string().optional(),
    refs: z.array(taskRefSchema).optional(),
    filePath: z.string(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    lastAccessedAt: z.string().optional(),
    lastAccessedBy: z.string().optional(),
  })
  .strict();

export const conceptSchema = conceptMetaSchema.extend({
  body: z.string(),
  fields: conceptFieldsSchema.optional(),
});

export const searchHitSchema = z
  .object({
    concept: conceptMetaSchema,
    score: z.number(),
    snippet: z.string(),
  })
  .strict();

export const relatedNodeSchema = z
  .object({
    concept: conceptMetaSchema,
    distance: z.number().int(),
    via: z.array(edgeSchema),
  })
  .strict();

export const contextBundleSchema = z
  .object({
    markdown: z.string(),
    included: z.array(conceptMetaSchema),
    truncated: z.boolean(),
    approxTokens: z.number(),
  })
  .strict();

export const vaultStatsSchema = z
  .object({
    concepts: z.number().int(),
    edges: z.number().int(),
    products: z.array(z.string()),
    tags: z.array(z.string()),
    byType: z.record(z.string(), z.number()),
    onboarded: z.boolean(),
    openTasks: z.number().int(),
    /** Concepts with no edge to or from another existing concept. */
    orphans: z.number().int(),
    /** Their ids, sorted (capped at 200; `orphans` is the exact count). */
    orphanIds: z.array(z.string()),
  })
  .strict();

// ---------------------------------------------------------------------------
// Compile-time drift guards: each schema's inferred type must stay mutually
// assignable with the engine type it encodes. Pure type-level — no runtime cost.
// ---------------------------------------------------------------------------

type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

type _EdgeInSync = Expect<MutuallyAssignable<z.infer<typeof edgeSchema>, Edge>>;
type _TaskRefInSync = Expect<MutuallyAssignable<z.infer<typeof taskRefSchema>, TaskRef>>;
type _ConceptMetaInSync = Expect<MutuallyAssignable<z.infer<typeof conceptMetaSchema>, ConceptMeta>>;
type _ConceptInSync = Expect<MutuallyAssignable<z.infer<typeof conceptSchema>, Concept>>;
type _SearchHitInSync = Expect<MutuallyAssignable<z.infer<typeof searchHitSchema>, SearchHit>>;
type _RelatedNodeInSync = Expect<MutuallyAssignable<z.infer<typeof relatedNodeSchema>, RelatedNode>>;
type _ContextBundleInSync = Expect<
  MutuallyAssignable<z.infer<typeof contextBundleSchema>, ContextBundle>
>;
type _VaultStatsInSync = Expect<MutuallyAssignable<z.infer<typeof vaultStatsSchema>, VaultStats>>;
type _ConceptTypeCovered = Expect<
  MutuallyAssignable<(typeof CONCEPT_TYPES)[number], ConceptType>
>;
type _ConceptStatusCovered = Expect<
  MutuallyAssignable<(typeof CONCEPT_STATUSES)[number], ConceptStatus>
>;
type _TaskStatusCovered = Expect<
  MutuallyAssignable<(typeof TASK_STATUSES)[number], TaskStatus>
>;
