/** DELETE /api/push/:id — session only: stop notifying one of the caller's devices. Idempotent. */
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { deletePushDevice, type InboxDb } from "#lib/server/push.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const DELETE = guarded(async (event) => {
  const user = requireUser(event);
  await deletePushDevice(requirePlatform(event).env.DB as unknown as InboxDb, user.id, event.params.id!);
  return new Response(null, { status: 204 });
});
