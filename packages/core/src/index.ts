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

export { Vault, MergeConflictError, gitStoreRequired, isNodePath } from "./vault.js";
export type { DecisionNudge, NodeAt, TaskDecisionFields } from "./vault.js";
export { inspectVaultFiles } from "./files.js";
export type { VaultFile } from "./files.js";
export { migrateVault } from "./migrate.js";
export type { MigrateOptions, MigrateResult } from "./migrate.js";
export { GitRepo, enclosingRepo, findGitDirs, initRepo, inspectGitDir } from "./git/repo.js";
export type { GitDirState } from "./git/repo.js";
export { FsObjectStore, blobSha } from "./git/fs-objects.js";
export { FsRefStore, acquireLock, lockTimeoutMessage } from "./git/fs-refs.js";
export { parseIndex, serializeIndex } from "./git/index-file.js";
export type { TaskFeedEvent, TaskFeedOptions, TaskFeedResult, TaskLanePatch, LaneState, MergeConflict } from "@brainz/engine";
export {
  ONBOARDING_NOTICE,
  ONBOARDING_NUDGE,
  ONBOARDING_SUMMARY_ID,
  onboardingPlaybook,
  checkCompletion,
  computeCoverage,
  coverageReport,
  normalizeDay,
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
  compareTasks,
  isDoneTask,
  isClaimFresh,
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
  CompletionCheck,
  Coverage,
  CoverageConcept,
  CoverageReport,
  SyncPlaybookOptions,
} from "@brainz/engine";
export { TypeSchemaError } from "@brainz/engine";
export type { FieldsRefusal, SchemaViolation, TypeSchema } from "@brainz/engine";
