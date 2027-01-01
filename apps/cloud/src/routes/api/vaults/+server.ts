/**
 * GET/POST /api/vaults (session or `bzd_` device token).
 * GET lists vaults by MEMBERSHIP (Wave M) with the caller's role + a cheap
 * memberCount; POST creates a vault AND its creator's `owner` member row
 * (#lib/server/vaults, shared with the OAuth consent page's "+ New vault").
 */
import { json } from "@sveltejs/kit";
import { vaultCreateRequestSchema, type VaultRole } from "@brainz/contracts";
import { count, eq, inArray } from "drizzle-orm";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { createDb, schema } from "#lib/server/db.ts";
import { requireAccount } from "#lib/server/vault-access.ts";
import { createVault, vaultLimitsFromEnv } from "#lib/server/vaults.ts";

function toWire(
  v: typeof schema.vault.$inferSelect,
  role: VaultRole,
  memberCount: number,
) {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    createdAt: v.createdAt.toISOString(),
    role,
    memberCount,
    website: v.website ?? null,
  };
}

export const GET = guarded(async (event) => {
  const user = await requireAccount(event);
  const db = createDb(requirePlatform(event).env.DB);
  // Membership is the access source of truth: every vault the user is a
  // member of, with THEIR role on it.
  const rows = await db
    .select({ vault: schema.vault, role: schema.vaultMember.role })
    .from(schema.vaultMember)
    .innerJoin(schema.vault, eq(schema.vaultMember.vaultId, schema.vault.id))
    .where(eq(schema.vaultMember.userId, user.id))
    .orderBy(schema.vault.createdAt);

  // One grouped count for all listed vaults (cheap; avoids N queries).
  const counts = new Map<string, number>();
  const ids = rows.map((r) => r.vault.id);
  if (ids.length > 0) {
    const grouped = await db
      .select({ vaultId: schema.vaultMember.vaultId, n: count() })
      .from(schema.vaultMember)
      .where(inArray(schema.vaultMember.vaultId, ids))
      .groupBy(schema.vaultMember.vaultId);
    for (const g of grouped) counts.set(g.vaultId, g.n);
  }

  return json({
    vaults: rows.map((r) => toWire(r.vault, r.role as VaultRole, counts.get(r.vault.id) ?? 1)),
  });
});

export const POST = guarded(async (event) => {
  const user = await requireAccount(event);
  const body = await parseBody(event, vaultCreateRequestSchema);
  const { env } = requirePlatform(event);
  const vault = await createVault(env.DB, user.id, body, { limits: vaultLimitsFromEnv(env) });
  return json(toWire(vault, "owner", 1), { status: 201 });
});
