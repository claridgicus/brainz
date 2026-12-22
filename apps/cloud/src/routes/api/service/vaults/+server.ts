/**
 * Service vaults (bearer `bzs_` only; SPEC-CLOUD.md "Service provisioning").
 *
 * - GET  (`vaults:read-meta`) — the service vaults this key may manage:
 *   the account's vaults created through any of its service keys, inside the
 *   key's prefix. Metadata only, never content.
 * - POST (`vaults:create`) `{name, slug?, metadata?}` — create a vault owned by
 *   the key's account. The slug (given, or derived from the name) must start
 *   with the key's prefix (403 otherwise; a key minted before prefixes were
 *   required has none and creates nothing). The prefix range is reserved for
 *   service vaults, so a 409 here only ever names a vault this key could
 *   list, never a personal one. Service caps apply, counted apart from
 *   personal vaults (decision-service-provisioning-limits).
 */
import { json } from "@sveltejs/kit";
import { serviceVaultCreateRequestSchema } from "@brainz/contracts";
import { slugify } from "@brainz/engine";
import { HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import {
  listServiceVaults,
  serviceRoute,
  serviceVaultLimitsFromEnv,
  serviceVaultToWire,
  slugMatchesPrefix,
} from "#lib/server/service-keys.ts";
import { createVault } from "#lib/server/vaults.ts";

export const GET = serviceRoute("vaults.list", "vaults:read-meta", async (call) =>
  json({ vaults: (await listServiceVaults(call)).map(serviceVaultToWire) }),
);

export const POST = serviceRoute("vaults.create", "vaults:create", async (call, event) => {
  const body = await parseBody(event, serviceVaultCreateRequestSchema);
  const prefix = call.key.vaultPrefix ?? null;
  const slug = slugify(body.slug ?? body.name);
  if (!slug) throw new HttpError(400, "could not derive a slug");
  if (!prefix) {
    throw new HttpError(403, "forbidden: this service key has no vault prefix; mint a new key with one");
  }
  if (!slugMatchesPrefix(slug, prefix)) {
    throw new HttpError(403, `forbidden: this service key may only create vaults whose slug starts with "${prefix}"`);
  }
  const { env } = requirePlatform(event);
  const vault = await createVault(env.DB, call.userId, { name: body.name, slug }, {
    limits: serviceVaultLimitsFromEnv(env),
    provisionedBy: call.key.id,
    metadata: body.metadata,
  });
  call.vaultId = vault.id;
  return json(serviceVaultToWire(vault), { status: 201 });
});
