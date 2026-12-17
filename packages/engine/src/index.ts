export type {
  ConceptType,
  AnyConceptType,
  ConceptStatus,
  TaskStatus,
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
  TaskLane,
} from "./types.js";

export { slugify } from "./slugify.js";

export {
  CANONICAL_KEY_ORDER,
  canonicalFrontmatter,
  canonicalNote,
  extractWikiLinks,
  normalizeDay,
  normalizeEstimate,
  parseNote,
  readFrontmatter,
  serializeNote,
} from "./note.js";
export type { NoteMeta, ParsedNote, ParseNoteOptions } from "./note.js";

export { cosineSim, packVector, rrfFuse, unpackVector } from "./search.js";
export type { FusedResult } from "./search.js";

export { bfsRelated } from "./graph.js";

export { assembleContext } from "./context.js";
export type { AssembleContextOptions, ContextSource } from "./context.js";

export {
  ONBOARDING_NOTICE,
  ONBOARDING_NUDGE,
  ONBOARDING_SUMMARY_ID,
  onboardingPlaybook,
  computeCoverage,
} from "./onboard.js";
export type { OnboardingPlaybookOptions, Coverage, CoverageConcept } from "./onboard.js";

export {
  SYNC_STALENESS_DAYS,
  SYNC_STALENESS_MS,
  SYNC_STALENESS_NOTICE,
  SYNC_STALENESS_NUDGE,
  isSyncStale,
  syncPlaybook,
} from "./sync.js";
export type { SyncPlaybookOptions } from "./sync.js";

export { TASK_COMPLETE_NOTICE, TASK_COMPLETE_REMINDER, createTaskRelations, isDoneTask, showsDone } from "./tasks.js";
export type { CreateTaskLinks } from "./tasks.js";

export {
  DEFAULT_LINK_SUGGEST_SETTINGS,
  LINK_BODY_HEAD,
  MAX_SUGGESTIONS,
  MIN_SUGGESTION_SCORE,
  ORPHAN_EXEMPT_IDS,
  ORPHAN_LIST_LIMIT,
  TASK_LINK_TARGET_TYPES,
  findOrphans,
  findOrphansFromEdges,
  isLinkTargetType,
  isOrphanExempt,
  linkTokens,
  checkOrphanWrite,
  linkTargetsOf,
  normalizeRelations,
  orphanConflict,
  orphanConflictMessage,
  memoryOrphanView,
  namesId,
  orphanAttachReport,
  orphanWarning,
  pickAutoLink,
  planOrphanAttach,
  proposedRelation,
  rankLinkSuggestions,
  scoreLink,
} from "./orphans.js";
export type {
  LinkCandidate,
  LinkSubject,
  LinkSuggestSettings,
  LinkSuggestion,
  OrphanAttachLink,
  OrphanAttachPlan,
  OrphanAttachReport,
  OrphanConflict,
  OrphanGuardResult,
  OrphanGuardView,
  OrphanGuardWrite,
  OrphanScanConcept,
  SuggestedRelation,
} from "./orphans.js";

export {
  DEFAULT_TASK_GUARD_SETTINGS,
  TASK_GUARD_BODY_HEAD,
  TASK_GUARD_BOUNDS,
  alsoReportedSection,
  createTaskResultFields,
  existsConflict,
  findSimilarTasks,
  firstFreeTaskId,
  mergeRelations,
  normalizeTaskGuardSettings,
  patchTaskGuardSettings,
  planDuplicateReport,
  runCreateTask,
  suggestTaskLinks,
  createSerialQueue,
  taskGuardQuery,
  taskIdCandidate,
  taskSimilarity,
} from "./task-guard.js";
export type {
  CreateTaskConflict,
  CreateTaskOutcome,
  CreateTaskRequest,
  DuplicateMergeWrite,
  TaskCreateFields,
  TaskGuardCandidate,
  TaskGuardHost,
  TaskGuardRecord,
  TaskGuardSettings,
} from "./task-guard.js";

export {
  BURNDOWN_DEFAULT_STALE_HOURS,
  BURNDOWN_METRICS,
  BurndownInputError,
  MEMBERSHIP_RELATIONS,
  TASK_EVENT_KINDS,
  UnknownScopeError,
  backfillTaskEvents,
  computeBurndown,
  diffTaskEvents,
  missingTaskHistory,
  nearestContainer,
  scopeClosure,
  sortTaskEvents,
  taskSnapshot,
} from "./burndown.js";
export type {
  BurndownBucket,
  BurndownConcept,
  BurndownInput,
  BurndownMetric,
  BurndownOptions,
  BurndownResult,
  BurndownStats,
  BurndownUnit,
  TaskEvent,
  TaskEventKind,
  TaskSnapshot,
} from "./burndown.js";

export {
  DECISION_CHANGES,
  DECISION_EDIT_FIELDS,
  DECISION_TYPES,
  LANE_STATES,
  LANE_STATE_TAGS,
  TASK_EDIT_FIELDS,
  TASK_FEED_DEFAULT_LIMIT,
  TASK_FEED_EXTRA_KINDS,
  TASK_FEED_KINDS,
  TASK_FEED_MAX_LIMIT,
  TASK_FEED_MAX_SCAN,
  TASK_CLAIM_TTL_MS,
  applyLanePatch,
  claimHeartbeat,
  isClaimFresh,
  isClaimStale,
  decodeFeedCursor,
  diffFeedEvents,
  encodeFeedCursor,
  feedLimit,
  feedEditedFields,
  feedLineCheck,
  feedSnapshot,
  isLifecycleEvent,
  isTaskFeedKind,
  laneStateOf,
  laneStateTags,
  normalizeLane,
  scopeAncestors,
  selectFeedPage,
  taskFeedFilter,
} from "./task-feed.js";
export type {
  DecisionChange,
  DecisionEditField,
  FeedConcept,
  FeedCursor,
  FeedEntry,
  FeedSnapshot,
  LaneState,
  TaskEditField,
  TaskFeedEvent,
  TaskFeedFilter,
  TaskFeedKind,
  TaskFeedOptions,
  TaskFeedResult,
  TaskLanePatch,
} from "./task-feed.js";

export {
  DEFAULT_MCP_SERVER_NAME,
  SESSION_BLOCK_END,
  SESSION_BLOCK_START,
  SESSION_HOOK_CLIENTS,
  SESSION_PRIMER_PATH,
  claudeCodeSessionHook,
  serverInstructions,
  sessionHookPlaybook,
  sessionInstructions,
} from "./session.js";
export type {
  SessionHookClient,
  SessionHookPlaybookOptions,
  ServerInstructionsOptions,
  SessionInstructionsOptions,
} from "./session.js";

export {
  DREAM_DEFAULTS,
  DREAM_DEFAULT_CADENCE_HOURS,
  DREAM_LLM_PROVIDERS,
  DREAM_MODEL_RE,
  DREAM_MODES,
  DREAM_SETTINGS_BOUNDS,
  DREAM_SETTINGS_DEFAULTS,
  DREAM_MAX_CADENCE_HOURS,
  DREAM_MIN_CADENCE_HOURS,
  DREAM_PROMOTABLE_TYPES,
  DREAM_PROTECTED_IDS,
  DREAM_REM_SYSTEM,
  advanceSweep,
  clampCadenceHours,
  decideEntry,
  diaryEntry,
  dreamId,
  dreamOptionsFromSettings,
  extractOutcome,
  isEmptySweep,
  hasAttachProposals,
  markSkippedDeletes,
  lexicalSimilarity,
  nextDreamDue,
  normalizeDreamSettings,
  parseRemResponse,
  patchDreamSettings,
  mergeDreamConcept,
  planDeep,
  remChunkPrompt,
  renderDiaryEntry,
  selectProposals,
  startSweep,
} from "./dream.js";
export type {
  ContradictionProposal,
  DreamAppliedChange,
  DreamChangeKind,
  DreamConcept,
  DreamDiaryEntry,
  DreamEntryStatus,
  DreamLlm,
  DreamLlmProvider,
  DreamMode,
  DreamOp,
  DreamOptions,
  DreamPhase,
  DreamPhaseToggles,
  DreamProposal,
  DreamPlan,
  DreamRejectReason,
  DreamSettings,
  DreamSettingsPatch,
  DreamSnapshot,
  DreamSweepState,
  DreamTrigger,
  DuplicateCandidate,
  LinkProposal,
  MergeProposal,
  OutcomeCandidate,
  PromoteProposal,
  RemProposals,
} from "./dream.js";

export {
  ACCESSOR_MAX_LENGTH,
  ACCESS_TABLE_SQL,
  ACCESS_THROTTLE_MS,
  ACCESS_UPSERT_SQL,
  AccessThrottle,
  DEFAULT_ACCESSOR,
  NOT_ACCESSED_DAY_OPTIONS,
  NotAccessedSinceError,
  accessIds,
  accessUpsertParams,
  isNotAccessedSince,
  normalizeAccessor,
  notAccessedCutoff,
  parseNotAccessedSince,
} from "./access.js";
export type { ConceptAccess } from "./access.js";

export { validateGraph } from "./validate.js";
export type { GraphIssue, GraphValidation } from "./validate.js";

export * from "./git/index.js";

export {
  DECISION_ACK_TABLE_SQL,
  DECISION_FLOW_CONTEXT_TASKS,
  DECISION_FLOW_MAX,
  DECISION_FLOW_MAX_HOPS,
  DECISION_OUTCOME_RE,
  DecisionGraph,
  SCOPE_SUGGESTION_TYPES,
  capDecisions,
  decisionScopeLinks,
  decisionsMark,
  decisionsSection,
  fanOutDecisionEvents,
  fitDecisionsSections,
  inheritedDecisions,
  isDecisionType,
  latestDeliveries,
  liveTasksInScope,
  markNewDecisions,
  outcomeDecisionWarning,
  taskScopeSuggestions,
  unlinkedDecisionWarning,
  withDecisionsSection,
} from "./decisions.js";
export type {
  DecisionFlow,
  DecisionFlowConcept,
  InheritedDecision,
  ScopeLinkState,
  ScopeSuggestion,
} from "./decisions.js";
