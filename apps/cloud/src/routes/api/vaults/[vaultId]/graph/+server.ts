/**
 * GET /api/vaults/:vaultId/graph[?includeDone=true] → {nodes, edges} (pending
 * nodes and orphans flagged; done tasks left out unless includeDone).
 */
import { json } from "@sveltejs/kit";
import { graphQuerySchema } from "@brainz/contracts";
import { guarded, parseQuery, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const { includeDone } = parseQuery(event, graphQuerySchema);
  return json(await client.graph({ includeDone: includeDone === true }));
});
