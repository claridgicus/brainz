/**
 * GET /api/service/self (bearer `bzs_` only, any scope) — what the presented
 * service key may do: its scopes and vault prefix (SPEC-CLOUD.md "Service
 * provisioning").
 */
import { json } from "@sveltejs/kit";
import { serviceRoute } from "#lib/server/service-keys.ts";

export const GET = serviceRoute("self", null, async (call) =>
  json({
    keyId: call.key.id,
    name: call.key.name,
    scopes: call.scopes,
    vaultPrefix: call.key.vaultPrefix ?? null,
  }),
);
