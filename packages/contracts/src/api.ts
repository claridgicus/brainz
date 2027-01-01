/**
 * REST API schemas for the apps/cloud endpoints (SPEC-CLOUD.md).
 *
 * Wherever a shipped wire shape already exists, these REUSE it rather than
 * inventing a variant:
 * - search/related/stats responses and the concept upsert / context requests
 *   are the MCP tool shapes from ./mcp.js
 * - the graph payload is exactly packages/web's /api/graph shape
 *
 * Cloud concepts live in a per-vault Durable Object, not on disk, so cloud
 * concept metadata is the tool-compact shape (no filePath) plus timestamps.
 */
import { z } from "zod";
import {
  conceptFieldsSchema,
  conceptTypeEntrySchema,
  edgeSchema,
  searchModeSchema,
  taskStatusSchema,
} from "./domain.js";
import {
  createTaskInputSchema,
  linkSuggestionSchema,
  createTaskResolutionFields,
  dreamDiaryEntrySchema,
  dreamKillSwitchSchema,
  dreamSpendSchema,
  dreamStatusOutputSchema,
  getContextInputSchema,
  getRelatedOutputSchema,
  listConceptsOutputSchema,
  listTasksOutputSchema,
  searchConceptsOutputSchema,
  taskMetaSchema,
  toolConceptMetaSchema,
  upsertConceptInputSchema,
  vaultStatsOutputSchema,
} from "./mcp.js";

/** Every non-2xx JSON body: `{ error }`. */
export const apiErrorSchema = z.object({ error: z.string() });
export type ApiError = z.infer<typeof apiErrorSchema>;

// ------------------------------------------------------------------- vaults

/**
 * Vault membership roles (Wave M):
 * - owner  — everything: rename/delete vault, manage keys, members, invites.
 * - editor — read + write concepts/tasks; no keys/members/invites/delete/rename.
 * - viewer — read-only: browse/search/context; no writes of any kind.
 */
export const vaultRoleSchema = z.enum(["owner", "editor", "viewer"]);
export type VaultRole = z.infer<typeof vaultRoleSchema>;

export const vaultSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  createdAt: z.string(),
  /** The CALLER's role on this vault (bearer-key access reports "editor"). */
  role: vaultRoleSchema,
  /** Total members (cheap D1 count; may be omitted where not computed). */
  memberCount: z.number().int().optional(),
  /**
   * The project's website (http/https), or null: the graph's centre shows its
   * favicon (`GET /api/vaults/:id/icon`), else the vault name (contracts 36).
   */
  website: z.string().nullable().optional(),
});
export type Vault = z.infer<typeof vaultSchema>;

export const vaultCreateRequestSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1).optional(),
});
export const vaultUpdateRequestSchema = z.object({
  name: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  /** The project's website; "" or null clears it. A bare host gets https://. */
  website: z.string().max(500).nullable().optional(),
});
export const vaultListResponseSchema = z.object({ vaults: z.array(vaultSchema) });

// ---------------------------------------------------------- members (Wave M)

/** One vault member — GET /api/vaults/:id/members list item. */
export const vaultMemberSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: vaultRoleSchema,
  createdAt: z.string(),
});
export type VaultMember = z.infer<typeof vaultMemberSchema>;

export const memberListResponseSchema = z.object({ members: z.array(vaultMemberSchema) });

/** PATCH /api/vaults/:id/members/:userId body (owner-only role change). */
export const memberUpdateRequestSchema = z.object({ role: vaultRoleSchema });
/** PATCH response: the updated member. */
export const memberUpdateResponseSchema = vaultMemberSchema;

// ---------------------------------------------------------- invites (Wave M)

/**
 * A pending email invite. `invitedBy` is the INVITER's display name (not a
 * user id — it feeds the "invited by …" line in the UI and invite page).
 * NOTE: the shape never carries the invite URL — tokens are SHA-256-hashed at
 * rest, so the one-time URL exists only in the create/resend responses.
 */
export const vaultInviteSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: vaultRoleSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
  invitedBy: z.string(),
});
export type VaultInvite = z.infer<typeof vaultInviteSchema>;

/** GET /api/vaults/:id/invites — pending (unaccepted, unexpired) only. */
export const inviteListResponseSchema = z.object({ invites: z.array(vaultInviteSchema) });

/** POST /api/vaults/:id/invites body (owner-only). */
export const inviteCreateRequestSchema = z.object({
  email: z.string().email(),
  role: vaultRoleSchema,
});

/**
 * POST /api/vaults/:id/invites (and .../invites/:inviteId/resend) response.
 * `url` is the ONE-TIME invite link (`<origin>/invite/<token>`) — shown
 * exactly here and emailed; the list endpoint can never reproduce it because
 * only the token's hash is stored.
 */
export const inviteCreateResponseSchema = z.object({
  invite: vaultInviteSchema,
  url: z.string(),
});

/** POST /api/invites/:token/accept response — where to go next. */
export const inviteAcceptResponseSchema = z.object({
  vaultId: z.string(),
  slug: z.string(),
  role: vaultRoleSchema,
  /** True when the acceptor was already a member (idempotent success). */
  alreadyMember: z.boolean(),
});

// ------------------------------------------------------- public access (vaults)

/**
 * Public read-only access to a vault via an unguessable, revocable token.
 * An owner enables it (`POST /api/vaults/:id/public`) → a 32-byte token is
 * minted, SHA-256-hashed at rest, and returned exactly ONCE (plaintext + the
 * shareable `/public/<token>` URL); it never reappears — only the hash is
 * stored. The token resolves an ANONYMOUS VIEWER on that vault (read-only web
 * view + MCP read tools). Rotate mints a new token (old link dies); disable
 * revokes. NO enumeration — public vaults are unguessable-token only.
 */

/** GET /api/vaults/:id/public — the current public-access status (owner-only). */
export const publicStatusSchema = z.object({
  /** Whether anonymous read is currently enabled for this vault. */
  enabled: z.boolean(),
  /** ISO timestamp the current token was created (null when disabled). */
  createdAt: z.string().nullable(),
});
export type PublicStatus = z.infer<typeof publicStatusSchema>;

/**
 * POST /api/vaults/:id/public (enable) and POST .../public/rotate response.
 * `token` + `url` are the one-time secret (the `/public/<token>` link) — shown
 * exactly here and never listed again (only the hash is stored). Mirrors the
 * invite/api-key "shown once" treatment.
 */
export const publicEnableResponseSchema = z.object({
  enabled: z.literal(true),
  token: z.string(),
  url: z.string(),
  createdAt: z.string(),
});
export type PublicEnableResponse = z.infer<typeof publicEnableResponseSchema>;

// ----------------------------------------------------------------- concepts

/** Cloud concept metadata: the MCP compact shape (no filePath — no files in the cloud). */
export const apiConceptMetaSchema = toolConceptMetaSchema;
export type ApiConceptMeta = z.infer<typeof apiConceptMetaSchema>;

/** GET .../concepts/:id response body. */
export const apiConceptSchema = toolConceptMetaSchema.extend({
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  body: z.string(),
  /** Typed values (SPEC.md "Typed concept schemas"); absent when the concept has none. */
  fields: conceptFieldsSchema.optional(),
});
export type ApiConcept = z.infer<typeof apiConceptSchema>;

/**
 * POST/PUT .../concepts response: the saved concept, plus the orphan guard's
 * notes (SPEC.md "Orphan guard"): `autoLinked` when a new concept was linked
 * to its one clear match, `warning` + `suggestedLinks` (or `suggestedScopes`
 * for a decision) while an edited concept is still linked to nothing.
 */
export const conceptUpsertResponseSchema = apiConceptSchema.extend({
  autoLinked: z.object({ id: z.string(), relation: z.string() }).strict().optional(),
  warning: z.string().optional(),
  suggestedLinks: z.array(linkSuggestionSchema).optional(),
  suggestedScopes: z.array(z.object({ id: z.string(), title: z.string(), type: z.string() }).strict()).optional(),
});
export type ConceptUpsertResponse = z.infer<typeof conceptUpsertResponseSchema>;

/** GET .../concepts response body — same shape as the list_concepts tool output. */
export const conceptListResponseSchema = listConceptsOutputSchema;

/** POST .../concepts / PUT .../concepts/:id body — same shape as the upsert_concept tool input. */
export const conceptUpsertRequestSchema = upsertConceptInputSchema;

/**
 * POST .../concepts/:id/membership — atomically replace the concept's
 * container of one type (e.g. move a task to another iteration, set an
 * iteration's milestone). The server drops the `relation` targets whose
 * concept has `type`, adds `target` (null = none) and keeps every other
 * relation as stored. Response: the updated concept (apiConceptSchema).
 *
 * `relation: "any"` replaces every container of `type` the concept points at
 * through part_of OR realizes, and adds `target` as a part_of (the epic
 * board's re-parent). With `target: null` the server refuses (409, naming it)
 * when a container of `type` would still be inherited through another
 * part_of/realizes path, so "none" never silently means "another one".
 */
export const conceptMembershipRequestSchema = z
  .object({
    relation: z.enum(["part_of", "realizes", "any"]).optional(),
    type: z.string().min(1),
    target: z.string().min(1).nullable(),
  })
  .strict();
export type ConceptMembershipRequest = z.infer<typeof conceptMembershipRequestSchema>;

// -------------------------------------------------------------------- tasks

/**
 * A boolean query param: "true"/"1" → true, "false"/"0" → false (z.coerce
 * would read "false" as true). Used by `includeDone` (SPEC.md "Done tasks are
 * hidden").
 */
export const queryBoolSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

/** GET .../tasks query params. `groupBy` is a board-layout hint; the server
 * returns the same task list regardless (grouping happens client-side). */
export const tasksQuerySchema = z.object({
  taskStatus: taskStatusSchema.optional(),
  state: z.string().optional(),
  domain: z.string().optional(),
  /** Include done tasks when no taskStatus is given (they're hidden by default). */
  includeDone: queryBoolSchema.optional(),
  groupBy: z.enum(["status", "domain", "priority", "takenBy"]).optional(),
});

/** GET .../tasks response — same shape as the list_tasks tool output. */
export const taskListResponseSchema = listTasksOutputSchema;
export type TaskMeta = z.infer<typeof taskMetaSchema>;

/** POST .../tasks body — same shape as the create_task tool input. */
export const taskCreateRequestSchema = createTaskInputSchema;

/**
 * POST .../tasks response (201 created/forced, 200 merged): the task with its
 * body plus how the call resolved. A refusal is 409 with
 * {@link createTaskConflictSchema} as the body.
 */
export const taskCreateResponseSchema = taskMetaSchema.extend({
  body: z.string(),
  fields: conceptFieldsSchema.optional(),
  ...createTaskResolutionFields,
});
export type TaskCreateResponse = z.infer<typeof taskCreateResponseSchema>;

/** GET/PATCH .../task-guard — the vault's create_task guard settings. */
export const taskGuardSettingsSchema = z
  .object({
    /** Refuse similar tasks (the exists check is always on). */
    similarity: z.boolean(),
    /** Lexical similarity (0.3..1) at/above which a task is "similar". */
    lexicalThreshold: z.number().min(0.3).max(1),
    /** Embedding cosine (0.5..1) at/above which a task is "similar". */
    semanticThreshold: z.number().min(0.5).max(1),
    /** An unlinked task is auto-linked to its top suggestion at/above this score (0.5..1)… */
    autoLinkThreshold: z.number().min(0.5).max(1),
    /** …when it leads the runner-up by at least this much (0..0.5). */
    autoLinkMargin: z.number().min(0).max(0.5),
  })
  .strict();
export type TaskGuardSettingsWire = z.infer<typeof taskGuardSettingsSchema>;
export const taskGuardPatchSchema = taskGuardSettingsSchema.partial();

/** POST .../orphans/attach body — the one-off orphan backfill (editor+ or a bearer key). */
export const orphanAttachRequestSchema = z
  .object({
    /** Preview: report what would be linked, write nothing. */
    dryRun: z.boolean().optional(),
  })
  .strict();

/**
 * POST .../orphans/attach response, and `brainz orphans --json`: what was
 * (or, on a dry run, would be) linked, and the orphans left for a person.
 */
export const orphanAttachReportSchema = z
  .object({
    dryRun: z.boolean(),
    /** Orphans found before the run. */
    orphans: z.number().int(),
    linked: z.array(
      z
        .object({ from: z.string(), to: z.string(), relation: linkSuggestionSchema.shape.relation, score: z.number() })
        .strict(),
    ),
    ambiguous: z.array(
      z.object({ id: z.string(), title: z.string(), suggestions: z.array(linkSuggestionSchema) }).strict(),
    ),
    unmatched: z.array(z.object({ id: z.string(), title: z.string() }).strict()),
  })
  .strict();
export type OrphanAttachReportWire = z.infer<typeof orphanAttachReportSchema>;

/**
 * PATCH .../tasks/:id body — a card move on the board. `action` maps to a task
 * mutation: take (claim), complete (done + outcome), reopen (back to open),
 * transition (to a workflow state, SPEC.md "Task workflows").
 */
export const taskMoveRequestSchema = z.union([
  z.object({ action: z.literal("take"), takenBy: z.string().optional() }),
  z.object({ action: z.literal("complete"), outcome: z.string().min(1) }),
  z.object({ action: z.literal("reopen") }),
  /** A move to another workflow state (the board's Status columns). */
  z.object({ action: z.literal("transition"), to: z.string().min(1), note: z.string().max(2000).optional() }),
]);
export type TaskMoveRequest = z.infer<typeof taskMoveRequestSchema>;

/** PATCH .../tasks/:id response: the updated task meta. */
export const taskMoveResponseSchema = taskMetaSchema;

// ---------------------------------------------------------------- burndown

/** GET .../task-events response — same shape as the task_events tool output. */
export {
  taskEventsQuerySchema,
  taskFeedResultSchema as taskEventsResponseSchema,
  setLaneBodySchema,
} from "./task-feed.js";
/** PUT|DELETE .../tasks/:id/lane response — same shape as the set_lane / clear_lane tool output. */
export { laneOutputSchema as laneResponseSchema } from "./mcp.js";

/** GET .../burndown response — same shape as the burndown tool output. */
export { burndownQuerySchema, burndownResultSchema as burndownResponseSchema } from "./burndown.js";

// ----------------------------------------------------------------- api keys

/**
 * A vault key's data-plane role (contracts 42). Keys minted in the dashboard
 * are `editor`; a service key may mint `viewer` (read tools only) or `editor`
 * keys (SPEC-CLOUD.md "Service provisioning").
 */
export const apiKeyRoleSchema = z.enum(["editor", "viewer"]);
export type ApiKeyRole = z.infer<typeof apiKeyRoleSchema>;

export const apiKeySchema = z.object({
  id: z.string(),
  vaultId: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** The key's data-plane role (contracts 42; absent from older servers = editor). */
  role: apiKeyRoleSchema.optional(),
});
export type ApiKey = z.infer<typeof apiKeySchema>;

export const apiKeyCreateRequestSchema = z.object({ name: z.string().min(1) });

/**
 * POST .../keys response: the ONLY place the plaintext `key` (`bz_...`) ever
 * appears — shown exactly once at creation; only its SHA-256 hash is stored.
 */
export const apiKeyCreateResponseSchema = apiKeySchema.extend({ key: z.string() });

/**
 * GET /api/keys/self (bearer only): the vault the presented key belongs to,
 * so a script holding only a key can build `/api/vaults/:vaultId/...` URLs.
 */
export const apiKeySelfResponseSchema = z
  .object({
    vaultId: z.string(),
    vaultSlug: z.string(),
    vaultName: z.string(),
    keyName: z.string(),
  })
  .strict();

/** GET .../keys response — never includes plaintext keys. */
export const apiKeyListResponseSchema = z.object({ keys: z.array(apiKeySchema) });

// ------------------------------------------------ service provisioning (42)

/**
 * Account-level service keys (`bzs_…`, SPEC-CLOUD.md "Service provisioning"):
 * minted by a signed-in account in settings, they create vaults and mint
 * vault-scoped `bz_` keys without a session. A service key never reads vault
 * content: every service route returns metadata only.
 *
 * - `vaults:create`    — create service vaults; archive / unarchive them.
 * - `keys:mint`        — mint and revoke vault-scoped `bz_` keys.
 * - `vaults:read-meta` — list service vaults and their keys (metadata only).
 */
export const serviceKeyScopeSchema = z.enum(["vaults:create", "keys:mint", "vaults:read-meta"]);
export type ServiceKeyScope = z.infer<typeof serviceKeyScopeSchema>;
export const SERVICE_KEY_SCOPES = serviceKeyScopeSchema.options;

/**
 * A vault-slug prefix a service key is held to, e.g. `nf-store-` (a trailing
 * `*` is accepted and dropped): lowercase letters, digits and dashes.
 */
export const serviceKeyVaultPrefixSchema = z
  .string()
  .trim()
  .transform((p) => p.replace(/\*$/, ""))
  .pipe(
    z
      .string()
      .min(1, "a vault prefix needs at least one character")
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]*$/, "a vault prefix uses lowercase letters, digits and dashes"),
  );

/** One service key as listed in settings — never the plaintext. */
export const serviceKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(serviceKeyScopeSchema),
  /**
   * Slug prefix every vault it creates or manages must start with. Required
   * since contracts 46; null only on a key minted before then, which reaches
   * and creates no vault (re-mint it with a prefix).
   */
  vaultPrefix: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** Set once revoked; a revoked key authenticates nothing. */
  revokedAt: z.string().nullable(),
  /** After a rotate: when the previous secret stops working. Null when there is none (or the key is revoked). */
  previousKeyValidUntil: z.string().nullable(),
  /** Vault keys it minted that still exist. They outlive a revoke unless the owner revokes them too. */
  mintedKeyCount: z.number().int().nonnegative(),
});
export type ServiceKey = z.infer<typeof serviceKeySchema>;

/** POST /api/account/service-keys (session or device token). */
export const serviceKeyCreateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    scopes: z.array(serviceKeyScopeSchema).min(1),
    /**
     * Required: it reserves a slug range for the key's vaults, so personal
     * vaults can't land in it and a 409 never reveals one.
     */
    vaultPrefix: serviceKeyVaultPrefixSchema,
  })
  .strict();

/**
 * DELETE /api/account/service-keys/:keyId (session only). `mintedKeys=revoke`
 * also revokes every vault key it minted; by default they keep working.
 */
export const serviceKeyRevokeQuerySchema = z.object({
  mintedKeys: z.enum(["keep", "revoke"]).default("keep"),
});

/**
 * POST /api/account/service-keys/:keyId/rotate (session or device token): give the key a
 * new secret. `keyPrefix` is the display prefix of the secret being replaced,
 * so a repeated or stale request is refused (409) instead of rotating twice.
 * Answers with serviceKeyCreateResponseSchema.
 */
export const serviceKeyRotateRequestSchema = z.object({ keyPrefix: z.string().min(1) }).strict();

/** The ONLY place a plaintext `bzs_` key appears: shown once at creation, and at each rotate. */
export const serviceKeyCreateResponseSchema = serviceKeySchema.extend({ key: z.string() });
export const serviceKeyListResponseSchema = z.object({ keys: z.array(serviceKeySchema) });

/** One audit row: every authenticated service-key call is recorded. */
export const serviceKeyEventSchema = z.object({
  id: z.string(),
  action: z.string(),
  /** `ok`, or the refusal (`denied`, `rate_limited`, `error`). */
  outcome: z.string(),
  status: z.number().int().nullable(),
  vaultId: z.string().nullable(),
  /** The vault's current slug, for display; null when none or since deleted. */
  vaultSlug: z.string().nullable().optional(),
  apiKeyId: z.string().nullable(),
  ip: z.string().nullable(),
  createdAt: z.string(),
});
export type ServiceKeyEvent = z.infer<typeof serviceKeyEventSchema>;
export const serviceKeyEventListResponseSchema = z.object({ events: z.array(serviceKeyEventSchema) });

/** GET /api/service/self (bearer `bzs_`): what the presented service key may do. */
export const serviceSelfResponseSchema = z
  .object({
    keyId: z.string(),
    name: z.string(),
    scopes: z.array(serviceKeyScopeSchema),
    vaultPrefix: z.string().nullable(),
  })
  .strict();

/** Free-form tenant metadata a service attaches to a vault (string values, at most 32 keys). */
export const serviceVaultMetadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(500))
  .refine((m) => Object.keys(m).length <= 32, "at most 32 metadata keys");

/** A vault a service key created — metadata only, never content. */
export const serviceVaultSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  createdAt: z.string(),
  /** Set while archived: the vault's `bz_` keys stop working and no key can be minted. */
  archivedAt: z.string().nullable(),
  metadata: z.record(z.string(), z.string()),
  /** The service key that created it (it may since be revoked). */
  provisionedBy: z.string(),
});
export type ServiceVault = z.infer<typeof serviceVaultSchema>;

/** POST /api/service/vaults. */
export const serviceVaultCreateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    slug: z.string().min(1).max(100).optional(),
    metadata: serviceVaultMetadataSchema.optional(),
  })
  .strict();
export const serviceVaultListResponseSchema = z.object({ vaults: z.array(serviceVaultSchema) });

/** POST /api/service/vaults/:vaultId/keys. */
export const serviceVaultKeyCreateRequestSchema = z
  .object({
    role: apiKeyRoleSchema,
    label: z.string().trim().min(1).max(100),
  })
  .strict();

/** A vault-scoped key as a service sees it (always carries its role). */
export const serviceVaultKeySchema = apiKeySchema.extend({ role: apiKeyRoleSchema });
/** The minted `bz_` key: plaintext shown exactly once. */
export const serviceVaultKeyCreateResponseSchema = serviceVaultKeySchema.extend({ key: z.string() });
export const serviceVaultKeyListResponseSchema = z.object({ keys: z.array(serviceVaultKeySchema) });

// ------------------------------------------- account dreaming (spend + BYOK)

/** A bring-your-own dream LLM key provider: Anthropic, or any OpenAI-compatible endpoint. */
export const llmKeyProviderSchema = z.enum(["anthropic", "openai"]);

/** PUT /api/account/llm-key — set or replace the caller's dream LLM key. */
export const llmKeyPutRequestSchema = z
  .object({
    provider: llmKeyProviderSchema,
    apiKey: z.string().trim().min(8).max(512),
    /** OpenAI-compatible only (required there): https base URL, `/chat/completions` is appended. */
    baseUrl: z
      .string()
      .url()
      .refine((u) => u.startsWith("https://"), "baseUrl must be https")
      .optional(),
    /** Model id; required for OpenAI-compatible, optional for Anthropic. */
    model: z.string().trim().min(1).max(200).optional(),
  })
  .refine((b) => b.provider !== "openai" || (b.baseUrl !== undefined && b.model !== undefined), {
    message: "an OpenAI-compatible key needs baseUrl and model",
  });
export type LlmKeyPutRequest = z.infer<typeof llmKeyPutRequestSchema>;

/** A stored key as shown back: never the plaintext, only a hint (prefix + last 4). */
export const llmKeyInfoSchema = z
  .object({
    provider: llmKeyProviderSchema,
    hint: z.string(),
    baseUrl: z.string().nullable(),
    model: z.string().nullable(),
    updatedAt: z.string(),
  })
  .strict();
export type LlmKeyInfo = z.infer<typeof llmKeyInfoSchema>;

// ------------------------------------------------------- connected apps

/**
 * One OAuth grant the signed-in user gave an app (SPEC-CLOUD "Connected
 * apps"). A grant belongs to the user, not to one vault: `vaults` are the
 * vaults it covers right now (current memberships only); an `all` grant also
 * covers vaults the user joins later.
 */
export const connectedAppSchema = z
  .object({
    /** The grant id: DELETE /api/account/connected-apps/:id revokes it. */
    id: z.string(),
    /** The DCR `client_name`, or the host of a client ID metadata document URL. Self-asserted. */
    clientName: z.string(),
    clientKind: z.enum(["dcr", "cimd"]),
    vaultScope: z.enum(["single", "selected", "all"]),
    vaults: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() }).strict()),
    /** When the user approved the connection (ISO). */
    createdAt: z.string(),
    /** The newest token issue (code exchange or refresh), ISO; null if none is left. */
    lastRefreshAt: z.string().nullable(),
  })
  .strict();
export type ConnectedApp = z.infer<typeof connectedAppSchema>;

/** GET /api/account/connected-apps — the caller's live grants, newest first. Session only. */
export const connectedAppsResponseSchema = z.object({ apps: z.array(connectedAppSchema) }).strict();
export type ConnectedAppsResponse = z.infer<typeof connectedAppsResponseSchema>;

/** GET /api/account/dreaming (and the PUT/DELETE llm-key responses). */
export const accountDreamingSchema = z
  .object({
    /** `workers-ai` | `byok:<provider>` | null — what this account's dreams run on now. */
    provider: z.string().nullable(),
    key: llmKeyInfoSchema.nullable(),
    spend: dreamSpendSchema,
    killSwitch: dreamKillSwitchSchema,
  })
  .strict();
export type AccountDreaming = z.infer<typeof accountDreamingSchema>;

// ------------------------------------------------ vault dreaming (settings)

/** GET/PATCH /api/vaults/:vaultId/dreaming — the vault's dream status (incl. settings) + newest diary entries. */
export const vaultDreamingSchema = z
  .object({
    status: dreamStatusOutputSchema,
    entries: z.array(dreamDiaryEntrySchema),
  })
  .strict();
export type VaultDreaming = z.infer<typeof vaultDreamingSchema>;

/** POST /api/vaults/:vaultId/dreaming/:dreamId/apply — approve these proposals (omit ⇒ all, [] ⇒ reject all). */
export const dreamApplyRequestSchema = z
  .object({ proposals: z.array(z.number().int().min(0)).max(200).optional() })
  .strict();
export type DreamApplyRequest = z.infer<typeof dreamApplyRequestSchema>;

// ----------------------------------------------------- search/related/context

/** GET .../search query params (`z.coerce` handles numeric strings). */
export const searchQuerySchema = z.object({
  q: z.string().min(1),
  mode: searchModeSchema.default("hybrid"),
  /** Built-in or custom; an unknown one matches nothing. */
  type: z.string().min(1).optional(),
  product: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  /** Only concepts not accessed since then (ISO day/date-time or "30d"). */
  notAccessedSince: z.string().optional(),
  /** Include done tasks (hidden by default). */
  includeDone: queryBoolSchema.optional(),
});

/** GET .../search response — same shape as the search_concepts tool output. */
export const searchResponseSchema = searchConceptsOutputSchema;

/** GET .../related/:id query params. */
export const relatedQuerySchema = z.object({
  depth: z.coerce.number().int().min(1).max(3).default(1),
  limit: z.coerce.number().int().min(1).optional(),
});

/** GET .../related/:id response — same shape as the get_related tool output. */
export const relatedResponseSchema = getRelatedOutputSchema;

/** POST .../context body — same shape as the get_context tool input. */
export const contextRequestSchema = getContextInputSchema;

/** POST .../context response: the ContextBundle with cloud (fileless) metas. */
export const contextResponseSchema = z
  .object({
    markdown: z.string(),
    included: z.array(apiConceptMetaSchema),
    truncated: z.boolean(),
    approxTokens: z.number(),
  })
  .strict();

// -------------------------------------------------------------------- graph

/**
 * Node in the graph payload — packages/web's /api/graph shape. `type` is a
 * registry-resolved string (a key in the vault's concept-type registry), not
 * the strict enum: a concept can carry a custom type. Pending nodes are edge
 * targets with no concept yet: `type: "pending"`, `pending: true`, title falls
 * back to the id.
 */
export const graphNodeSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.string(),
    product: z.string().optional(),
    tags: z.array(z.string()),
    degree: z.number().int(),
    pending: z.literal(true).optional(),
    /** Last access (SPEC.md "Last accessed"), for the "not accessed in N days" filter. */
    lastAccessedAt: z.string().optional(),
    /** When the concept was created / last written (ISO), for the Gource replay (SPEC-CLOUD "Gource mode"). */
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    /** Tasks: lifecycle and claimant, so the Gource scene can seed task state and live lanes. */
    taskStatus: taskStatusSchema.optional(),
    takenBy: z.string().optional(),
    /** Linked to nothing in the full graph: the "Show orphans" filter (SPEC.md "Orphan guard"). */
    orphan: z.literal(true).optional(),
  })
  .strict();
export type GraphNode = z.infer<typeof graphNodeSchema>;

/** GET .../graph query params: done tasks (and their edges) are left out unless `includeDone`. */
export const graphQuerySchema = z.object({
  includeDone: queryBoolSchema.optional(),
});

/**
 * Graph payload. `types` carries the vault's concept-type registry (colors +
 * weights + order + hidden) so the client renders custom types' chips/colors
 * and drives the semantic-zoom LOD + node sizing from the vault's weights
 * instead of a hardcoded table. Optional for back-compat with older producers.
 */
export const graphResponseSchema = z
  .object({
    nodes: z.array(graphNodeSchema),
    edges: z.array(edgeSchema),
    types: z.array(conceptTypeEntrySchema).optional(),
  })
  .strict();
export type GraphPayload = z.infer<typeof graphResponseSchema>;

// -------------------------------------------------------------------- stats

/** GET .../stats response — same shape as the vault_stats tool output. */
export const statsResponseSchema = vaultStatsOutputSchema;

// ------------------------------------------------------------ support inbox

/**
 * POST /api/support/replies body (SPEC-CLOUD "Support inbox"). Replies on a
 * support task's thread from support@brownmatter.ai. `mode: "draft"` (the
 * default) logs a draft on the task for a human to approve; `mode: "send"`
 * sends it, threaded with In-Reply-To/References. `fromDraft` sends the
 * task's latest draft instead of `text`. REST only — deliberately not an MCP
 * tool.
 */
export const supportReplyRequestSchema = z
  .object({
    taskId: z.string().min(1),
    text: z.string().trim().min(1).max(20_000).optional(),
    mode: z.enum(["draft", "send"]).default("draft"),
    fromDraft: z.boolean().optional(),
  })
  .strict()
  .refine((r) => r.text !== undefined || (r.mode === "send" && r.fromDraft === true), {
    message: "text is required unless sending with fromDraft: true",
  });
export type SupportReplyRequest = z.infer<typeof supportReplyRequestSchema>;

/** POST /api/support/replies response. `messageId` is set once sent. */
export const supportReplyResponseSchema = z
  .object({
    taskId: z.string(),
    mode: z.enum(["draft", "send"]),
    to: z.string(),
    subject: z.string(),
    /** Bare Message-ID of the sent reply. */
    messageId: z.string().optional(),
    inReplyTo: z.string().optional(),
    /** False when no send_email binding exists (local dev): logged, not delivered. */
    delivered: z.boolean(),
    at: z.string(),
  })
  .strict();
export type SupportReplyResponse = z.infer<typeof supportReplyResponseSchema>;

// ---------------------------------------------------- view preferences
// Per-account view preferences (SPEC-CLOUD.md "View preferences"): small JSON
// values keyed by a namespaced name, stored in D1 `user_prefs`. A key is either
// account-wide (`theme`) or scoped to one vault (`vault:<vaultId>:graph.anchors`).
// Only the names registered here are accepted; each has its own value schema.

/** Max serialized (JSON, UTF-8) size of one preference value. */
export const PREF_VALUE_MAX_BYTES = 8192;
/** Max preferences stored per account. */
export const PREF_MAX_KEYS = 300;

const prefIdSchema = z.string().min(1).max(200);

/** Every known preference name: its scope and its value schema. */
export const PREF_REGISTRY = {
  /** Pinned colour theme; absent = follow the OS. */
  theme: { scope: "account", value: z.enum(["light", "dark"]) },
  /** Default board grouping (a `?group=` link still wins). */
  "board.groupBy": {
    scope: "account",
    value: z.enum(["status", "concept", "priority", "takenBy", "epic"]),
  },
  /** The graph workspace's layout; absent = radial (the default). `gource` = the live/replay scene. */
  "graph.layoutKind": { scope: "account", value: z.enum(["radial", "force", "gource"]) },
  /**
   * Type chips switched on in the graph's manual filter mode. The type registry
   * caps neither the count nor the key length, so only the value byte cap
   * (PREF_VALUE_MAX_BYTES) bounds it.
   */
  "graph.typeFilters": { scope: "vault", value: z.array(z.string().min(1)).max(1000) },
  /** Semantic-zoom LOD ("auto") or the chips ("manual"). */
  "graph.filterMode": { scope: "vault", value: z.enum(["auto", "manual"]) },
  /** Cluster expansion; absent = auto. */
  "graph.expandPolicy": { scope: "vault", value: z.enum(["all", "none"]) },
  /** Dragged-and-dropped node positions (graph coordinates). */
  "graph.anchors": {
    scope: "vault",
    value: z.record(prefIdSchema, z.object({ x: z.number().finite(), y: z.number().finite() }).strict()),
  },
  /** Collapsed epic lanes on the board. */
  "board.epicCollapsed": { scope: "vault", value: z.array(prefIdSchema).max(500) },
  /** Graph workspace: show only orphan concepts (SPEC.md "Orphan guard"); absent = off. */
  "graph.showOrphans": { scope: "vault", value: z.literal(true) },
  /** Graph workspace: include done tasks (SPEC.md "Done tasks are hidden"); absent = hidden. */
  "graph.showDone": { scope: "vault", value: z.literal(true) },
  /** Board: show done tasks and the Done column; absent = hidden. */
  "board.showDone": { scope: "vault", value: z.literal(true) },
  /** Feature tree: draw done task leaves; absent = hidden (roll-ups always count them). */
  "features.showDone": { scope: "vault", value: z.literal(true) },
} as const satisfies Record<string, { scope: "account" | "vault"; value: z.ZodTypeAny }>;

export type PrefName = keyof typeof PREF_REGISTRY;
export const PREF_NAMES = Object.keys(PREF_REGISTRY) as PrefName[];
export type PrefValue<N extends PrefName> = z.infer<(typeof PREF_REGISTRY)[N]["value"]>;

const PREF_SCOPE_ID = /^[A-Za-z0-9_-]{1,100}(?::[A-Za-z0-9_-]{1,100})?$/;

/** A parsed preference key: its name and, for vault prefs, the vault id. */
export interface ParsedPrefKey {
  name: PrefName;
  vaultId: string | null;
}

/**
 * Parse a preference key: `<name>` for account prefs, `vault:<vaultId>:<name>`
 * for vault prefs. Unknown names, or a name used in the wrong scope, are null.
 */
export function parsePrefKey(key: string): ParsedPrefKey | null {
  if (key.length > 256) return null;
  let vaultId: string | null = null;
  let name = key;
  if (key.startsWith("vault:")) {
    const cut = key.lastIndexOf(":");
    vaultId = key.slice("vault:".length, cut);
    name = key.slice(cut + 1);
    if (!PREF_SCOPE_ID.test(vaultId)) return null;
  }
  if (!Object.hasOwn(PREF_REGISTRY, name)) return null;
  const entry = PREF_REGISTRY[name as PrefName];
  if ((entry.scope === "vault") !== (vaultId !== null)) return null;
  return { name: name as PrefName, vaultId };
}

/** The storage key for a preference (`vault:<id>:<name>` when vault-scoped). */
export function prefKey(name: PrefName, vaultId?: string | null): string {
  return vaultId ? `vault:${vaultId}:${name}` : name;
}

/** UTF-8 byte length of a value's JSON. */
export function prefValueBytes(value: unknown): number {
  const json = JSON.stringify(value) ?? "";
  let bytes = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4; // a surrogate pair is one 4-byte code point
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Validate a value for `key`: the parsed value, or an error message (unknown
 * key, wrong shape, or over {@link PREF_VALUE_MAX_BYTES}).
 */
export function validatePref(
  key: string,
  value: unknown,
): { ok: true; key: ParsedPrefKey; value: unknown } | { ok: false; error: string } {
  const parsed = parsePrefKey(key);
  if (!parsed) return { ok: false, error: `unknown preference "${key}"` };
  if (prefValueBytes(value) > PREF_VALUE_MAX_BYTES) {
    return { ok: false, error: `preference value is over ${PREF_VALUE_MAX_BYTES} bytes` };
  }
  const result = PREF_REGISTRY[parsed.name].value.safeParse(value);
  if (!result.success) {
    return { ok: false, error: `invalid value for "${key}": ${result.error.issues[0]?.message ?? "bad value"}` };
  }
  return { ok: true, key: parsed, value: result.data };
}

/** GET /api/prefs — every stored preference of the signed-in account. */
export const prefsResponseSchema = z
  .object({
    /** key → value. Values are validated on write, so they parse per key. */
    prefs: z.record(z.string(), z.unknown()),
  })
  .strict();
export type PrefsResponse = z.infer<typeof prefsResponseSchema>;

/** PUT /api/prefs/:key body. */
export const prefPutRequestSchema = z.object({ value: z.unknown() }).strict();
export type PrefPutRequest = z.infer<typeof prefPutRequestSchema>;

/** PUT /api/prefs/:key response (the stored value) and DELETE (value null). */
export const prefResponseSchema = z
  .object({
    key: z.string(),
    value: z.unknown(),
    updatedAt: z.string(),
  })
  .strict();
export type PrefResponse = z.infer<typeof prefResponseSchema>;
