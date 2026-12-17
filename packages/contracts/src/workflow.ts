/**
 * Task workflow wire shapes (SPEC.md "Task workflows"): the vault's workflow
 * config (`taskWorkflow` in brainz.config.json; cloud GET/PUT
 * /api/vaults/:id/task-workflow), the `transition_task` tool and
 * `POST /api/vaults/:id/tasks/:taskId/transition`. Mirrors engine's
 * `TaskWorkflow` / `WorkflowState` / `FieldError` (drift-guarded below).
 */
import { z } from "zod";
import type { FieldError, TaskWorkflow, WorkflowState } from "@brainz/engine";
import { taskStatusSchema } from "./domain.js";

export const workflowStateSchema = z
  .object({
    /** Lowercase letters, digits, `_` or `-` (1-48 chars), unique in the workflow. */
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
    label: z.string().max(60).optional(),
    /** The core lifecycle bucket this state counts as: orchestration, burndown and hide-done read it. */
    bucket: taskStatusSchema,
  })
  .strict();

/**
 * A vault's task workflow: its states in board-column order, and the moves
 * allowed from each (absent = any state to any other). Every bucket needs at
 * least one state; the first state of a bucket is where take_task,
 * complete_task and a reopen put a task.
 */
export const taskWorkflowSchema = z
  .object({
    states: z.array(workflowStateSchema).min(1).max(30),
    transitions: z.record(z.string(), z.array(z.string())).optional(),
  })
  .strict();
export type TaskWorkflowWire = z.infer<typeof taskWorkflowSchema>;

/** One field-level problem (shared with the typed-field validator). */
export const fieldErrorSchema = z
  .object({
    path: z.string(),
    keyword: z.string(),
    message: z.string(),
  })
  .strict();

/** A refused write's details, next to `error`: REST 400 body / MCP isError JSON. */
export const fieldErrorsResponseSchema = z
  .object({
    error: z.string(),
    fieldErrors: z.array(fieldErrorSchema),
  })
  .strict();

/** GET/PUT /api/vaults/:id/task-workflow response; PUT body is {@link taskWorkflowSchema}. */
export const taskWorkflowResponseSchema = z
  .object({
    workflow: taskWorkflowSchema,
    /** True while the vault uses the built-in open/taken/done workflow. */
    isDefault: z.boolean(),
  })
  .strict();

const transitionTo = z.string().min(1).describe("The workflow state to move the task to.");
const transitionNote = z
  .string()
  .max(2000)
  .optional()
  .describe("Why: recorded on the transition event with who moved it and when.");

/** `transition_task` MCP tool input. */
export const transitionTaskInputSchema = z.object({
  id: z.string().describe("Task id."),
  to: transitionTo,
  note: transitionNote,
  by: z
    .string()
    .optional()
    .describe("Who is moving it (agent/orchestrator label). Defaults to the connection's identity."),
});

/** POST /api/vaults/:id/tasks/:taskId/transition body. */
export const transitionTaskBodySchema = z
  .object({
    to: z.string().min(1),
    note: z.string().max(2000).optional(),
    by: z.string().optional(),
  })
  .strict();

/**
 * A refused transition: the MCP `isError` text is `Error: <error>` followed
 * by this object as JSON; REST answers 409 with it as the body.
 */
export const transitionRefusalSchema = z
  .object({
    error: z.string(),
    from: z.string(),
    to: z.string(),
    /** The states the task may move to from `from`. */
    allowed: z.array(z.string()),
  })
  .strict();

// Compile-time drift guards against the engine types.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type _StateInSync = Expect<MutuallyAssignable<z.infer<typeof workflowStateSchema>, WorkflowState>>;
type _WorkflowInSync = Expect<MutuallyAssignable<z.infer<typeof taskWorkflowSchema>, TaskWorkflow>>;
type _FieldErrorInSync = Expect<MutuallyAssignable<z.infer<typeof fieldErrorSchema>, FieldError>>;
