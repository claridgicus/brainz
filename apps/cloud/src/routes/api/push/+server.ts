/**
 * /api/push — session only: the devices the account gets notifications on
 * (SPEC-CLOUD.md "Decision inbox"). GET lists them with the key to subscribe
 * with; POST turns the calling browser on.
 */
import { json } from "@sveltejs/kit";
import { pushSubscribeRequestSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { listPushDevices, pushPublicKey, savePushDevice, type InboxDb } from "#lib/server/push.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const { env } = requirePlatform(event);
  return json({ publicKey: pushPublicKey(env), devices: await listPushDevices(env.DB as unknown as InboxDb, user.id) });
});

export const POST = guarded(async (event) => {
  const user = requireUser(event);
  const { env } = requirePlatform(event);
  const body = await parseBody(event, pushSubscribeRequestSchema);
  await savePushDevice(env.DB as unknown as InboxDb, env, user.id, body, new Date());
  return new Response(null, { status: 204 });
});
