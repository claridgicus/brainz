/**
 * /api/device/token — the client's side of a terminal device login
 * (SPEC-CLOUD.md "Terminal device login").
 * POST `{device_code}`: one poll. 200 with the `bzd_` token, once, after
 *   approval; otherwise a 400 with an RFC 8628 error code.
 * DELETE (bearer `bzd_`): log out, revoking the presented token. 401 when it
 *   is already revoked.
 */
import { json } from "@sveltejs/kit";
import { deviceTokenRequestSchema } from "@brainz/contracts";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { pollDeviceLogin, resolveDeviceToken, revokeDeviceToken } from "#lib/server/device-login.ts";

export const POST = guarded(async (event) => {
  const { device_code } = await parseBody(event, deviceTokenRequestSchema);
  const result = await pollDeviceLogin(requirePlatform(event).env.DB, device_code, new Date());
  return json(result.body, { status: result.ok ? 200 : 400, headers: { "cache-control": "no-store" } });
});

export const DELETE = guarded(async (event) => {
  const account = await resolveDeviceToken(event);
  if (!account) throw new HttpError(401, "authentication required");
  await revokeDeviceToken(requirePlatform(event).env.DB, account.id, account.tokenId);
  return new Response(null, { status: 204 });
});
