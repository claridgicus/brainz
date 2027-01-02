/**
 * Typed client over a vault's Durable Object stub (fetch router — see
 * vault-do.ts for why fetch instead of RPC). This is the ONLY way Worker
 * code talks to vault content.
 */
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import type {
  AnswerDecisionInput,
  AskDecisionInput,
  DecisionRequestView,
  ListDecisionsInput,
  BurndownOptions,
  BurndownResult,
  CreateTaskOutcome,
  CreateTaskRequest,
  OrphanAttachReport,
  TaskGuardSettings,
  DreamDiaryEntry,
  DreamSettingsPatch,
  LaneState,
  TaskFeedOptions,
  TaskFeedResult,
  TaskLanePatch,
  TaskStatus,
  TaskWorkflow,
  UpsertInput,
} from "@brainz/engine";
import type {
  ContextArgs,
  DecisionNudge,
  TaskDecisionFields,
  ListArgs,
  DreamApplyResult,
  DreamRevertResult,
  DreamRunResult,
  DreamStatusResult,
  RelatedArgs,
  SearchArgs,
  WireConcept,
  WireHit,
  WireNeighbor,
  WireRelated,
} from "./vault-do";
import { LIVE_ACTOR_HEADER, VAULT_ID_HEADER } from "./do-helpers";
import type {
  AnswerDecisionOutput,
  AskDecisionOutput,
  GetDecisionOutput,
  ListDecisionsOutput,
  ConceptTypeCreateRequest,
  ConceptTypeEntry,
  ConceptTypeUpdateRequest,
  GraphPayload,
  TypeSchemaViolations,
  ToolConceptMeta,
} from "@brainz/contracts";

export class VaultDoError extends Error {
  status: number;
  /**
   * A typed refusal's details beside `error` (SPEC.md "Task workflows"):
   * `fieldErrors`, or a refused transition's `from` / `to` / `allowed`.
   */
  details?: Record<string, unknown>;
  constructor(message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    if (details && Object.keys(details).length > 0) this.details = details;
  }
}

export interface VaultStatsResult {
  concepts: number;
  edges: number;
  products: string[];
  tags: string[];
  byType: Record<string, number>;
  onboarded: boolean;
  openTasks: number;
  /** Concepts linked to nothing and their ids (capped). */
  orphans: number;
  orphanIds: string[];
  embeddings: "ready" | "unavailable" | "rate-limited";
  keywordIndex: "fts5" | "like";
  /** Start of the last completed dream sweep (null if never). */
  lastDreamAt?: string | null;
}

export interface TakeTaskResult {
  task: ToolConceptMeta & { createdAt?: string; updatedAt?: string };
  body: string;
  context: {
    markdown: string;
    included: string[];
    truncated: boolean;
    approxTokens: number;
  };
}

/** take_task also carries the task's inherited decisions (SPEC.md "Decision flow"). */
export type TakeTaskWithDecisions = TakeTaskResult & TaskDecisionFields;

export interface CompleteTaskResult extends DecisionNudge {
  task: ToolConceptMeta & { createdAt?: string; updatedAt?: string };
  reminder: string;
}

export interface VaultClient {
  /** Refused (VaultDoError 409, conflict JSON in the message) when it would raise the orphan count. */
  /**
   * `lifecycle`: an internal state write that keeps typed fields and skips the type's schema.
   * `actor`: the authenticated caller (`user:<id>` / `key:<id>`), as on every task write below:
   * set by the route or MCP server, never from a request, recorded on the `transition` event.
   */
  upsertConcept(input: UpsertInput, opts?: { lifecycle?: boolean; actor?: string }): Promise<{ concept: WireConcept; autoLinked?: { id: string; relation: string } } & DecisionNudge>;
  /** Refused (VaultDoError 409) when it would orphan a neighbour, unless `reparentTo`. */
  deleteConcept(id: string, opts?: { reparentTo?: string }): Promise<{ ok: true; deleted: boolean; reparented?: string[] }>;
  /** With `accessedBy` the read is recorded as an access (SPEC.md "Last accessed"). */
  getConcept(
    id: string,
    opts?: { accessedBy?: string; decisions?: boolean },
  ): Promise<{ concept: (WireConcept & { neighbors: WireNeighbor[] } & Partial<TaskDecisionFields>) | null }>;
  list(filter?: ListArgs): Promise<{
    count: number;
    concepts: ToolConceptMeta[];
  }>;
  listTasks(filter?: { taskStatus?: TaskStatus; state?: string; domain?: string; includeDone?: boolean }): Promise<{
    count: number;
    /** The vault's task workflow (always sent by the VaultDO). */
    workflow?: TaskWorkflow;
    tasks: (ToolConceptMeta & {
      createdAt?: string;
      updatedAt?: string;
      staleClaim?: boolean;
      decisionCount?: number;
      newDecisionCount?: number;
    })[];
  }>;
  takeTask(args?: { id?: string; takenBy?: string; actor?: string }): Promise<TakeTaskWithDecisions>;
  completeTask(args: { id: string; outcome: string; actor?: string }): Promise<CompleteTaskResult>;
  reopenTask(args: { id: string; actor?: string }): Promise<{
    task: ToolConceptMeta & { createdAt?: string; updatedAt?: string };
  }>;
  /** create_task through the guard; a refusal resolves (ok: false), it does not throw. */
  createTask(req: CreateTaskRequest, opts?: { actor?: string }): Promise<CreateTaskOutcome<WireConcept>>;
  taskGuard(): Promise<TaskGuardSettings>;
  /** Task workflows (SPEC.md "Task workflows"). A refused move ⇒ 409 with details {from, to, allowed}. */
  transitionTask(args: { id: string; to: string; note?: string; by?: string; actor?: string }): Promise<{
    task: WireConcept;
    from: string;
    to: string;
  }>;
  taskWorkflow(): Promise<{ workflow: TaskWorkflow; isDefault: boolean }>;
  /** null resets to the default; an invalid workflow ⇒ 400 with details {fieldErrors}. */
  configureTaskWorkflow(workflow: unknown): Promise<{ workflow: TaskWorkflow; isDefault: boolean }>;
  configureTaskGuard(patch: Partial<TaskGuardSettings>): Promise<TaskGuardSettings>;
  /** Server-side only: create a system concept if missing, past the orphan guard (logged). */
  ensureSystemConcept(input: { id: string; title: string; type: string; body: string }): Promise<{ created: boolean }>;
  /** The one-off orphan backfill (dryRun writes nothing). */
  attachOrphans(args: { dryRun?: boolean }): Promise<OrphanAttachReport>;
  setMembership(args: {
    id: string;
    relation?: "part_of" | "realizes" | "any";
    type: string;
    target: string | null;
  }): Promise<{ concept: WireConcept }>;
  search(args: SearchArgs): Promise<{ hits: WireHit[] }>;
  related(args: RelatedArgs): Promise<{ id: string; related: WireRelated[] }>;
  /** Done tasks are left out unless includeDone. */
  graph(opts?: { includeDone?: boolean }): Promise<GraphPayload>;
  listTypes(): Promise<{ types: ConceptTypeEntry[] }>;
  createType(
    input: ConceptTypeCreateRequest,
  ): Promise<{ type: ConceptTypeEntry; violations?: TypeSchemaViolations }>;
  updateType(
    key: string,
    patch: ConceptTypeUpdateRequest,
  ): Promise<{ type: ConceptTypeEntry; violations?: TypeSchemaViolations }>;
  /** The concepts of a type that fail its current schema; unknown type ⇒ 404. */
  typeViolations(key: string): Promise<TypeSchemaViolations>;
  deleteType(key: string): Promise<{ ok: true; deleted: boolean }>;
  context(args: ContextArgs): Promise<{
    markdown: string;
    included: ToolConceptMeta[];
    truncated: boolean;
    approxTokens: number;
  }>;
  stats(): Promise<VaultStatsResult>;
  burndown(opts?: BurndownOptions): Promise<BurndownResult>;
  /** Task event feed (SPEC.md "Task event feed"); unknown epic ⇒ VaultDoError 404. */
  taskFeed(opts?: TaskFeedOptions): Promise<TaskFeedResult>;
  /** set_lane / clear_lane (SPEC.md "Orchestration protocol"); unknown id ⇒ 404, not a task ⇒ 400. */
  setLane(args: { id: string; lane?: TaskLanePatch; state?: LaneState | null }): Promise<{ task: WireConcept }>;
  clearLane(args: { id: string }): Promise<{ task: WireConcept }>;
  /** A task's inherited decisions (SPEC.md "Decision flow"); unknown id ⇒ 404, not a task ⇒ 400. */
  taskDecisions(args: { id: string }): Promise<{ task: string } & TaskDecisionFields>;
  /** ack_decisions; unknown id ⇒ 404, not a task ⇒ 400. */
  ackDecisions(args: { id: string; by?: string }): Promise<{ task: string; ackedAt: string; acked: string[] }>;
  /** Decision requests (SPEC.md "Decision requests"); a refusal is a 400 / 404 / 409 with `code`. */
  askDecision(args: AskDecisionInput): Promise<AskDecisionOutput>;
  getDecision(args: { id: string }): Promise<GetDecisionOutput>;
  listDecisions(args?: ListDecisionsInput): Promise<ListDecisionsOutput>;
  /** Pending requests for one person's inbox; `hidden`: the ids they put off or hold, listed apart. */
  inboxDecisions(hidden: string[]): Promise<{ total: number; waiting: DecisionRequestView[]; hidden: DecisionRequestView[] }>;
  /** `actor`: the authenticated caller, recorded on the `decision_answered` event. */
  answerDecision(args: AnswerDecisionInput & { actor?: string }): Promise<AnswerDecisionOutput>;
  onboarding(): Promise<{ onboardedAt: string | null }>;
  setOnboardedAt(onboardedAt: string): Promise<{ ok: true; onboardedAt: string }>;
  syncState(): Promise<{ lastSyncedAt: string | null }>;
  setLastSyncedAt(lastSyncedAt: string): Promise<{ ok: true; lastSyncedAt: string }>;
  link(args: { from: string; to: string; relation?: string }): Promise<{
    ok: true;
    from: string;
    to: string;
    relation: string;
  }>;
  destroy(): Promise<{ ok: true }>;
  dreamStatus(): Promise<DreamStatusResult>;
  dreamRun(): Promise<DreamRunResult>;
  dreamDiary(limit?: number): Promise<{ count: number; entries: DreamDiaryEntry[] }>;
  /** `actor` (here and on dreamApply): the authenticated caller, as on every task write above. */
  dreamRevert(id: string, opts?: { actor?: string }): Promise<DreamRevertResult>;
  dreamConfigure(patch: DreamSettingsPatch): Promise<DreamStatusResult>;
  dreamApply(id: string, proposals?: number[], opts?: { actor?: string }): Promise<DreamApplyResult>;
}

/** Open the vault's "pending requests changed" socket for `actor` (see VaultDO `#openLive`). */
export async function openLiveSocket(ns: DurableObjectNamespace, vaultId: string, actor: string): Promise<Response> {
  const res = await ns.get(ns.idFromName(vaultId)).fetch("https://vault-do/live", {
    headers: { upgrade: "websocket", [VAULT_ID_HEADER]: vaultId, [LIVE_ACTOR_HEADER]: actor },
  });
  return res as unknown as Response;
}

/** Get the typed client for a vault's DO. `vaultId` is the DO name. */
export function vaultClient(ns: DurableObjectNamespace, vaultId: string): VaultClient {
  const stub = ns.get(ns.idFromName(vaultId));

  async function call<T>(method: string, args: unknown = {}): Promise<T> {
    const res = await stub.fetch(`https://vault-do/${method}`, {
      method: "POST",
      // The DO records its vault id so dream spend can be billed to the owner.
      headers: { "content-type": "application/json", [VAULT_ID_HEADER]: vaultId },
      body: JSON.stringify(args ?? {}),
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) {
      const { error, ...details } = (data ?? {}) as { error?: string } & Record<string, unknown>;
      throw new VaultDoError(error ?? `VaultDO ${method} failed`, res.status, details);
    }
    return data;
  }

  return {
    upsertConcept: (input, opts) =>
      call("upsertConcept", {
        ...input,
        ...(opts?.lifecycle ? { lifecycle: true } : {}),
        ...(opts?.actor ? { actor: opts.actor } : {}),
      }),
    deleteConcept: (id, opts = {}) => call("deleteConcept", { id, ...opts }),
    getConcept: (id, opts = {}) => call("getConcept", { id, ...opts }),
    list: (filter = {}) => call("list", filter),
    listTasks: (filter = {}) => call("listTasks", filter),
    takeTask: (args = {}) => call("takeTask", args),
    completeTask: (args) => call("completeTask", args),
    reopenTask: (args) => call("reopenTask", args),
    createTask: (req, opts) => call("createTask", { ...req, ...(opts?.actor ? { actor: opts.actor } : {}) }),
    taskGuard: () => call("taskGuard"),
    transitionTask: (args) => call("transitionTask", args),
    taskWorkflow: () => call("taskWorkflow"),
    configureTaskWorkflow: (workflow) => call("configureTaskWorkflow", { workflow }),
    configureTaskGuard: (patch) => call("configureTaskGuard", patch),
    attachOrphans: (args) => call("attachOrphans", args),
    ensureSystemConcept: (input) => call("ensureSystemConcept", input),
    setMembership: (args) => call("setMembership", args),
    search: (args) => call("search", args),
    related: (args) => call("related", args),
    graph: (opts = {}) => call("graph", opts),
    listTypes: () => call("listTypes"),
    typeViolations: (key) => call("typeViolations", { key }),
    createType: (input) => call("createType", input),
    updateType: (key, patch) => call("updateType", { ...patch, key }),
    deleteType: (key) => call("deleteType", { key }),
    context: (args) => call("context", args),
    stats: () => call("stats"),
    burndown: (opts = {}) => call("burndown", opts),
    taskFeed: (opts = {}) => call("taskFeed", opts),
    setLane: (args) => call("setLane", args),
    clearLane: (args) => call("clearLane", args),
    taskDecisions: (args) => call("taskDecisions", args),
    ackDecisions: (args) => call("ackDecisions", args),
    askDecision: (args) => call("askDecision", args),
    getDecision: (args) => call("getDecision", args),
    listDecisions: (args = {}) => call("listDecisions", args),
    inboxDecisions: (hidden) => call("inboxDecisions", { hidden }),
    answerDecision: (args) => call("answerDecision", args),
    onboarding: () => call("onboarding"),
    setOnboardedAt: (onboardedAt) => call("setOnboardedAt", { onboardedAt }),
    syncState: () => call("syncState"),
    setLastSyncedAt: (lastSyncedAt) => call("setLastSyncedAt", { lastSyncedAt }),
    link: (args) => call("link", args),
    destroy: () => call("destroy"),
    dreamStatus: () => call("dreamStatus"),
    dreamRun: () => call("dreamRun"),
    dreamDiary: (limit) => call("dreamDiary", limit === undefined ? {} : { limit }),
    dreamRevert: (id, opts) => call("dreamRevert", { id, ...(opts?.actor ? { actor: opts.actor } : {}) }),
    dreamConfigure: (patch) => call("dreamConfigure", patch),
    dreamApply: (id, proposals, opts) =>
      call("dreamApply", {
        id,
        ...(proposals === undefined ? {} : { proposals }),
        ...(opts?.actor ? { actor: opts.actor } : {}),
      }),
  };
}

/** The orphan guard's notes on an upsert result, for a REST response (only the ones present). */
export function guardNotes(n: {
  autoLinked?: { id: string; relation: string };
  warning?: string;
  suggestedLinks?: unknown[];
  suggestedScopes?: unknown[];
}): Record<string, unknown> {
  return {
    ...(n.autoLinked ? { autoLinked: n.autoLinked } : {}),
    ...(n.warning !== undefined ? { warning: n.warning } : {}),
    ...(n.suggestedLinks ? { suggestedLinks: n.suggestedLinks } : {}),
    ...(n.suggestedScopes ? { suggestedScopes: n.suggestedScopes } : {}),
  };
}
