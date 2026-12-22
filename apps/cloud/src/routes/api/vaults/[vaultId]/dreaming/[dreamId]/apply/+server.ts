/**
 * POST /api/vaults/:vaultId/dreaming/:dreamId/apply — decide a proposed dream
 * (propose mode): approve `proposals` (omitted ⇒ all, [] ⇒ reject all), reject
 * the rest. Editor+; the caller is the `actor` of any task move it makes. 400 when the dream has no pending proposals.
 */
import { json } from "@sveltejs/kit";
import { dreamApplyRequestSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const POST = guarded(async (event) => {
  const { vault, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const { proposals } = await parseBody(event, dreamApplyRequestSchema);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.dreamApply(event.params.dreamId!, proposals, { actor }));
});
