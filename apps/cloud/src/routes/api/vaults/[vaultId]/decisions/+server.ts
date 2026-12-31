/**
 * GET /api/vaults/:vaultId/decisions?state=&since=&askedBy=&lane=&limit= —
 * the vault's decision requests (list_decisions; SPEC.md "Decision requests").
 * Viewer+.
 *
 * POST — ask (ask_decision). Editor+; `askedBy` defaults to the caller. 201
 * when filed, 200 with `existing: true` when this asker already asked it. A
 * request linked to nothing ⇒ 409 (the orphan guard).
 *
 * Session or bearer.
 */
import { json } from "@sveltejs/kit";
import { askDecisionInputSchema, listDecisionsQuerySchema } from "@brainz/contracts";
import { guarded, parseBody, parseQuery, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const GET = guarded(async (event) => {
  const { vault } = await requireVaultAccess(event, event.params.vaultId!);
  const filter = parseQuery(event, listDecisionsQuerySchema, { code: "invalid" });
  return json(await vaultClient(requirePlatform(event).env.VAULT_DO, vault.id).listDecisions(filter));
});

export const POST = guarded(async (event) => {
  const { vault, accessor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const body = await parseBody(event, askDecisionInputSchema, { code: "invalid" });
  const askedBy = body.askedBy ?? accessor;
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  const result = await client.askDecision({ ...body, ...(askedBy ? { askedBy } : {}) });
  return json(result, { status: result.existing ? 200 : 201 });
});
