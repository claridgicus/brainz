/**
 * /account — the signed-in user's account page. Today it holds "Connected
 * apps": the OAuth grants the user gave Claude, ChatGPT, Claude Code and other
 * MCP clients, with a Revoke button each (SPEC-CLOUD "Connected apps"). A
 * grant belongs to the user, not to one vault, so the list lives here; vault
 * settings shows the same list filtered to that vault. It also holds "Service
 * keys" (`bzs_…`, SPEC-CLOUD "Service provisioning"), "Signed-in devices"
 * (`brainz login` tokens, SPEC-CLOUD "Terminal device login") and
 * "Notifications" (the devices that get decision notifications). /settings
 * redirects here.
 */
import { error, fail } from "@sveltejs/kit";
import type { ConnectedApp, DeviceToken, ServiceKey } from "@brainz/contracts";
import { createApi } from "#lib/api.ts";
import { listDeviceTokens, revokeDeviceToken } from "#lib/server/device-login.ts";
import { listConnectedApps, revokeConnectedApp } from "#lib/server/oauth.ts";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, platform, fetch }) => {
  // The (app) layout already sent anonymous visitors to /login.
  if (!locals.user || !platform) error(404, "Not found");
  let apps: ConnectedApp[] | null = null;
  try {
    apps = await listConnectedApps(platform.env.DB, locals.user.id, new Date());
  } catch (err) {
    console.error("connected apps load failed:", err);
  }
  let devices: DeviceToken[] | null = null;
  try {
    devices = await listDeviceTokens(platform.env.DB, locals.user.id);
  } catch (err) {
    console.error("device tokens load failed:", err);
  }
  // Best effort, like the apps: null renders an inline error in the section.
  const serviceKeys = await createApi(fetch)
    .listServiceKeys()
    .catch(() => null as ServiceKey[] | null);
  const push = await createApi(fetch)
    .pushDevices()
    .catch(() => null);
  return { apps, devices, serviceKeys, push };
};

export const actions: Actions = {
  /** Revoke one of the caller's grants; every token it issued stops working at once. */
  revoke: async ({ request, locals, platform }) => {
    // Actions don't run the layout load: guard the session here.
    if (!locals.user || !platform) return fail(401, { error: "Sign in again to revoke an app." });
    const grantId = String((await request.formData()).get("grantId") ?? "");
    if (!grantId) return fail(400, { error: "Missing app." });
    const revoked = await revokeConnectedApp(platform.env.DB, locals.user.id, grantId, new Date());
    if (!revoked) return fail(404, { grantId, error: "That app is no longer connected." });
    return { revoked: grantId };
  },
  /** Sign one of the caller's devices out; its token stops working at once. */
  revokeDevice: async ({ request, locals, platform }) => {
    if (!locals.user || !platform) return fail(401, { deviceError: "Sign in again to revoke a device." });
    const tokenId = String((await request.formData()).get("tokenId") ?? "");
    if (!tokenId) return fail(400, { deviceError: "Missing device." });
    const revoked = await revokeDeviceToken(platform.env.DB, locals.user.id, tokenId);
    if (!revoked) return fail(404, { deviceError: "That device is no longer signed in." });
    return { deviceRevoked: tokenId };
  },
};
