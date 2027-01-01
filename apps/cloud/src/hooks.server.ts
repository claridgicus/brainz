import { building } from "$app/env";
import type { Handle } from "@sveltejs/kit/hooks";
import { svelteKitHandler } from "better-auth/svelte-kit";
import { createAuth, isProductionEnv } from "#lib/server/auth.ts";
import { createDb } from "#lib/server/db.ts";
import {
  guardDepsFromDb,
  guardMagicLinkRequest,
  MAGIC_LINK_REQUEST_PATH,
  throttleResponse,
} from "#lib/server/magic-link-guard.ts";
import { isCrossSiteFormPost } from "#lib/server/oauth.ts";
import {
  gatePasswordSignIn,
  PASSWORD_SIGN_IN_PATH,
  recordPasswordFailure,
} from "#lib/server/reviewer-login.ts";
import { NAV_PING_PATH, recordNavPing, recordPageView } from "#lib/server/page-views.ts";
import { workerPlatform } from "#lib/server/platform.ts";
import { resolveRateLimitIp } from "#lib/server/rate-limit.ts";
import { withVersionHeader } from "#lib/server/version-header.ts";

/**
 * Anti-clickjacking (Wave OA): no page of the app is meant to be framed, and
 * the consent page must never be. Applied to every HTML document.
 *
 * Referrer-Policy: Cloudflare logs request headers, and some of our URLs carry
 * a secret (`/device?code=`, `/claim/<token>`), so later requests name only the
 * origin. Not `no-referrer`: with it browsers send `Origin: null` on form
 * POSTs, which isCrossSiteFormPost refuses.
 */
function withDocumentHeaders(response: Response): Response {
  if (!(response.headers.get("content-type") ?? "").includes("text/html")) return response;
  const set = (h: Headers) => {
    h.set("x-frame-options", "DENY");
    h.set("referrer-policy", "strict-origin");
    if (!h.has("content-security-policy")) h.set("content-security-policy", "frame-ancestors 'none'");
  };
  try {
    set(response.headers);
    return response;
  } catch {
    // Immutable headers (e.g. a passed-through fetch response): copy.
    const copy = new Response(response.body, response);
    set(copy.headers);
    return copy;
  }
}

/** Extract the email from a magic-link request body without consuming it. */
async function readMagicLinkEmail(request: Request): Promise<string | null> {
  try {
    const body = (await request.clone().json()) as { email?: unknown };
    return typeof body.email === "string" ? body.email : null;
  } catch {
    return null;
  }
}

const appHandle: Handle = async ({ event, resolve }) => {
  // CSRF: SvelteKit's built-in cross-site form-POST check is switched off in
  // vite.config.ts (it can't exempt the OAuth token/revoke endpoints), so
  // the same rule is enforced here for every other path.
  if (isCrossSiteFormPost(event.request, event.url)) {
    return new Response(`Cross-site ${event.request.method} form submissions are forbidden`, {
      status: 403,
    });
  }

  if (building || !event.platform?.env) {
    // Prerender/build: no Cloudflare bindings to wire up.
    return resolve(event);
  }

  const auth = createAuth(event.platform.env);
  event.locals.auth = auth;
  event.locals.session = null;
  event.locals.user = null;

  // Durable (D1-backed) rate limit on the magic-link request path — survives
  // per-request Worker instances (Better Auth's in-memory limiter does not).
  if (event.request.method === "POST" && event.url.pathname === MAGIC_LINK_REQUEST_PATH) {
    const email = await readMagicLinkEmail(event.request);
    if (email) {
      // Fail closed on a missing cf-connecting-ip in production (audit LOW):
      // header-less traffic must not share one permissive "local" bucket that a
      // single actor could exhaust to DoS every other header-less client.
      const resolvedIp = resolveRateLimitIp(
        event.request.headers.get("cf-connecting-ip"),
        isProductionEnv(event.platform.env),
      );
      if (!resolvedIp.ok) return throttleResponse();
      const { throttled } = await guardMagicLinkRequest(
        guardDepsFromDb(createDb(event.platform.env.DB)),
        { email, ip: resolvedIp.ip },
      );
      if (throttled) return throttleResponse();
    }
  }

  // Password sign-in is for operator-provisioned reviewer accounts only: the
  // durable failure limit and the credential allow-list run BEFORE Better
  // Auth, so random attempts never reach its scrypt; a rejection by Better
  // Auth (wrong password) is recorded after it answers. Successes are never
  // counted (see #lib/server/reviewer-login).
  let passwordAttempt: { email: string; ip: string } | null = null;
  if (event.request.method === "POST" && event.url.pathname === PASSWORD_SIGN_IN_PATH) {
    const email = await readMagicLinkEmail(event.request);
    if (email) {
      const resolvedIp = resolveRateLimitIp(
        event.request.headers.get("cf-connecting-ip"),
        isProductionEnv(event.platform.env),
      );
      if (!resolvedIp.ok) return throttleResponse();
      const blocked = await gatePasswordSignIn(
        { db: event.platform.env.DB, guard: guardDepsFromDb(createDb(event.platform.env.DB)) },
        { email, ip: resolvedIp.ip },
      );
      if (blocked) return blocked;
      passwordAttempt = { email, ip: resolvedIp.ip };
    }
  }

  // Resolve the cookie session (skip when there are no cookies at all —
  // e.g. bearer-authenticated API/MCP calls).
  if (event.request.headers.get("cookie")) {
    const session = await auth.api.getSession({ headers: event.request.headers });
    if (session) {
      event.locals.session = session.session;
      event.locals.user = session.user;
    }
  }

  const response = await svelteKitHandler({ event, resolve, auth, building });
  if (passwordAttempt && response.status >= 400) {
    await recordPasswordFailure(guardDepsFromDb(createDb(event.platform.env.DB)), passwordAttempt);
  }
  return withDocumentHeaders(response);
};

/**
 * Every response names the Worker version that served it (see
 * version-header.ts), and each HTML page served is counted first-party
 * (see page-views.ts; best-effort, never alters or fails the response).
 * The page-change ping (`POST /_pv`) is answered here, before sessions or
 * routing: it reads no cookie and touches no database (hooks.server.test.ts).
 */
export const handle: Handle = async (input) => {
  const { event } = input;
  // Prerender/build has no bindings (reading them throws there).
  // SvelteKit types `platform` read-only, but it is a plain property.
  if (!building) (event as { platform?: App.Platform }).platform = workerPlatform(event.request);
  const versionId = event.platform?.env?.CF_VERSION_METADATA?.id;
  if (event.request.method === "POST" && event.url.pathname === NAV_PING_PATH) {
    const answer = await recordNavPing(event.platform?.env?.PAGE_VIEWS, { request: event.request, cf: event.platform?.cf });
    return withVersionHeader(answer, versionId);
  }
  const response = withVersionHeader(await appHandle(input), versionId);
  if (!building) {
    recordPageView(event.platform?.env?.PAGE_VIEWS, {
      request: event.request,
      response,
      routeId: event.route.id,
      cf: event.platform?.cf,
    });
  }
  return response;
};
