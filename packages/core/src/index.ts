export type {
  ConceptType,
  ConceptStatus,
  ConceptMeta,
  Concept,
  Edge,
  SearchOptions,
  SearchHit,
  RelatedOptions,
  RelatedNode,
  ContextOptions,
  ContextBundle,
  UpsertInput,
  VaultStats,
} from "@brainz/engine";

export { Vault } from "./vault.js";
export type { DecisionNudge, TaskDecisionFields } from "./vault.js";
export {
  ONBOARDING_NOTICE,
  ONBOARDING_NUDGE,
  ONBOARDING_SUMMARY_ID,
  onboardingPlaybook,
  computeCoverage,
  slugify,
  SYNC_STALENESS_DAYS,
  SYNC_STALENESS_MS,
  SYNC_STALENESS_NOTICE,
  SYNC_STALENESS_NUDGE,
  isSyncStale,
  syncPlaybook,
  TASK_COMPLETE_NOTICE,
  TASK_COMPLETE_REMINDER,
  createTaskRelations,
  createTaskResultFields,
  isDoneTask,
  showsDone,
  findOrphans,
  findOrphansFromEdges,
  planOrphanAttach,
  DEFAULT_MCP_SERVER_NAME,
  SESSION_BLOCK_END,
  SESSION_BLOCK_START,
  SESSION_HOOK_CLIENTS,
  SESSION_PRIMER_PATH,
  claudeCodeSessionHook,
  sessionHookPlaybook,
  sessionInstructions,
  DREAM_DEFAULTS,
  DREAM_DEFAULT_CADENCE_HOURS,
  renderDiaryEntry,
} from "@brainz/engine";
export type { DreamDiaryEntry, DreamLlm, DreamOptions, DreamTrigger } from "@brainz/engine";
export type { LocalDreamOp, LocalDreamRecord } from "./dream.js";
export { UnknownScopeError, BurndownInputError } from "@brainz/engine";
export {
  DEFAULT_TASK_WORKFLOW,
  TaskFieldsError,
  TransitionError,
  WorkflowConfigError,
  effectiveTaskState,
  parseWorkflow,
} from "@brainz/engine";
export type { FieldError, TaskRef, TaskWorkflow, WorkflowState } from "@brainz/engine";
export {
  DECISION_FLOW_CONTEXT_TASKS,
  DecisionGraph,
  decisionsMark,
  decisionsSection,
  fitDecisionsSections,
  withDecisionsSection,
} from "@brainz/engine";
export type { InheritedDecision, ScopeSuggestion } from "@brainz/engine";
export type { LinkSuggestion, OrphanAttachPlan } from "@brainz/engine";
export type { BurndownOptions, BurndownResult, TaskEvent } from "@brainz/engine";
export type {
  SessionHookClient,
  SessionHookPlaybookOptions,
  SessionInstructionsOptions,
} from "@brainz/engine";
export type {
  OnboardingPlaybookOptions,
  Coverage,
  CoverageConcept,
  SyncPlaybookOptions,
} from "@brainz/engine";
