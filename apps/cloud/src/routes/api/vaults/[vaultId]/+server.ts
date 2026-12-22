/**
 * GET/PATCH/DELETE /api/vaults/:vaultId.
 * GET: any member (or the vault's bearer key, which reads as role "editor").
 * PATCH/DELETE: OWNER role, session only (Wave M role gates).
 * PATCH renaming a PERSONAL vault into an active service key's reserved
 * prefix is a 409 that names no vault, checked inside the UPDATE itself
 * (SPEC-CLOUD.md "Reserved prefixes"), so a service key's 409 can never
 * reveal a personal vault.
 * DELETE destroys the vault's DO storage and cascades api keys + members.
 */
import { json } from "@sveltejs/kit";
import { vaultUpdateRequestSchema } from "@brainz/contracts";
import { slugify } from "@brainz/engine";
import { and, count, eq, ne } from "drizzle-orm";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import { prepareGrantsForVaultDelete } from "#lib/server/oauth.ts";
import { deleteVaultPrefs, type PrefsDb } from "#lib/server/prefs.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { reservedSlugError, SLUG_IN_ACTIVE_SERVICE_PREFIX } from "#lib/server/vaults.ts";
import { normalizeWebsite } from "#lib/server/vault-icon.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

async function memberCountOf(db: ReturnType<typeof createDb>, vaultId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(schema.vaultMember)
    .where(eq(schema.vaultMember.vaultId, vaultId));
  return rows[0]?.n ?? 1;
}

export const GET = guarded(async (event) => {
  const { vault, role } = await requireVaultAccess(event, event.params.vaultId!);
  const db = createDb(requirePlatform(event).env.DB);
  return json({
    id: vault.id,
    slug: vault.slug,
    name: vault.name,
    createdAt: vault.createdAt.toISOString(),
    role,
    memberCount: await memberCountOf(db, vault.id),
    website: vault.website ?? null,
  });
});

export const PATCH = guarded(async (event) => {
  const { vault, role } = await requireVaultAccess(event, event.params.vaultId!, {
    sessionOnly: true,
    role: "owner",
  });
  const body = await parseBody(event, vaultUpdateRequestSchema);
  const db = createDb(requirePlatform(event).env.DB);

  const name = body.name ?? vault.name;
  let slug = vault.slug;
  if (body.slug !== undefined) {
    slug = slugify(body.slug);
    if (!slug) throw new HttpError(400, "could not derive a slug");
    const clash = await db
      .select({ id: schema.vault.id })
      .from(schema.vault)
      .where(
        and(
          eq(schema.vault.ownerId, vault.ownerId),
          eq(schema.vault.slug, slug),
          ne(schema.vault.id, vault.id),
        ),
      )
      .limit(1);
    if (clash.length > 0) throw new HttpError(409, `a vault with slug "${slug}" already exists`);
  }

  let website = vault.website ?? null;
  if (body.website !== undefined) {
    const w = normalizeWebsite(body.website);
    if ("error" in w) throw new HttpError(400, w.error);
    website = w.website;
  }

  // A personal vault moving to a new slug may not enter a reserved range; a
  // service vault (the owner's own) and an unchanged slug are not checked.
  const guardRange = slug !== vault.slug && vault.provisionedBy === null;
  const d1 = requirePlatform(event).env.DB;
  await d1
    .prepare(
      `UPDATE vault SET name = ?, slug = ?, website = ? WHERE id = ?${guardRange ? ` AND NOT ${SLUG_IN_ACTIVE_SERVICE_PREFIX}` : ""}`,
    )
    .bind(name, slug, website, vault.id, ...(guardRange ? [vault.ownerId, slug] : []))
    .run();
  if (guardRange) {
    const [after] = await db.select({ slug: schema.vault.slug }).from(schema.vault).where(eq(schema.vault.id, vault.id));
    if (after?.slug !== slug) {
      throw reservedSlugError(slug);
    }
  }
  return json({
    id: vault.id,
    slug,
    name,
    createdAt: vault.createdAt.toISOString(),
    role,
    memberCount: await memberCountOf(db, vault.id),
    website,
  });
});

export const DELETE = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, {
    sessionOnly: true,
    role: "owner",
  });
  const platform = requirePlatform(event);
  const db = createDb(platform.env.DB);
  // Destroy DO storage first, then the control-plane rows (keys, members, and
  // invites cascade with the vault row).
  await vaultClient(platform.env.VAULT_DO, vault.id).destroy();
  // OAuth grants anchored on this vault: multi-vault grants move to another
  // vault they cover; single/selected grants left with nothing are deleted;
  // an "all" grant left with nothing lives on (anchor → NULL).
  await prepareGrantsForVaultDelete(platform.env.DB, vault.id);
  // Everyone's view preferences for this vault go with it.
  await deleteVaultPrefs(platform.env.DB as unknown as PrefsDb, vault.id);
  await db.delete(schema.vault).where(eq(schema.vault.id, vault.id));
  return new Response(null, { status: 204 });
});
