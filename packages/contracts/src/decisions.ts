/**
 * Decision flow wire shapes (SPEC.md "Decision flow"): the inherited
 * decisions on take_task / get_concept / GET .../tasks/:id/decisions, the
 * `ack_decisions` tool and POST .../tasks/:id/decisions/ack, and the
 * write-path nudge on upsert_concept / complete_task. Mirrors engine's
 * `InheritedDecision` / `ScopeSuggestion` (drift-guarded below).
 */
import { z } from "zod";
import type { InheritedDecision, ScopeSuggestion } from "@brainz/engine";

export const inheritedDecisionSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.string(),
    status: z.string(),
    /** The concept it reaches the task through: the task itself or an ancestor. */
    from: z.string(),
    /** The relation of the edge between `from` and the decision. */
    relation: z.string(),
    /** part_of / realizes hops from the task to `from` (0 = the task). */
    depth: z.number().int(),
    /** When the decision was last written. */
    at: z.string().optional(),
    /** Superseded decisions folded under this one. */
    supersedes: z.array(z.string()).optional(),
    /** Written, or delivered to the task, after it was taken or last acknowledged. */
    new: z.literal(true).optional(),
  })
  .strict();
export type InheritedDecisionWire = z.infer<typeof inheritedDecisionSchema>;

/**
 * The decision fields take_task and get_concept (on a task) carry, and the
 * body of GET /api/vaults/:id/tasks/:taskId/decisions.
 */
export const decisionFlowFields = {
  /** Inherited decisions and constraints, newest first (capped; see decisionsTotal). */
  decisions: z.array(inheritedDecisionSchema),
  /** How many the task inherits in all. */
  decisionsTotal: z.number().int(),
  /** Ids of the decisions new since the task was taken or last acknowledged (in `decisions` order). */
  decisionsSince: z.array(z.string()),
  /** When the task's decisions were last acknowledged (ack_decisions). */
  decisionsAckedAt: z.string().optional(),
};

export const taskDecisionsResponseSchema = z
  .object({
    task: z.string(),
    ...decisionFlowFields,
  })
  .strict();
export type TaskDecisionsResponse = z.infer<typeof taskDecisionsResponseSchema>;

/** `ack_decisions` MCP tool input. */
export const ackDecisionsInputSchema = z.object({
  taskId: z.string().describe("Id of the task whose inherited decisions you have read."),
  by: z
    .string()
    .optional()
    .describe("Label recorded as who acknowledged them, e.g. your agent name. Defaults to the connection's identity."),
});

/** ack_decisions / POST .../tasks/:id/decisions/ack respond with what was acknowledged. */
export const ackDecisionsOutputSchema = z
  .object({
    task: z.string(),
    ackedAt: z.string(),
    /** The decisions that were new and are now read. */
    acked: z.array(z.string()),
  })
  .strict();
export type AckDecisionsOutput = z.infer<typeof ackDecisionsOutputSchema>;

/** POST /api/vaults/:id/tasks/:taskId/decisions/ack body (optional). */
export const ackDecisionsBodySchema = z
  .object({
    by: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const scopeSuggestionSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.string(),
  })
  .strict();

/** One suggested link on the upsert_concept orphan nudge (same shape as mcp.ts linkSuggestionSchema). */
export const suggestedLinkSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.string(),
    score: z.number(),
    relation: z.enum(["part_of", "realizes", "governed_by", "related_to"]),
  })
  .strict();

/** The write-path nudge on upsert_concept / complete_task results. */
export const decisionNudgeFields = {
  /**
   * Present when the write recorded a decision no task will see, or (upsert)
   * a concept linked to nothing in the graph: what to link it to.
   */
  warning: z.string().optional(),
  /** Scopes the warning suggests linking the decision to. */
  suggestedScopes: z.array(scopeSuggestionSchema).optional(),
  /** upsert_concept on an orphan (not a decision): the links the warning suggests, best first. */
  suggestedLinks: z.array(suggestedLinkSchema).optional(),
};

// Compile-time drift guards against the engine types.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type _DecisionInSync = Expect<MutuallyAssignable<InheritedDecisionWire, InheritedDecision>>;
type _SuggestionInSync = Expect<MutuallyAssignable<z.infer<typeof scopeSuggestionSchema>, ScopeSuggestion>>;
