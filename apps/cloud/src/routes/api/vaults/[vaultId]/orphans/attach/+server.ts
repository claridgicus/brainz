/**
 * POST /api/vaults/:vaultId/orphans/attach — the one-off orphan backfill
 * (SPEC.md "Orphan guard", SPEC-CLOUD "Orphan guard (cloud)"): link each
 * concept with no edges to its one clear match, and report the ambiguous and
 * unmatched ones. `{dryRun: true}` writes nothing. Editor+ (session) or any
 * bearer key, like link_concepts: it only adds links.
 */
import { json } from "@sveltejs/kit";
import { orphanAttachRequestSchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const POST = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const { dryRun } = await parseBody(event, orphanAttachRequestSchema);
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).attachOrphans({ dryRun: dryRun === true }));
});
