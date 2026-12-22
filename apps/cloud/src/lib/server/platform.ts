import { env, waitUntil } from "cloudflare:workers";

/**
 * The request's `event.platform`. adapter-cloudflare 8 stopped passing one to
 * SvelteKit (bindings come from `cloudflare:workers` instead), so
 * hooks.server.ts puts this on the event before anything reads it. Routes and
 * helpers keep taking their bindings from the event, which is also how the
 * tests hand them fakes.
 *
 * Only hooks.server.ts may import this file: `cloudflare:workers` exists in
 * workerd and under the adapter's dev stub, not in vitest.
 */
export function workerPlatform(request: Request): App.Platform {
  return {
    env: env as App.Platform["env"],
    context: { waitUntil },
    cf: (request as Request & { cf?: unknown }).cf,
  };
}
