/**
 * POST /api/vaults/:vaultId/decisions/:id/answer — answer a decision request
 * (answer_decision; SPEC.md "Decision requests"). Body `{option | text, note?,
 * by?}`; `by` is an advisory label that defaults to the caller, and the
 * event's `actor` is always the authenticated caller. Editor+ (owners and
 * editors answer, viewers only read); session or bearer. Not an option, or
 * free text where none is allowed ⇒ 400; unknown ⇒ 404; already answered
 * differently ⇒ 409 with the standing decision.
 */
import { json } from "@sveltejs/kit";
import { answerDecisionBodySchema } from "@brainz/contracts";
import { guarded, parseBody, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const POST = guarded(async (event) => {
  const { vault, accessor, actor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const body = await parseBody(event, answerDecisionBodySchema, { code: "invalid" });
  const by = body.by ?? accessor;
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.answerDecision({ ...body, id: event.params.id!, ...(by ? { by } : {}), actor }));
});
