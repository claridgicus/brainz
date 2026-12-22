/**
 * GET /api/keys/self — the vault the presented bearer key belongs to (SPEC.md
 * "Orchestration protocol": a runner holding only a key builds its
 * `/api/vaults/:vaultId/...` URLs from this). Bearer only; an unknown key ⇒ 401.
 */
import { json } from "@sveltejs/kit";
import { guarded, HttpError } from "#lib/server/api-util.ts";
import { resolveApiKey } from "#lib/server/vault-access.ts";

export const GET = guarded(async (event) => {
  const resolved = await resolveApiKey(event);
  if (!resolved) throw new HttpError(401, "authentication required");
  return json({
    vaultId: resolved.vault.id,
    vaultSlug: resolved.vault.slug,
    vaultName: resolved.vault.name,
    keyName: resolved.key.name,
  });
});
