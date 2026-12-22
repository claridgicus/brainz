// Ambient types for the workerd-only built-in modules the app imports.
// `cloudflare:email` provides `EmailMessage` for the Cloudflare `send_email` binding used by the
// mailer (src/lib/server/mailer.ts). This file intentionally has NO top-level
// import/export so it is a *script* (global) — a `declare module` here is
// visible program-wide.
//
// We declare it locally instead of adding `/// <reference types=
// "@cloudflare/workers-types" />`, which would pull the full Workers global
// surface into scope and shadow DOM globals (fetch / ReadableStream /
// EmailMessage) that the SvelteKit app and d3 depend on.
declare module "cloudflare:email" {
  export class EmailMessage {
    constructor(from: string, to: string, raw: ReadableStream | string);
  }
}

// Bindings and `waitUntil` for the current request; only
// src/lib/server/platform.ts imports it, and it types `env` as CloudEnv.
declare module "cloudflare:workers" {
  export const env: unknown;
  export function waitUntil(promise: Promise<unknown>): void;
}
