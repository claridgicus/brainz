/**
 * POST / DELETE /api/service/vaults/:vaultId/archive (bearer `bzs_`,
 * `vaults:create`) — archive / unarchive a service vault. While archived its
 * `bz_` keys are refused (401 on REST and /mcp) and no key can be minted; the
 * content is kept, and the owner still reaches it in the dashboard.
 * Idempotent: both return the vault.
 */
import { json } from "@sveltejs/kit";
import { and, eq, sql } from "drizzle-orm";
import { HttpError } from "#lib/server/api-util.ts";
import { schema } from "#lib/server/db.ts";
import { requireServiceVault, serviceRoute, serviceVaultToWire } from "#lib/server/service-keys.ts";

function setArchived(archived: boolean) {
  return serviceRoute(archived ? "vaults.archive" : "vaults.unarchive", "vaults:create", async (call, event) => {
    const vault = await requireServiceVault(call, event.params.vaultId!);
    const archivedAt = archived ? (vault.archivedAt ?? new Date()) : null;
    // The write re-checks ownership and the slug: an archive in flight while its
    // account is removed, or the vault renamed out of the key's prefix, would
    // otherwise lock out the owners who stay.
    const saved = await call.db
      .update(schema.vault)
      .set({ archivedAt })
      .where(
        and(
          eq(schema.vault.id, vault.id),
          eq(schema.vault.slug, vault.slug),
          sql`EXISTS (SELECT 1 FROM vault_member m
                       WHERE m.vault_id = ${vault.id} AND m.user_id = ${call.userId} AND m.role = 'owner')`,
        ),
      )
      .returning({ id: schema.vault.id });
    if (saved.length === 0) {
      await requireServiceVault(call, vault.id); // 404 when it may no longer manage the vault
      throw new HttpError(409, "this vault changed meanwhile; try again");
    }
    return json(serviceVaultToWire({ ...vault, archivedAt }));
  });
}

export const POST = setArchived(true);
export const DELETE = setArchived(false);
