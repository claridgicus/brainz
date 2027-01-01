/**
 * GET /api/account/device-tokens — session only: the devices signed in to the
 * caller's account with `brainz login`, newest first (SPEC-CLOUD.md "Terminal
 * device login"). A device token can't list the others.
 */
import { json } from "@sveltejs/kit";
import type { DeviceTokenListResponse } from "@brainz/contracts";
import { guarded, requirePlatform } from "#lib/server/api-util.ts";
import { listDeviceTokens } from "#lib/server/device-login.ts";
import { requireUser } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const body: DeviceTokenListResponse = { tokens: await listDeviceTokens(requirePlatform(event).env.DB, user.id) };
  return json(body);
});
