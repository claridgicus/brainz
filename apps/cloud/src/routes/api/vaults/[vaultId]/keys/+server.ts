/**
 * GET/POST /api/vaults/:vaultId/keys — session or `bzd_` device token (keys can't mint keys),
 * OWNER role only (Wave M: key management is owner-only; editors/viewers get
 * 403). POST is the ONLY place the plaintext `bz_` key ever appears.
 */
import { json } from "@sveltejs/kit";
import { apiKeyCreateRequestSchema } from "@brainz/contracts";
import { eq } from "drizzle-orm";
import { generateApiKey, hashApiKey, keyPrefixOf } from "#lib/server/api-keys.ts";
import { guarded, HttpError, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import { requireAccount, requireVaultAccess } from "#lib/server/vault-access.ts";

const ARCHIVED_MESSAGE = "this vault is archived; unarchive it to mint keys";

function toWire(k: typeof schema.apiKey.$inferSelect) {
  return {
    id: k.id,
    vaultId: k.vaultId,
    name: k.name,
    keyPrefix: k.keyPrefix,
    createdAt: k.createdAt.toISOString(),
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    role: k.role === "viewer" ? ("viewer" as const) : ("editor" as const),
  };
}

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, {
    sessionOnly: true,
    deviceToken: true,
    role: "owner",
  });
  const db = createDb(requirePlatform(event).env.DB);
  const keys = await db
    .select()
    .from(schema.apiKey)
    .where(eq(schema.apiKey.vaultId, vault.id))
    .orderBy(schema.apiKey.createdAt);
  return json({ keys: keys.map(toWire) });
});

export const POST = guarded(async (event) => {
  const access = { sessionOnly: true, deviceToken: true, role: "owner" } as const;
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, access);
  const user = await requireAccount(event);
  const body = await parseBody(event, apiKeyCreateRequestSchema);

  if (vault.archivedAt) throw new HttpError(409, ARCHIVED_MESSAGE);
  const key = generateApiKey();
  const row: typeof schema.apiKey.$inferSelect = {
    id: crypto.randomUUID(),
    vaultId: vault.id,
    name: body.name,
    keyHash: await hashApiKey(key),
    keyPrefix: keyPrefixOf(key),
    createdAt: new Date(),
    lastUsedAt: null,
    role: "editor",
    mintedBy: null,
    createdBy: user.id,
  };
  // The insert re-checks ownership and the archive, so a mint in flight can't
  // outlive the batch that removes or demotes its minter.
  const saved = await requirePlatform(event)
    .env.DB.prepare(
      `INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, role, created_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM vault_member WHERE vault_id = ? AND user_id = ? AND role = 'owner')
          AND EXISTS (SELECT 1 FROM vault WHERE id = ? AND archived_at IS NULL)
       RETURNING id`,
    )
    .bind(row.id, row.vaultId, row.name, row.keyHash, row.keyPrefix, row.createdAt.getTime(), row.role, user.id, vault.id, user.id, vault.id)
    .first();
  if (!saved) {
    const now = await requireVaultAccess(event, vault.id, access); // 404 when removed, 403 when demoted
    if (now.vault.archivedAt) throw new HttpError(409, ARCHIVED_MESSAGE);
    throw new HttpError(409, "this vault changed while the key was being created; try again");
  }
  return json({ ...toWire(row), key }, { status: 201 });
});
