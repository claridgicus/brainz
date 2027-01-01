/**
 * DELETE /api/account/device-tokens/:tokenId — session only: sign one of the
 * caller's devices out. Its token stops working at once. 404 when it isn't
 * theirs or is already gone.
 */
import { guarded, HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { revokeDeviceToken } from "#lib/server/device-login.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const DELETE = guarded(async (event) => {
  const user = requireUser(event);
  const revoked = await revokeDeviceToken(requirePlatform(event).env.DB, user.id, event.params.tokenId ?? "");
  if (!revoked) throw new HttpError(404, "device not found");
  return new Response(null, { status: 204 });
});
