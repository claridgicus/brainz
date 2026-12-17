/**
 * GET /api/account/connected-apps — session only: the caller's live OAuth
 * grants (the apps connected to their account), newest first. See SPEC-CLOUD
 * "Connected apps".
 */
import { json } from "@sveltejs/kit";
import type { ConnectedAppsResponse } from "@brainz/contracts";
import { guarded, requirePlatform } from "$lib/server/api-util";
import { listConnectedApps } from "$lib/server/oauth";
import { requireUser } from "$lib/server/vault-access";

export const GET = guarded(async (event) => {
  const user = requireUser(event);
  const body: ConnectedAppsResponse = {
    apps: await listConnectedApps(requirePlatform(event).env.DB, user.id, new Date()),
  };
  return json(body);
});
