/** GET /api/service/vaults/:vaultId (bearer `bzs_`, `vaults:read-meta`) — one service vault's metadata. */
import { json } from "@sveltejs/kit";
import { requireServiceVault, serviceRoute, serviceVaultToWire } from "#lib/server/service-keys.ts";

export const GET = serviceRoute("vaults.get", "vaults:read-meta", async (call, event) =>
  json(serviceVaultToWire(await requireServiceVault(call, event.params.vaultId!))),
);
