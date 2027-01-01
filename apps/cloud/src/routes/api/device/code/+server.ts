/**
 * POST /api/device/code — start a terminal device login (SPEC-CLOUD.md
 * "Terminal device login"). No auth: the answer is worth nothing until a
 * signed-in person approves its user code at /device. Rate-limited per IP.
 */
import { json } from "@sveltejs/kit";
import { deviceCodeRequestSchema } from "@brainz/contracts";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { isProductionEnv, resolveSecret } from "#lib/server/auth.ts";
import { startDeviceLogin } from "#lib/server/device-login.ts";
import { issuerFor } from "#lib/server/oauth.ts";
import { resolveRateLimitIp } from "#lib/server/rate-limit.ts";

export const POST = guarded(async (event) => {
  const { env } = requirePlatform(event);
  const { clientName } = await parseBody(event, deviceCodeRequestSchema);
  const ip = event.request.headers.get("cf-connecting-ip");
  // A missing edge header is refused in production, never pooled in one bucket.
  if (!resolveRateLimitIp(ip, isProductionEnv(env)).ok) {
    throw new HttpError(429, "too many login requests; try again later");
  }
  const body = await startDeviceLogin(env.DB, {
    clientName,
    ip,
    bucketIp: ip ?? "local",
    issuer: issuerFor(env.BETTER_AUTH_URL, event.url.origin),
    secret: resolveSecret(env),
    now: new Date(),
  });
  return json(body, { headers: { "cache-control": "no-store" } });
});
