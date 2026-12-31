/**
 * Task event feed and lane wire shapes (SPEC.md "Task event feed" and
 * "Orchestration protocol"): the `task_events` MCP tool and
 * `GET /api/vaults/:id/task-events`, and the `set_lane` / `clear_lane` tools
 * and `PUT|DELETE /api/vaults/:id/tasks/:taskId/lane`. Mirrors engine's
 * `TaskFeedEvent` / `TaskFeedResult` / `TaskLane` (drift-guarded below).
 */
import { z } from "zod";
import type { TaskFeedEvent, TaskFeedResult, TaskLane, TaskLanePatch } from "@brainz/engine";
import { TASK_EVENT_KIND_NAMES } from "./burndown.js";
import { taskLaneSchema } from "./domain.js";

export const TASK_FEED_KIND_NAMES = [...TASK_EVENT_KIND_NAMES, "edited", "decision", "lane", "transition", "decision_answered"] as const;
export const DECISION_CHANGE_NAMES = ["created", "edited", "linked", "unlinked", "deleted"] as const;
export const LANE_STATE_NAMES = ["running", "review", "stuck", "pr"] as const;

export const taskFeedEventSchema = z
  .object({
    at: z.string(),
    task: z.string(),
    kind: z.enum(TASK_FEED_KIND_NAMES),
    by: z.string().optional(),
    scope: z.string().optional(),
    points: z.number().nullable().optional(),
    backfilled: z.literal(true).optional(),
    /** `edited` / `decision` edited: the fields that changed. */
    fields: z.array(z.string()).optional(),
    /** `decision`: the decision/constraint id. */
    concept: z.string().optional(),
    /** `decision`: what happened to it. */
    change: z.enum(DECISION_CHANGE_NAMES).optional(),
    /** `decision` fanned out to a task in scope: the scope concept the decision is linked to. */
    via: z.string().optional(),
    /** `lane`: the task's new lane, null when cleared. */
    lane: taskLaneSchema.nullable().optional(),
    /** `transition`: the workflow state the task left (absent if it had none). */
    from: z.string().optional(),
    /** `transition`: the state it entered. */
    to: z.string().optional(),
    /** `transition`: the note given to transition_task. */
    note: z.string().optional(),
    /**
     * `transition`: the authenticated caller (cloud: `user:<id>` or `key:<id>`),
     * set by the host, never from the request. `by` is the caller's advisory label.
     */
    actor: z.string().optional(),
    /** `decision_answered`: the chosen option's id. */
    option: z.string().optional(),
    /** `decision_answered`: the free-text answer. */
    text: z.string().optional(),
    /** `decision_answered`: who had asked. */
    askedBy: z.string().optional(),
  })
  .strict();

export const taskFeedResultSchema = z
  .object({
    events: z.array(taskFeedEventSchema),
    cursor: z.string(),
    hasMore: z.boolean(),
    reset: z.literal(true).optional(),
  })
  .strict();
export type TaskFeedResultWire = z.infer<typeof taskFeedResultSchema>;

const limit = z.number().int().min(1).max(500);

/** `task_events` MCP tool input. */
export const taskEventsInputSchema = z.object({
  since: z
    .string()
    .optional()
    .describe(
      "Cursor from a previous call's `cursor` (opaque). Omit to read from the start of the log; \"now\" returns the head cursor and no events.",
    ),
  limit: limit.optional().describe("Most events to return (1-500, default 100)."),
  tags: z
    .array(z.string())
    .optional()
    .describe("Only events for tasks carrying any of these tags, or that add/remove one of them."),
  epic: z
    .string()
    .optional()
    .describe("Only events for tasks inside this epic (or any container concept) and its nested members."),
});
export type TaskEventsInputArgs = z.infer<typeof taskEventsInputSchema>;

/** GET /api/vaults/:id/task-events query (string params; `tags` comma-separated). */
export const taskEventsQuerySchema = z.object({
  since: z.string().optional(),
  limit: z.coerce.number().pipe(limit).optional(),
  tags: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(",").map((t) => t.trim()).filter(Boolean) : undefined)),
  epic: z.string().optional(),
});

const patchText = z.string().trim().min(1).max(500).nullable().optional();

/** A set_lane patch: a string sets a field, null clears it, absent keeps it. */
export const taskLanePatchSchema = z
  .object({
    branch: patchText,
    worktree: patchText,
    runner: patchText,
    machine: patchText,
    terminal: patchText,
    head: patchText,
    review: z.object({ verdict: patchText, sha: patchText }).strict().nullable().optional(),
    gate: z.object({ status: patchText, sha: patchText }).strict().nullable().optional(),
  })
  .strict();

/** `set_lane` MCP tool input. */
export const setLaneInputSchema = z.object({
  id: z.string().describe("Task id."),
  lane: taskLanePatchSchema
    .optional()
    .describe(
      "Fields to merge into the task's lane: branch, worktree, runner, machine, terminal, head, review {verdict, sha}, gate {status, sha}. A string sets a field, null clears it, an absent key is kept. updatedAt is stamped on every call.",
    ),
  state: z
    .enum(LANE_STATE_NAMES)
    .nullable()
    .optional()
    .describe(
      "Lane state, stored as the tag job-<state> (other job-running/review/stuck/pr tags are removed). null removes them all; absent keeps them.",
    ),
});

/** `clear_lane` MCP tool input. */
export const clearLaneInputSchema = z.object({
  id: z.string().describe("Task id."),
});

/** PUT /api/vaults/:id/tasks/:taskId/lane body. */
export const setLaneBodySchema = z
  .object({
    lane: taskLanePatchSchema.optional(),
    state: z.enum(LANE_STATE_NAMES).nullable().optional(),
  })
  .strict();

// Compile-time drift guards against the engine types.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type _FeedEventInSync = Expect<MutuallyAssignable<z.infer<typeof taskFeedEventSchema>, TaskFeedEvent>>;
type _FeedResultInSync = Expect<MutuallyAssignable<z.infer<typeof taskFeedResultSchema>, TaskFeedResult>>;
type _LaneInSync = Expect<MutuallyAssignable<z.infer<typeof taskLaneSchema>, TaskLane>>;
type _LanePatchInSync = Expect<MutuallyAssignable<z.output<typeof taskLanePatchSchema>, TaskLanePatch>>;
