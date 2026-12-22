/**
 * DELETE /api/account/connected-apps/:grantId — session only: disconnect one
 * of the caller's apps. Revokes the grant, so every token it issued stops
 * working at once. 404 when the grant isn't the caller's or is already gone.
 */
import { HttpError, guarded, requirePlatform } from "#lib/server/api-util.ts";
import { revokeConnectedApp } from "#lib/server/oauth.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const DELETE = guarded(async (event) => {
  const user = requireUser(event);
  const grantId = event.params.grantId ?? "";
  const revoked = await revokeConnectedApp(requirePlatform(event).env.DB, user.id, grantId, new Date());
  if (!revoked) throw new HttpError(404, "connected app not found");
  return new Response(null, { status: 204 });
});
