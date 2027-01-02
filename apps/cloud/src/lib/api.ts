/**
 * Typed fetch client over the REST API (src/routes/api/**). Every response is
 * parsed with its `@brainz/contracts` schema, so the UI can never silently
 * drift from the wire contract. Works both in the browser and in SvelteKit
 * `load` functions (pass the event's `fetch` so SSR forwards cookies).
 */
import type { z } from "zod";
import {
  serviceKeyCreateResponseSchema,
  serviceKeyEventListResponseSchema,
  serviceKeyListResponseSchema,
  type ServiceKey,
  type ServiceKeyEvent,
  type ServiceKeyScope,
  accountDreamingSchema,
  answerDecisionOutputSchema,
  getDecisionOutputSchema,
  inboxCountSchema,
  inboxResponseSchema,
  pushDevicesResponseSchema,
  type DecisionRequestWire,
  type GetDecisionOutput,
  type InboxResponse,
  type PushDevicesResponse,
  type PushSubscribeRequest,
  connectedAppsResponseSchema,
  prefResponseSchema,
  prefsResponseSchema,
  apiConceptSchema,
  conceptUpsertResponseSchema,
  burndownResponseSchema,
  type BurndownResultWire,
  type TaskCreateResponse,
  apiErrorSchema,
  apiKeyCreateResponseSchema,
  apiKeyListResponseSchema,
  conceptListResponseSchema,
  conceptTypeListSchema,
  conceptTypeWriteResponseSchema,
  dreamApplyOutputSchema,
  graphResponseSchema,
  searchResponseSchema,
  statsResponseSchema,
  taskListResponseSchema,
  taskCreateResponseSchema,
  taskMoveResponseSchema,
  taskDecisionsResponseSchema,
  ackDecisionsOutputSchema,
  type TaskDecisionsResponse,
  type AckDecisionsOutput,
  taskEventsResponseSchema,
  type TaskFeedResultWire,
  inviteCreateResponseSchema,
  inviteListResponseSchema,
  publicEnableResponseSchema,
  publicStatusSchema,
  vaultDreamingSchema,
  vaultListResponseSchema,
  memberListResponseSchema,
  vaultMemberSchema,
  vaultSchema,
  type AccountDreaming,
  type ConnectedApp,
  type ApiConcept,
  type ConceptUpsertResponse,
  type ApiKey,
  type ConceptTypeCreateRequest,
  type ConceptTypeEntry,
  type ConceptTypeWriteResponse,
  type ConceptTypeUpdateRequest,
  type DreamSettingsPatchWire,
  type GraphPayload,
  type LlmKeyPutRequest,
  type PublicEnableResponse,
  type PublicStatus,
  type TaskMeta,
  type TaskMoveRequest,
  type TaskWorkflowWire,
  type Vault,
  type VaultInvite,
  type VaultMember,
  type VaultRole,
} from "@brainz/contracts";
import { slugify } from "@brainz/engine";

export type Fetch = typeof globalThis.fetch;

export class ApiError extends Error {
  status: number;
  /** The structured refusal some 409s carry after the error line (e.g. the orphan guard's conflict JSON). */
  detail?: unknown;
  constructor(message: string, status: number) {
    // "<error line>\n<conflict JSON>": show the line, keep the JSON as `detail`.
    const nl = message.indexOf("\n");
    super(nl >= 0 ? message.slice(0, nl) : message);
    if (nl >= 0) {
      try {
        this.detail = JSON.parse(message.slice(nl + 1));
      } catch {
        /* not JSON: the line alone is the message */
      }
    }
    this.name = "ApiError";
    this.status = status;
  }
}

export interface UpsertConceptBody {
  id?: string;
  title: string;
  body: string;
  /** A concept-type registry key (built-in or custom). An unknown/removed type
   * falls back to "concept" server-side (registry-based validation, Wave TR). */
  type?: string;
  status?: "active" | "draft" | "deprecated";
  product?: string;
  tags?: string[];
  codeAreas?: string[];
  taskStatus?: "open" | "taken" | "done";
  /** Iterations/milestones: start / end (target) day YYYY-MM-DD; null clears. */
  startDate?: string | null;
  endDate?: string | null;
  /** Tasks: story points; null clears. */
  estimate?: number | null;
  relations?: Record<string, string[]>;
}

/** GET .../burndown query (see SPEC.md "Burndown"). */
export interface BurndownQuery {
  scope?: string;
  from?: string;
  to?: string;
  bucket?: "day" | "week";
  unit?: "tasks" | "points";
  staleAfterHours?: number;
  metrics?: string[];
}

export type Burndown = BurndownResultWire;

export interface CreateTaskBody {
  title: string;
  body: string;
  domain?: string;
  epic?: string;
  realizes?: string[];
  governedBy?: string[];
  codeAreas?: string[];
  tags?: string[];
  /** Fold this report into an existing task (SPEC.md "create_task guard"). */
  duplicateOf?: string;
  reopen?: boolean;
  /** Create despite a conflict (unique id, related_to the candidates). */
  force?: boolean;
}

export interface VaultStats {
  concepts: number;
  edges: number;
  products: string[];
  tags: string[];
  byType: Record<string, number>;
  onboarded: boolean;
  openTasks: number;
  /** Concepts with no edge to or from another existing concept (done tasks count like any concept). */
  orphans: number;
  orphanIds: string[];
  embeddings: "ready" | "unavailable" | "rate-limited";
  /** From the x-brainz-keyword-index response header. */
  keywordIndex: "fts5" | "like";
}

export type Task = TaskMeta;
export type { TaskCreateResponse };

/** POST create/resend invite response: the ONLY place the invite URL appears. */
export type InviteWithUrl = z.infer<typeof inviteCreateResponseSchema>;

export type SearchHit = z.infer<typeof searchResponseSchema>["hits"][number];

/** Parse a response: non-2xx → ApiError with the server's `{error}` message;
 * 2xx bodies must parse with the contract schema. */
async function parse<T>(res: Response, schema: z.ZodType<T>, path: string): Promise<T> {
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* empty / non-JSON body */
  }
  if (!res.ok) {
    const err = apiErrorSchema.safeParse(data);
    throw new ApiError(err.success ? err.data.error : `HTTP ${res.status}`, res.status);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ApiError(`unexpected response shape from ${path}`, res.status);
  }
  return parsed.data;
}

function createRequest(fetchFn: Fetch) {
  return async function request<T>(
    schema: z.ZodType<T>,
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const res = await fetchFn(path, {
      method: init?.method ?? "GET",
      headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parse(res, schema, path);
  };
}

async function expectNoContent(res: Response): Promise<void> {
  if (res.ok) return;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  const err = apiErrorSchema.safeParse(data);
  throw new ApiError(err.success ? err.data.error : `HTTP ${res.status}`, res.status);
}

/** Build the typed client. Pass SvelteKit's `event.fetch` in load functions. */
export function createApi(fetchFn: Fetch) {
  const request = createRequest(fetchFn);
  const enc = encodeURIComponent;

  return {
    // ------------------------------------------------------------- vaults
    async listVaults(): Promise<Vault[]> {
      return (await request(vaultListResponseSchema, "/api/vaults")).vaults;
    },
    createVault(body: { name: string; slug?: string }): Promise<Vault> {
      return request(vaultSchema, "/api/vaults", { method: "POST", body });
    },
    updateVault(vaultId: string, body: { name?: string; slug?: string; website?: string | null }): Promise<Vault> {
      return request(vaultSchema, `/api/vaults/${enc(vaultId)}`, { method: "PATCH", body });
    },
    async deleteVault(vaultId: string): Promise<void> {
      await expectNoContent(await fetchFn(`/api/vaults/${enc(vaultId)}`, { method: "DELETE" }));
    },

    // ----------------------------------------------------------- concepts
    /** Done tasks are left out unless `includeDone` (the burndown needs them). */
    async listConcepts(vaultId: string, opts: { includeDone?: boolean } = {}) {
      const qs = opts.includeDone ? "?includeDone=true" : "";
      return request(conceptListResponseSchema, `/api/vaults/${enc(vaultId)}/concepts${qs}`);
    },
    getConcept(vaultId: string, id: string): Promise<ApiConcept> {
      return request(apiConceptSchema, `/api/vaults/${enc(vaultId)}/concepts/${enc(id)}`);
    },
    upsertConcept(vaultId: string, body: UpsertConceptBody): Promise<ConceptUpsertResponse> {
      return body.id !== undefined
        ? request(conceptUpsertResponseSchema, `/api/vaults/${enc(vaultId)}/concepts/${enc(body.id)}`, {
            method: "PUT",
            body,
          })
        : request(conceptUpsertResponseSchema, `/api/vaults/${enc(vaultId)}/concepts`, {
            method: "POST",
            body,
          });
    },
    /** Atomically replace the concept's container of `type` (server keeps every other link). */
    setMembership(
      vaultId: string,
      id: string,
      body: { type: string; target: string | null; relation?: "part_of" | "realizes" | "any" },
    ): Promise<ApiConcept> {
      return request(
        apiConceptSchema,
        `/api/vaults/${enc(vaultId)}/concepts/${enc(id)}/membership`,
        { method: "POST", body },
      );
    },
    async deleteConcept(vaultId: string, id: string): Promise<void> {
      await expectNoContent(
        await fetchFn(`/api/vaults/${enc(vaultId)}/concepts/${enc(id)}`, { method: "DELETE" }),
      );
    },

    // -------------------------------------------------- graph/search/stats
    /** Done tasks (and their edges) are left out unless `includeDone`. */
    graph(vaultId: string, opts: { includeDone?: boolean } = {}): Promise<GraphPayload> {
      const qs = opts.includeDone ? "?includeDone=true" : "";
      return request(graphResponseSchema, `/api/vaults/${enc(vaultId)}/graph${qs}`);
    },
    async search(vaultId: string, q: string, limit = 8): Promise<SearchHit[]> {
      const path = `/api/vaults/${enc(vaultId)}/search?q=${enc(q)}&limit=${limit}`;
      return (await request(searchResponseSchema, path)).hits;
    },
    /** One page of the task event feed (SPEC.md "Task event feed"), oldest first. */
    taskEvents(vaultId: string, q: { since?: string; limit?: number } = {}): Promise<TaskFeedResultWire> {
      const params = new URLSearchParams();
      if (q.since) params.set("since", q.since);
      if (q.limit !== undefined) params.set("limit", String(q.limit));
      const qs = params.toString();
      return request(taskEventsResponseSchema, `/api/vaults/${enc(vaultId)}/task-events${qs ? `?${qs}` : ""}`);
    },
    burndown(vaultId: string, q: BurndownQuery = {}): Promise<Burndown> {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(q)) {
        if (v === undefined || v === "") continue;
        params.set(k, Array.isArray(v) ? v.join(",") : String(v));
      }
      const qs = params.toString();
      return request(
        burndownResponseSchema,
        `/api/vaults/${enc(vaultId)}/burndown${qs ? `?${qs}` : ""}`,
      );
    },

    async stats(vaultId: string): Promise<VaultStats> {
      const path = `/api/vaults/${enc(vaultId)}/stats`;
      const res = await fetchFn(path);
      const stats = await parse(res, statsResponseSchema, path);
      const keywordIndex = res.headers.get("x-brainz-keyword-index") === "like" ? "like" : "fts5";
      return { ...stats, keywordIndex };
    },

    // ------------------------------------------------ concept-type registry
    async listTypes(vaultId: string): Promise<ConceptTypeEntry[]> {
      return (await request(conceptTypeListSchema, `/api/vaults/${enc(vaultId)}/types`)).types;
    },
    createType(vaultId: string, body: ConceptTypeCreateRequest): Promise<ConceptTypeWriteResponse> {
      return request(conceptTypeWriteResponseSchema, `/api/vaults/${enc(vaultId)}/types`, {
        method: "POST",
        body,
      });
    },
    updateType(
      vaultId: string,
      key: string,
      body: ConceptTypeUpdateRequest,
    ): Promise<ConceptTypeWriteResponse> {
      return request(conceptTypeWriteResponseSchema, `/api/vaults/${enc(vaultId)}/types/${enc(key)}`, {
        method: "PATCH",
        body,
      });
    },
    async deleteType(vaultId: string, key: string): Promise<void> {
      await expectNoContent(
        await fetchFn(`/api/vaults/${enc(vaultId)}/types/${enc(key)}`, { method: "DELETE" }),
      );
    },

    // --------------------------------------------------------------- tasks
    async listTasks(
      vaultId: string,
      filter: { taskStatus?: "open" | "taken" | "done"; domain?: string; includeDone?: boolean } = {},
    ): Promise<Task[]> {
      const params = new URLSearchParams();
      if (filter.taskStatus) params.set("taskStatus", filter.taskStatus);
      if (filter.domain) params.set("domain", filter.domain);
      // No taskStatus: open and taken only, unless includeDone.
      if (filter.includeDone) params.set("includeDone", "true");
      const qs = params.toString();
      const path = `/api/vaults/${enc(vaultId)}/tasks${qs ? `?${qs}` : ""}`;
      return (await request(taskListResponseSchema, path)).tasks;
    },
    /** The task pile with the vault's task workflow (SPEC.md "Task workflows"), for the board. */
    async taskPile(
      vaultId: string,
      opts: { includeDone?: boolean } = {},
    ): Promise<{ tasks: Task[]; workflow: TaskWorkflowWire | null }> {
      const qs = opts.includeDone ? "?includeDone=true" : "";
      const res = await request(taskListResponseSchema, `/api/vaults/${enc(vaultId)}/tasks${qs}`);
      return { tasks: res.tasks, workflow: res.workflow ?? null };
    },
    /** A guard refusal throws ApiError with status 409 (the error names the conflict). */
    createTask(vaultId: string, body: CreateTaskBody): Promise<TaskCreateResponse> {
      return request(taskCreateResponseSchema, `/api/vaults/${enc(vaultId)}/tasks`, {
        method: "POST",
        body,
      });
    },
    moveTask(vaultId: string, id: string, move: TaskMoveRequest): Promise<Task> {
      return request(taskMoveResponseSchema, `/api/vaults/${enc(vaultId)}/tasks/${enc(id)}`, {
        method: "PATCH",
        body: move,
      });
    },
    /** The decision inbox (SPEC-CLOUD.md "Decision inbox"): pending requests in every vault the user owns or edits. `changed`: vaults to read whatever the index says. */
    inbox(changed: Iterable<string> = []): Promise<InboxResponse> {
      const ids = [...changed].map(enc).join(",");
      return request(inboxResponseSchema, `/api/decisions${ids && `?changed=${ids}`}`);
    },
    async inboxCount(): Promise<number> {
      return (await request(inboxCountSchema, "/api/decisions/count")).pending;
    },
    /** "Ask me later" (a time) or "Hold" ("release"), for the caller's own inbox; null shows it again. */
    async decisionLater(vaultId: string, decisionId: string, until: Date | "release" | null): Promise<void> {
      await expectNoContent(
        await fetchFn("/api/decisions/later", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ vaultId, decisionId, until: until instanceof Date ? until.toISOString() : until }),
        }),
      );
    },
    getDecision(vaultId: string, id: string): Promise<GetDecisionOutput> {
      return request(getDecisionOutputSchema, `/api/vaults/${enc(vaultId)}/decisions/${enc(id)}`);
    },
    async answerDecision(
      vaultId: string,
      id: string,
      answer: { option?: string; text?: string; note?: string },
    ): Promise<DecisionRequestWire> {
      const path = `/api/vaults/${enc(vaultId)}/decisions/${enc(id)}/answer`;
      return (await request(answerDecisionOutputSchema, path, { method: "POST", body: answer })).decision;
    },
    /** Devices with notifications on, and the key to subscribe with (null: not set up). */
    pushDevices(): Promise<PushDevicesResponse> {
      return request(pushDevicesResponseSchema, "/api/push");
    },
    async savePushDevice(sub: PushSubscribeRequest): Promise<void> {
      await expectNoContent(
        await fetchFn("/api/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(sub),
        }),
      );
    },
    async deletePushDevice(id: string): Promise<void> {
      await expectNoContent(await fetchFn(`/api/push/${enc(id)}`, { method: "DELETE" }));
    },

    /** The decisions a task inherits (SPEC.md "Decision flow"). */
    taskDecisions(vaultId: string, id: string): Promise<TaskDecisionsResponse> {
      return request(taskDecisionsResponseSchema, `/api/vaults/${enc(vaultId)}/tasks/${enc(id)}/decisions`);
    },
    /** Mark a task's new decisions as read (ack_decisions). */
    ackDecisions(vaultId: string, id: string): Promise<AckDecisionsOutput> {
      return request(ackDecisionsOutputSchema, `/api/vaults/${enc(vaultId)}/tasks/${enc(id)}/decisions/ack`, {
        method: "POST",
        body: {},
      });
    },

    // ------------------------------------------------------------- members
    async listMembers(vaultId: string): Promise<VaultMember[]> {
      return (await request(memberListResponseSchema, `/api/vaults/${enc(vaultId)}/members`))
        .members;
    },
    updateMemberRole(vaultId: string, userId: string, role: VaultRole): Promise<VaultMember> {
      return request(vaultMemberSchema, `/api/vaults/${enc(vaultId)}/members/${enc(userId)}`, {
        method: "PATCH",
        body: { role },
      });
    },
    /** Remove a member — also the self-leave path (userId = the caller). */
    async removeMember(vaultId: string, userId: string): Promise<void> {
      await expectNoContent(
        await fetchFn(`/api/vaults/${enc(vaultId)}/members/${enc(userId)}`, { method: "DELETE" }),
      );
    },

    // ------------------------------------------------------------- invites
    async listInvites(vaultId: string): Promise<VaultInvite[]> {
      return (await request(inviteListResponseSchema, `/api/vaults/${enc(vaultId)}/invites`))
        .invites;
    },
    /** The returned `url` is shown exactly once — never listed again. */
    createInvite(vaultId: string, body: { email: string; role: VaultRole }): Promise<InviteWithUrl> {
      return request(inviteCreateResponseSchema, `/api/vaults/${enc(vaultId)}/invites`, {
        method: "POST",
        body,
      });
    },
    /** Re-send the invite email; returns a fresh one-time URL. */
    resendInvite(vaultId: string, inviteId: string): Promise<InviteWithUrl> {
      return request(
        inviteCreateResponseSchema,
        `/api/vaults/${enc(vaultId)}/invites/${enc(inviteId)}/resend`,
        { method: "POST" },
      );
    },
    async revokeInvite(vaultId: string, inviteId: string): Promise<void> {
      await expectNoContent(
        await fetchFn(`/api/vaults/${enc(vaultId)}/invites/${enc(inviteId)}`, {
          method: "DELETE",
        }),
      );
    },

    // ------------------------------------------------------------ api keys
    async listKeys(vaultId: string): Promise<ApiKey[]> {
      return (await request(apiKeyListResponseSchema, `/api/vaults/${enc(vaultId)}/keys`)).keys;
    },
    createKey(vaultId: string, name: string) {
      return request(apiKeyCreateResponseSchema, `/api/vaults/${enc(vaultId)}/keys`, {
        method: "POST",
        body: { name },
      });
    },
    async revokeKey(keyId: string): Promise<void> {
      await expectNoContent(await fetchFn(`/api/keys/${enc(keyId)}`, { method: "DELETE" }));
    },

    // ------------------------------------- service keys (account, session)
    async listServiceKeys(): Promise<ServiceKey[]> {
      return (await request(serviceKeyListResponseSchema, "/api/account/service-keys")).keys;
    },
    /** Mint a `bzs_` service key: the response is the ONLY time the plaintext appears. */
    createServiceKey(body: { name: string; scopes: ServiceKeyScope[]; vaultPrefix: string }) {
      return request(serviceKeyCreateResponseSchema, "/api/account/service-keys", { method: "POST", body });
    },
    /** Give a service key a new secret (in the response, once); the current one, named by `keyPrefix`, works 24 more hours. */
    rotateServiceKey(keyId: string, keyPrefix: string) {
      return request(serviceKeyCreateResponseSchema, `/api/account/service-keys/${enc(keyId)}/rotate`, {
        method: "POST",
        body: { keyPrefix },
      });
    },
    /** Revoke a service key; the vault keys it minted keep working unless `mintedKeys` is "revoke". */
    async revokeServiceKey(keyId: string, mintedKeys: "keep" | "revoke" = "keep"): Promise<void> {
      await expectNoContent(
        await fetchFn(`/api/account/service-keys/${enc(keyId)}?mintedKeys=${mintedKeys}`, { method: "DELETE" }),
      );
    },
    async listServiceKeyEvents(keyId: string): Promise<ServiceKeyEvent[]> {
      return (await request(serviceKeyEventListResponseSchema, `/api/account/service-keys/${enc(keyId)}/events`)).events;
    },

    // --------------------------------------------------- view preferences
    /** Every view preference of the signed-in account, key → value. */
    async getPrefs(): Promise<Record<string, unknown>> {
      return (await request(prefsResponseSchema, "/api/prefs")).prefs;
    },
    /** Set one view preference (key/value shapes: PREF_REGISTRY in contracts). */
    putPref(key: string, value: unknown) {
      return request(prefResponseSchema, `/api/prefs/${enc(key)}`, { method: "PUT", body: { value } });
    },
    /** Clear one view preference. */
    deletePref(key: string) {
      return request(prefResponseSchema, `/api/prefs/${enc(key)}`, { method: "DELETE" });
    },

    // ------------------------------------------------- connected apps (OAuth)
    /** The apps connected to the caller's account over OAuth (live grants, newest first). */
    async listConnectedApps(): Promise<ConnectedApp[]> {
      return (await request(connectedAppsResponseSchema, "/api/account/connected-apps")).apps;
    },
    /** Disconnect an app: revokes the grant and every token it issued. */
    async revokeConnectedApp(grantId: string): Promise<void> {
      await expectNoContent(await fetchFn(`/api/account/connected-apps/${enc(grantId)}`, { method: "DELETE" }));
    },

    // ---------------------------------------------- account dreaming / BYOK
    /** The caller's dream provider, key hint, today's spend vs cap, kill switch. */
    getAccountDreaming(): Promise<AccountDreaming> {
      return request(accountDreamingSchema, "/api/account/dreaming");
    },
    /** Set or replace the caller's dream LLM key (the plaintext is never returned). */
    setLlmKey(body: LlmKeyPutRequest): Promise<AccountDreaming> {
      return request(accountDreamingSchema, "/api/account/llm-key", { method: "PUT", body });
    },
    removeLlmKey(): Promise<AccountDreaming> {
      return request(accountDreamingSchema, "/api/account/llm-key", { method: "DELETE" });
    },

    // -------------------------------------------- vault dreaming settings
    /** The vault's dream status (incl. settings) + newest Dream Diary entries. */
    getVaultDreaming(vaultId: string) {
      return request(vaultDreamingSchema, `/api/vaults/${enc(vaultId)}/dreaming`);
    },
    /** Editor+: change the vault's dreaming settings (nested objects merge). */
    updateVaultDreaming(vaultId: string, patch: DreamSettingsPatchWire) {
      return request(vaultDreamingSchema, `/api/vaults/${enc(vaultId)}/dreaming`, {
        method: "PATCH",
        body: patch,
      });
    },
    /** Editor+: approve these proposals of a proposed dream (omit ⇒ all, [] ⇒ reject all). */
    applyDream(vaultId: string, dreamId: string, proposals?: number[]) {
      return request(dreamApplyOutputSchema, `/api/vaults/${enc(vaultId)}/dreaming/${enc(dreamId)}/apply`, {
        method: "POST",
        body: proposals === undefined ? {} : { proposals },
      });
    },

    // ------------------------------------------------------ public access
    /** Owner-only: current public-access status for this vault. */
    getPublicStatus(vaultId: string): Promise<PublicStatus> {
      return request(publicStatusSchema, `/api/vaults/${enc(vaultId)}/public`);
    },
    /** Enable public access — returns the one-time token + /public/<token> URL. */
    enablePublic(vaultId: string): Promise<PublicEnableResponse> {
      return request(publicEnableResponseSchema, `/api/vaults/${enc(vaultId)}/public`, {
        method: "POST",
      });
    },
    /** Rotate the token — old link dies; returns a fresh one-time token + URL. */
    rotatePublic(vaultId: string): Promise<PublicEnableResponse> {
      return request(publicEnableResponseSchema, `/api/vaults/${enc(vaultId)}/public/rotate`, {
        method: "POST",
      });
    },
    /** Disable public access (revoke the token). */
    async disablePublic(vaultId: string): Promise<void> {
      await expectNoContent(
        await fetchFn(`/api/vaults/${enc(vaultId)}/public`, { method: "DELETE" }),
      );
    },
  };
}

export type Api = ReturnType<typeof createApi>;

/**
 * Read-only client for the ANONYMOUS public-vault surface (public vaults).
 * Every path is `/api/public/<token>/…` — no session, no bearer, READ tools
 * only (graph/stats/search/context/concept). There is deliberately NO write,
 * members, keys, or invites method here: the public surface never exposes them.
 */
export function createPublicApi(fetchFn: Fetch, token: string) {
  const request = createRequest(fetchFn);
  const enc = encodeURIComponent;
  const base = `/api/public/${enc(token)}`;
  return {
    getConcept(id: string): Promise<ApiConcept> {
      return request(apiConceptSchema, `${base}/concepts/${enc(id)}`);
    },
    graph(): Promise<GraphPayload> {
      return request(graphResponseSchema, `${base}/graph`);
    },
    async search(q: string, limit = 8): Promise<SearchHit[]> {
      const path = `${base}/search?q=${enc(q)}&limit=${limit}`;
      return (await request(searchResponseSchema, path)).hits;
    },
    async stats(): Promise<VaultStats> {
      const path = `${base}/stats`;
      const res = await fetchFn(path);
      const stats = await parse(res, statsResponseSchema, path);
      const keywordIndex = res.headers.get("x-brainz-keyword-index") === "like" ? "like" : "fts5";
      return { ...stats, keywordIndex };
    },
  };
}

export type PublicApi = ReturnType<typeof createPublicApi>;

/** The caller's role on a vault (from GET /api/vaults); defaults to "owner"
 * so a response predating the membership rollout keeps today's behavior. */
export function roleOf(vault: Vault): VaultRole {
  return vault.role ?? "owner";
}

/**
 * The vault a `/v/<ref>` URL names: an id (which wins) or a slug. Slugs are
 * unique per owner only, so a member of several owners' vaults can have two
 * with one slug; the oldest answers to the slug and both to their id.
 */
export function vaultByRef(vaults: Vault[], ref: string): Vault | null {
  return vaults.find((v) => v.id === ref) ?? vaults.find((v) => v.slug === ref) ?? null;
}

/** What to put in `/v/<ref>` links to `vault`: its slug, or its id when the slug would not name it alone. */
export function vaultRefOf(vaults: Vault[], vault: Vault): string {
  const shared = vaults.some((v) => v.id !== vault.id && (v.slug === vault.slug || v.id === vault.slug));
  return shared ? vault.id : vault.slug;
}

/** Auto-slug for the create-vault form — same `slugify` the server applies. */
export function autoSlug(name: string): string {
  return slugify(name);
}
