/**
 * POST / DELETE /api/service/vaults/:vaultId/archive (bearer `bzs_`,
 * `vaults:create`) — archive / unarchive a service vault. While archived its
 * `bz_` keys are refused (401 on REST and /mcp) and no key can be minted; the
 * content is kept, and the owner still reaches it in the dashboard.
 * Idempotent: both return the vault.
 */
import { json } from "@sveltejs/kit";
import { eq } from "drizzle-orm";
import { schema } from "#lib/server/db.ts";
import { requireServiceVault, serviceRoute, serviceVaultToWire } from "#lib/server/service-keys.ts";

function setArchived(archived: boolean) {
  return serviceRoute(archived ? "vaults.archive" : "vaults.unarchive", "vaults:create", async (call, event) => {
    const vault = await requireServiceVault(call, event.params.vaultId!);
    const archivedAt = archived ? (vault.archivedAt ?? new Date()) : null;
    await call.db.update(schema.vault).set({ archivedAt }).where(eq(schema.vault.id, vault.id));
    return json(serviceVaultToWire({ ...vault, archivedAt }));
  });
}

export const POST = setArchived(true);
export const DELETE = setArchived(false);
