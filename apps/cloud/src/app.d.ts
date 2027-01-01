// Ambient types for the SvelteKit app (backend-owned; see SPEC-CLOUD.md).
// The workerd-only `cloudflare:email` module is declared in
// src/cloudflare-email.d.ts (a script-scope ambient file so the module
// declaration is global).
import type { createAuth } from "#lib/server/auth.ts";

/** Cloudflare bindings + secrets available on `event.platform.env`. */
export interface CloudEnv {
  /** D1 control plane (auth tables, vault registry, API keys). */
  DB: import("@cloudflare/workers-types").D1Database;
  /** One Durable Object per vault (DO SQLite data plane). */
  VAULT_DO: import("@cloudflare/workers-types").DurableObjectNamespace;
  /** Workers AI (embeddings: @cf/baai/bge-base-en-v1.5). */
  AI: import("@cloudflare/workers-types").Ai;
  ASSETS: import("@cloudflare/workers-types").Fetcher;
  /**
   * Worker version metadata (wrangler.jsonc `version_metadata`): `id` is the
   * deployed version, sent as `x-brainz-version` for the deploy smoke check.
   * Absent in local dev/tests.
   */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  /**
   * Workers Analytics Engine dataset for first-party page-view counts
   * (wrangler.jsonc `analytics_engine_datasets`; see #lib/server/page-views).
   * Absent in local dev/tests: nothing is counted.
   */
  PAGE_VIEWS?: import("@cloudflare/workers-types").AnalyticsEngineDataset;
  /**
   * Cloudflare `send_email` binding (Email Routing → MailChannels). Present in
   * production (wrangler.jsonc); absent in local dev/tests, where the mailer
   * factory falls back to DevMailer.
   */
  SEND_EMAIL?: import("@cloudflare/workers-types").SendEmail;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Dreaming: USD per account per UTC day for operator-paid (Workers AI) dreams. Default 1. */
  DREAM_DAILY_USD_PER_ACCOUNT?: string;
  /** Dreaming kill-switch override: `1`/`true`/`workers-ai` or `all` (see README). */
  DREAMING_AI_DISABLED?: string;
  /** Secret the AES-GCM key for stored BYOK dream LLM keys is derived from. */
  BYOK_ENCRYPTION_KEY?: string;
  /** OAuth refresh-reuse grace window in seconds (default 60; the E2E shortens it). */
  OAUTH_REFRESH_GRACE_SECONDS?: string;
  /** Most vaults one account may own (default 20; see #lib/server/vaults). */
  MAX_VAULTS_PER_USER?: string;
  /** Most vaults one account may create per rolling hour (default 10). */
  VAULT_CREATE_RATE_LIMIT?: string;
  /** Most SERVICE vaults one account may own, counted apart from personal vaults (default 500; #lib/server/service-keys). */
  SERVICE_MAX_VAULTS_PER_USER?: string;
  /** Most service vaults one account may create per rolling hour (default 60). */
  SERVICE_VAULT_CREATE_RATE_LIMIT?: string;
  /** Most calls one `bzs_` service key may make per rolling hour (default 600). */
  SERVICE_KEY_RATE_LIMIT?: string;
  /** OpenAI plugin-portal domain-verification token served at `/.well-known/openai-apps-challenge` (unset → 404). */
  OPENAI_APPS_CHALLENGE?: string;
  /** Support inbox: vault id whose tasks hold support@ threads (unset → every message is forwarded). */
  SUPPORT_VAULT_ID?: string;
  /** Support inbox escalation destination (a verified Email Routing address; default james@plutocracy.io). */
  SUPPORT_ESCALATE_TO?: string;
  /** Support inbox auto-send policy: comma list of categories agents may send for (only `howto` is honored). Unset = off. */
  SUPPORT_AUTOSEND_CATEGORIES?: string;
  /** Web Push (VAPID) key pair, base64url. Both unset = notifications off (#lib/server/push). */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** Contact for push services (default mailto:support@brownmatter.ai). */
  VAPID_SUBJECT?: string;
  /** Local tests only: one more origin a push endpoint may have. Never set in production. */
  PUSH_TEST_ORIGIN?: string;
  /** Optional R2 bucket for raw support mail + attachments (absent → raw MIME ≤256 KB in D1, attachments metadata-only). */
  SUPPORT_MAIL?: import("@cloudflare/workers-types").R2Bucket;
}

type Auth = ReturnType<typeof createAuth>;
type SessionData = Auth["$Infer"]["Session"];

declare global {
  namespace App {
    interface Locals {
      /** Per-request Better Auth instance (bound to this request's D1). */
      auth: Auth;
      session: SessionData["session"] | null;
      user: SessionData["user"] | null;
    }
    interface Platform {
      env: CloudEnv;
      context: { waitUntil(promise: Promise<unknown>): void };
      cf?: unknown;
    }
    // interface Error {}
    // interface PageData {}
    // interface PageState {}
  }
}

export {};
