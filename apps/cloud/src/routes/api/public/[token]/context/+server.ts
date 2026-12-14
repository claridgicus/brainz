/** POST /api/public/:token/context {query?, ids?, depth?, tokenBudget?} — anonymous read. */
import { json } from "@sveltejs/kit";
import { contextRequestSchema } from "@brainz/contracts";
import { guarded, HttpError, parseBody, requirePlatform } from "$lib/server/api-util";
import { requirePublicVault } from "$lib/server/public-read";
import { vaultClient } from "$lib/server/vault-client";
import { redactAccess } from "$lib/server/do-helpers";

export const POST = guarded(async (event) => {
  const vault = await requirePublicVault(event);
  const input = await parseBody(event, contextRequestSchema);
  if (!input.query && (!input.ids || input.ids.length === 0)) {
    throw new HttpError(400, "context requires at least one of `query` or `ids`");
  }
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  // Anonymous reads record no access (SPEC.md "Last accessed"): drop any label.
  const { accessedBy: _accessedBy, ...read } = input;
  // ...and see no access fields in the returned metas.
  return json(redactAccess(await client.context(read)).value);
});
