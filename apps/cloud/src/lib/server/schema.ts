/**
 * D1 control-plane schema (drizzle). Vault CONTENT does not live here — it
 * lives in each vault's Durable Object (see vault-do.ts). D1 holds only:
 * Better Auth tables, the vault registry, and API keys.
 *
 * The Better Auth tables follow the core schema from the Better Auth docs
 * (user / session / account / verification) for the drizzle sqlite adapter.
 */
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// ------------------------------------------------------------ Better Auth

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  /**
   * Wave G: provisional (agent-signed-up, unclaimed) accounts carry an expiry
   * (~7 days from signup); bearer auth rejects keys of expired owners. NULL =
   * permanent (human-created, or claimed via the /claim approval flow — the
   * ONLY path that clears it).
   */
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    idToken: text("id_token"),
    // Better Auth scrypt hash. Set only on `credential` rows for
    // operator-provisioned reviewer accounts (Wave OA,
    // scripts/reviewer-account.mjs); users stay passwordless.
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  // One account row per (user, provider) — a user has at most one OAuth account
  // per provider. (Left in place from the credential era; harmless now.)
  (t) => [uniqueIndex("account_user_id_provider_id_unique").on(t.userId, t.providerId)],
);

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// ------------------------------------------------------------------ vaults

/** Vault registry. `id` is the Durable Object name: env.VAULT_DO.idFromName(vault.id). */
export const vault = sqliteTable(
  "vault",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** Set when the onboard flow completes; mirrored in the vault's DO meta. */
    onboardedAt: integer("onboarded_at", { mode: "timestamp_ms" }),
    /**
     * Last sync point — set at onboard-complete (the initial baseline) and on
     * every `sync {complete}`; mirrored in the vault's DO meta (last_synced_at).
     * The DO meta is the tool-facing source of truth; this column is the D1
     * control-plane mirror (like onboarded_at). Null → never synced.
     */
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    /**
     * Public read-only access (anonymous VIEWER via an unguessable token).
     * `publicEnabled` gates it; `publicTokenHash` is the SHA-256 of the 32-byte
     * token (only the hash is stored — plaintext shown once at enable/rotate);
     * `publicCreatedAt` stamps when the current token was minted. Disable clears
     * the hash; rotate swaps it (old link dies). See #lib/server/public-vault.
     */
    publicEnabled: integer("public_enabled", { mode: "boolean" }).notNull().default(false),
    publicTokenHash: text("public_token_hash"),
    publicCreatedAt: integer("public_created_at", { mode: "timestamp_ms" }),
    /**
     * The project's website (optional, http/https): the graph's centre shows
     * its favicon (decision-vault-core-favicon-or-name), cached in `vault_icon`.
     */
    website: text("website"),
    /**
     * Service provisioning: the `service_key` that created this vault, or null
     * for a vault made in the dashboard / over MCP. Service keys reach only
     * vaults where this is set (decision-service-provisioning-limits), and
     * these vaults count toward the separate service caps.
     */
    provisionedBy: text("provisioned_by"),
    /** Tenant metadata a service attached at create (JSON object of strings), or null. */
    metadataJson: text("metadata_json"),
    /** Set while archived: the vault's `bz_` keys stop working and no key can be minted. */
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("vault_owner_slug_unique").on(t.ownerId, t.slug),
    index("vault_owner_provisioned").on(t.ownerId, t.provisionedBy),
    // Public tokens resolve a vault by hash on the anonymous read path; the
    // unique index keeps that lookup fast and prevents hash collisions.
    uniqueIndex("vault_public_token_hash_unique").on(t.publicTokenHash),
  ],
);

// ------------------------------------------------------- vault icon cache

/**
 * The favicon of a vault's project website (decision-vault-core-favicon-or-
 * name), fetched by the server and cached here, apart from `vault` so a vault
 * list never loads the bytes. `data` null = the last fetch failed (the centre
 * shows the vault name); `source` is the website it was fetched for, so a
 * changed website refetches. See #lib/server/vault-icon.
 */
export const vaultIcon = sqliteTable("vault_icon", {
  vaultId: text("vault_id")
    .primaryKey()
    .references(() => vault.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  contentType: text("content_type"),
  /** The icon bytes, base64 (at most ~64 KB raw). */
  data: text("data_b64"),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
});

// -------------------------------------------------- vault membership (Wave M)

/**
 * Vault membership — the ACCESS SOURCE OF TRUTH for session users (Wave M).
 * Roles: "owner" | "editor" | "viewer" (vaultRoleSchema in @brainz/contracts).
 * Every vault creator gets an `owner` row at creation (backfilled for
 * pre-Wave-M vaults in the migration); `vault.owner_id` remains the canonical
 * creator marker but access checks go through THIS table.
 */
export const vaultMember = sqliteTable(
  "vault_member",
  {
    id: text("id").primaryKey(),
    vaultId: text("vault_id")
      .notNull()
      .references(() => vault.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("vault_member_vault_id_user_id_unique").on(t.vaultId, t.userId),
    index("vault_member_user_id").on(t.userId),
  ],
);

/**
 * Email invites to a vault (Wave M). `email` is normalized-lowercase (the
 * shared normalizeEmail choke-point); only the SHA-256 hash of the 32-byte
 * token is stored (the one-time URL is shown at create/resend and emailed);
 * tokens live 14 days; `accepted_at` stamps consumption (single-use). A new
 * invite for the same (vault, email) supersedes the pending one; the partial
 * unique index holds that to one.
 */
export const vaultInvite = sqliteTable(
  "vault_invite",
  {
    id: text("id").primaryKey(),
    vaultId: text("vault_id")
      .notNull()
      .references(() => vault.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    invitedBy: text("invited_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("vault_invite_vault_id").on(t.vaultId),
    index("vault_invite_email").on(t.email),
    uniqueIndex("vault_invite_pending_unique").on(t.vaultId, t.email).where(sql`accepted_at IS NULL`),
  ],
);

// -------------------------------------------------------- magic-link events

/**
 * Magic-link REQUESTS, counted by client IP and by email — the basis of
 * the durable, D1-backed magic-link rate limit (5/hour/email, 20/hour/IP).
 * Better Auth's own limiter is in-memory and resets per Worker instance, so it
 * can't stop mail-bombing across the fleet; this table can. Indexes on
 * (email, created_at) and (ip, created_at) keep the window counts fast.
 * A request writes one row per bucket it counts against, with the other key
 * empty: the IP first, then the email if the IP is within its limit.
 */
export const magicLinkEvent = sqliteTable(
  "magic_link_events",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    ip: text("ip").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("magic_link_events_email_created_at").on(t.email, t.createdAt),
    index("magic_link_events_ip_created_at").on(t.ip, t.createdAt),
  ],
);

// ----------------------------------------------------------- account claims

/**
 * Pending claim-to-persist requests (Wave G): an agent asks to attach its
 * provisional workspace to a human's email; the human approves via an EMAILED
 * `/claim/<token>` link. Only the SHA-256 hash of the 32-byte token is stored;
 * tokens live 24 h; a new request supersedes (deletes) the user's prior
 * pending claims; `approved_at` stamps consumption (single-use). Indexes:
 * token_hash is the lookup key (unique), user_id serves the supersede/cleanup
 * queries, email serves audit/abuse queries.
 */
export const accountClaim = sqliteTable(
  "account_claims",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    approvedAt: integer("approved_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("account_claims_user_id").on(t.userId),
    index("account_claims_email").on(t.email),
  ],
);

// ------------------------------------------------------------ signup events

/**
 * One row per successful public-MCP signup, keyed by client IP — the basis of
 * the per-IP rate limit (5 signups/hour). The (ip, created_at) index keeps the
 * window count query index-friendly.
 */
export const signupEvent = sqliteTable(
  "signup_events",
  {
    id: text("id").primaryKey(),
    ip: text("ip").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("signup_events_ip_created_at").on(t.ip, t.createdAt)],
);

// ------------------------------------------------------- public-read events

/**
 * One row per ANONYMOUS public-vault MCP READ (public vaults), keyed by client
 * IP — the basis of the per-IP rate limit on the unauthenticated read surface
 * (a public token is not a secret credential, so its /mcp reads are throttled
 * like signups). The (ip, created_at) index keeps the window count fast. Same
 * insert-then-count TOCTOU-safe pattern as signup_events.
 */
export const publicReadEvent = sqliteTable(
  "public_read_events",
  {
    id: text("id").primaryKey(),
    ip: text("ip").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("public_read_events_ip_created_at").on(t.ip, t.createdAt)],
);

// ---------------------------------------------------------------- api keys

/**
 * Per-vault API keys. Token format `bz_<32 rand>`; only the SHA-256 hash is
 * stored — the plaintext is shown exactly once at creation.
 */
export const apiKey = sqliteTable("api_key", {
  id: text("id").primaryKey(),
  vaultId: text("vault_id")
    .notNull()
    .references(() => vault.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  keyPrefix: text("key_prefix").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  /**
   * Data-plane role: `editor` (every key before service provisioning, and
   * every dashboard key) or `viewer` (read tools only; minted by a service key).
   */
  role: text("role").notNull().default("editor"),
  /** The service key that minted it, or null for a dashboard / MCP key. */
  mintedBy: text("minted_by"),
});

// ------------------------------------------------------------ service keys

/**
 * Account-level service keys (SPEC-CLOUD.md "Service provisioning"). Token
 * format `bzs_<32 rand>`; only the SHA-256 hash is stored, the plaintext is
 * shown once. `scopes_json` is a JSON array of ServiceKeyScope;
 * `vault_prefix` (nullable) is the slug prefix every vault it creates or
 * manages must start with. Revocation is soft (`revoked_at`) so the audit
 * trail keeps its key.
 */
export const serviceKey = sqliteTable(
  "service_key",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    keyPrefix: text("key_prefix").notNull(),
    /** The secret a rotate replaced: also accepted until `previous_expires_at`, then refused. */
    previousKeyHash: text("previous_key_hash").unique(),
    previousExpiresAt: integer("previous_expires_at", { mode: "timestamp_ms" }),
    scopesJson: text("scopes_json").notNull(),
    vaultPrefix: text("vault_prefix"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("service_key_user_id").on(t.userId)],
);

/**
 * The service-key audit log, one row per authenticated call (and the basis of
 * its per-key rate limit: the (service_key_id, created_at) index serves the
 * rolling-hour count). `outcome` is ok | denied | rate_limited | error. The
 * daily cron deletes rows older than SERVICE_KEY_EVENT_RETENTION_DAYS (purgeServiceKeyEvents).
 */
export const serviceKeyEvent = sqliteTable(
  "service_key_event",
  {
    id: text("id").primaryKey(),
    serviceKeyId: text("service_key_id")
      .notNull()
      .references(() => serviceKey.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    outcome: text("outcome").notNull(),
    status: integer("status"),
    vaultId: text("vault_id"),
    apiKeyId: text("api_key_id"),
    ip: text("ip"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("service_key_event_key_created_at").on(t.serviceKeyId, t.createdAt)],
);

// --------------------------------------------------- terminal device login

/**
 * Pending `brainz login` requests (SPEC-CLOUD.md "Terminal device login").
 * The device code is SHA-256 hashed; the short user code is an HMAC with the
 * auth secret, because its 34 bits could be guessed from a plain hash.
 * `status`: pending | approved | denied | used. Expired rows are deleted when
 * a new code is requested and by the daily cron.
 */
export const deviceCode = sqliteTable(
  "device_code",
  {
    deviceCodeHash: text("device_code_hash").primaryKey(),
    userCodeHash: text("user_code_hash").notNull().unique(),
    /** Self-asserted, shown on the approval screen. */
    clientName: text("client_name").notNull(),
    /** Where the request came from, shown on the approval screen. */
    ip: text("ip"),
    status: text("status").notNull().default("pending"),
    /** Who approved or denied it. */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    intervalSeconds: integer("interval_seconds").notNull(),
    lastPolledAt: integer("last_polled_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("device_code_expires_at").on(t.expiresAt), index("device_code_user_id").on(t.userId)],
);

/**
 * Account tokens a device login issued (`bzd_` + 40 base62), SHA-256 hashed.
 * Revoking one deletes its row.
 */
export const deviceToken = sqliteTable(
  "device_token",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("device_token_user_id").on(t.userId)],
);

/**
 * Rate-limit rows of the device login, one per attempt. `bucket` is
 * `start:<ip>` (codes requested) or `enter:<user id>` (codes looked up at
 * /device). Rows past the hour are deleted like expired device codes.
 */
export const deviceLoginEvent = sqliteTable(
  "device_login_event",
  {
    id: text("id").primaryKey(),
    bucket: text("bucket").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("device_login_event_bucket_created_at").on(t.bucket, t.createdAt),
    index("device_login_event_created_at").on(t.createdAt),
  ],
);

// ------------------------------------------------ dreaming spend controls

/**
 * Per-account daily ledger of operator-paid (Workers AI) dream spend. One row
 * per (vault owner, UTC day); `usd_micros` is integer micro-dollars so repeated
 * adds never drift. Written by the VaultDO after each REM step; BYOK calls are
 * never recorded. See #lib/server/dream-budget.
 */
export const dreamSpend = sqliteTable(
  "dream_spend",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** UTC `YYYY-MM-DD`. */
    day: text("day").notNull(),
    usdMicros: integer("usd_micros").notNull().default(0),
    calls: integer("calls").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })],
);

/**
 * One bring-your-own dream LLM key per user. The key is AES-GCM ciphertext
 * (BYOK_ENCRYPTION_KEY, user id as additional data); only `key_hint` is ever
 * shown back. `base_url` is set for OpenAI-compatible providers.
 */
export const llmKey = sqliteTable("llm_key", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** "anthropic" | "openai" (OpenAI-compatible). */
  provider: text("provider").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  keyHint: text("key_hint").notNull(),
  baseUrl: text("base_url"),
  model: text("model"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Operator flags flipped with `wrangler d1 execute` (no redeploy). Today:
 * `dreaming_kill_switch` = off | workers-ai | all (see apps/cloud/README.md).
 */
export const controlFlag = sqliteTable("control_flag", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// -------------------------------------------------- OAuth 2.1 (Wave OA)

/**
 * Dynamically registered OAuth clients (RFC 7591). Client-ID-metadata-document
 * clients (an https URL as client_id) are NOT stored; they are fetched at
 * authorize time. `client_secret_hash` is null for public (PKCE-only) clients.
 * `redirect_uris` is a JSON array. See #lib/server/oauth.
 */
export const oauthClient = sqliteTable("oauth_client", {
  clientId: text("client_id").primaryKey(),
  clientSecretHash: text("client_secret_hash"),
  clientName: text("client_name"),
  redirectUris: text("redirect_uris").notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  /** Last authorize-page use, or the end of a connection whose grant a vault delete took; grantless clients idle 30 days are purged. */
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
});

/**
 * Authorization codes: SHA-256 hash at rest, 5-minute TTL, single-use
 * (`used_at`). `grant_id` records the grant the exchange produced so a replayed
 * code can revoke it. `client_id` is not a foreign key (CIMD clients are URLs).
 */
export const oauthCode = sqliteTable(
  "oauth_code",
  {
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    vaultId: text("vault_id")
      .notNull()
      .references(() => vault.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    /** 1 when the authorize request carried redirect_uri, so the token request must repeat it. */
    redirectUriExplicit: integer("redirect_uri_explicit", { mode: "boolean" }).notNull().default(true),
    codeChallenge: text("code_challenge").notNull(),
    scope: text("scope").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    grantId: text("grant_id"),
    /** First replay of the used code; an exchange still in flight checks it before creating its grant. */
    replayedAt: integer("replayed_at", { mode: "timestamp_ms" }),
    /** The grant's vault scope: "single" | "selected" | "all" (see oauthGrant.vaultScope). */
    vaultScope: text("vault_scope").notNull().default("single"),
    /** JSON array of the ticked vault ids ("single"/"selected"); null for "all". `vault_id` is the first. */
    vaultIds: text("vault_ids"),
    /**
     * SHA-256 of the authorize request (user, client, redirect, PKCE challenge,
     * state): one code per request, so a duplicate Approve gets the same code.
     * Null on codes minted before migration 0015.
     */
    requestKey: text("request_key"),
    /** The code is HMAC(secret, nonce); kept so a duplicate Approve can re-derive it. */
    codeNonce: text("code_nonce"),
  },
  (t) => [uniqueIndex("oauth_code_request_key").on(t.requestKey)],
);

/**
 * One consented grant = one user × one client × a vault set. Revoking it kills
 * every token. Which vaults it covers is `vault_scope`:
 * - "single": the one `oauth_grant_vault` row (the original Wave OA shape);
 * - "selected": the `oauth_grant_vault` rows (several ticked vaults);
 * - "all": every vault the user is a member of, now or later.
 * `vault_id` is only the ANCHOR: deleting a vault first re-anchors
 * multi-vault grants onto another covered vault and deletes "single" /
 * "selected" grants left with nothing (prepareGrantsForVaultDelete); an "all"
 * grant left with nothing keeps living with a NULL anchor.
 */
export const oauthGrant = sqliteTable(
  "oauth_grant",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * The anchor vault. Nullable + SET NULL (migration 0014) so an "all"
     * grant outlives the user's last vault; "single"/"selected" grants that
     * can't be re-anchored are deleted explicitly before the vault goes.
     */
    vaultId: text("vault_id").references(() => vault.id, { onDelete: "set null" }),
    scope: text("scope").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    vaultScope: text("vault_scope").notNull().default("single"),
    /**
     * The code it was exchanged from, so a replay still revokes it after the
     * code row went with its anchor vault. Cleared by the daily cron once the
     * code's own retention is over; null on grants minted before 0023.
     */
    codeHash: text("code_hash"),
  },
  (t) => [index("oauth_grant_user_id").on(t.userId), index("oauth_grant_code_hash").on(t.codeHash)],
);

/**
 * The vaults a "single" or "selected" grant covers. Removing the user from a
 * vault deletes that vault's rows for their grants (members.ts), and a vault
 * delete cascades its rows, so a re-added member does not silently regain it.
 */
export const oauthGrantVault = sqliteTable(
  "oauth_grant_vault",
  {
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrant.id, { onDelete: "cascade" }),
    vaultId: text("vault_id")
      .notNull()
      .references(() => vault.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.grantId, t.vaultId] }), index("oauth_grant_vault_vault_id").on(t.vaultId)],
);

/**
 * Access (`bzat_`) and refresh (`bzrt_`) tokens, SHA-256 hashed. A refresh
 * token's `used_at` is stamped when it rotates; presenting it again revokes
 * the grant (reuse detection). The daily cron deletes expired tokens and
 * those of revoked grants, then dead grants (oauth.purgeExpiredOAuthState).
 */
export const oauthToken = sqliteTable(
  "oauth_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrant.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    /**
     * Hash of the refresh token this pair was issued from (null for the
     * code-exchange pair). A grace re-issue revokes the other pairs with the
     * same parent, so the refresh family never splits into parallel chains.
     */
    parentHash: text("parent_hash"),
    /** Set when a sibling pair superseded this one; presenting it later = reuse. */
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("oauth_token_grant_id").on(t.grantId), index("oauth_token_parent_hash").on(t.parentHash)],
);

/**
 * One row per dynamic client registration, keyed by client IP — the durable
 * per-IP DCR limit (record-then-count, like signup_events). Anthropic's egress
 * range is exempt. Rows past the window are purged on registration.
 */
export const oauthRegisterEvent = sqliteTable(
  "oauth_register_events",
  {
    id: text("id").primaryKey(),
    ip: text("ip").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("oauth_register_events_ip_created_at").on(t.ip, t.createdAt)],
);

// ----------------------------------------------------------- support inbox

/**
 * One row per support-inbox message (SPEC-CLOUD "Support inbox"): inbound
 * mail received by the Worker's `email` handler, outbound replies sent from
 * support@brownmatter.ai, and agent drafts awaiting approval. `message_id`
 * (bare RFC 5322 id) threads replies onto `task_id`, the support task in the
 * support vault's DO. Raw MIME and attachments live in R2 when the
 * SUPPORT_MAIL bucket is bound (`raw_key`); otherwise raw MIME up to 256 KB
 * is kept here base64-encoded (`raw_b64`). The (direction, created_at) and
 * (from_addr, created_at) indexes back the inbound/outbound rate limits.
 */
export const supportMessage = sqliteTable(
  "support_message",
  {
    id: text("id").primaryKey(),
    /** "in" | "out" | "draft" */
    direction: text("direction").notNull(),
    messageId: text("message_id"),
    taskId: text("task_id"),
    fromAddr: text("from_addr").notNull(),
    toAddr: text("to_addr").notNull(),
    /** Inbound Reply-To when it differs from From: replies go there. */
    replyTo: text("reply_to"),
    subject: text("subject").notNull().default(""),
    category: text("category"),
    /** in: task | escalated | dropped | rejected | stored · out: sent | failed · draft: draft | sent */
    disposition: text("disposition").notNull(),
    /** Drop/reject reason, or the classifier's reason. */
    note: text("note"),
    authJson: text("auth_json"),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    rawKey: text("raw_key"),
    rawB64: text("raw_b64"),
    /** Outbound/draft body (plain text). */
    bodyText: text("body_text"),
    /** Who sent or drafted it (user email, or "api key <name>"). */
    actor: text("actor"),
    size: integer("size").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("support_message_message_id").on(t.messageId),
    index("support_message_task_id").on(t.taskId, t.createdAt),
    index("support_message_from_created_at").on(t.fromAddr, t.createdAt),
    index("support_message_direction_created_at").on(t.direction, t.createdAt),
  ],
);

// ------------------------------------------------- view preferences

/**
 * Per-account view preferences (SPEC-CLOUD.md "View preferences"): one row per
 * (user, key). Keys and value shapes come from `PREF_REGISTRY` in
 * @brainz/contracts; `value_json` is the validated value, ≤ PREF_VALUE_MAX_BYTES.
 */
export const userPrefs = sqliteTable(
  "user_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    valueJson: text("value_json").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

/**
 * Fixed-window write counter for /api/prefs (one row per user): `count` writes
 * since `window_start`. See #lib/server/prefs.
 */
export const userPrefsRate = sqliteTable("user_prefs_rate", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  windowStart: integer("window_start", { mode: "timestamp_ms" }).notNull(),
  count: integer("count").notNull(),
});

// --------------------------------------------------- decision inbox + push

/**
 * Which decision requests are pending, per vault (SPEC-CLOUD.md "Decision
 * inbox"): ids (which have words from the request's title)
 * and times only, the rest stays in the vault. Derived: each
 * VaultDO replaces its own rows whenever its pending set changes, so the inbox
 * and badge don't have to ask every vault.
 */
export const pendingDecision = sqliteTable(
  "pending_decision",
  {
    vaultId: text("vault_id")
      .notNull()
      .references(() => vault.id, { onDelete: "cascade" }),
    decisionId: text("decision_id").notNull(),
    askedAt: text("asked_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.vaultId, t.decisionId] })],
);

/** Vaults whose `pending_decision` rows are there; the inbox asks any other vault itself. */
export const inboxIndexed = sqliteTable("inbox_indexed", {
  vaultId: text("vault_id")
    .primaryKey()
    .references(() => vault.id, { onDelete: "cascade" }),
});

/** "Ask me later" and "Hold": a request hidden from one user's inbox until a time, or (`until` null) until they release it. */
export const decisionLater = sqliteTable(
  "decision_later",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    vaultId: text("vault_id")
      .notNull()
      .references(() => vault.id, { onDelete: "cascade" }),
    decisionId: text("decision_id").notNull(),
    until: integer("until", { mode: "timestamp_ms" }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.vaultId, t.decisionId] }),
    index("decision_later_vault_id").on(t.vaultId, t.decisionId),
  ],
);

/** A browser that gets Web Push notifications. `id` is the SHA-256 of the endpoint. */
export const pushSubscription = sqliteTable(
  "push_subscription",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    label: text("label").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("push_subscription_user_id").on(t.userId)],
);
