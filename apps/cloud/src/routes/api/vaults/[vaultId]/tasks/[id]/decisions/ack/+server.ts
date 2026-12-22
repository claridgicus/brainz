/**
 * POST /api/vaults/:vaultId/tasks/:id/decisions/ack — mark a task's inherited
 * decisions as read (the `ack_decisions` tool; SPEC.md "Decision flow").
 * Editor+; session or bearer. Body `{by?}`, optional (an empty body acks as
 * the caller). Answers `{task, ackedAt, acked}`. Unknown id ⇒ 404, not a
 * task ⇒ 400.
 */
import { json } from "@sveltejs/kit";
import { ackDecisionsBodySchema } from "@brainz/contracts";
import { guarded, HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { requireVaultAccess } from "#lib/server/vault-access.ts";
import { vaultClient } from "#lib/server/vault-client.ts";

export const POST = guarded(async (event) => {
  const { vault, accessor } = await requireVaultAccess(event, event.params.vaultId!, { role: "editor" });
  const text = await event.request.text();
  let raw: unknown = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpError(400, "invalid JSON body");
    }
  }
  const parsed = ackDecisionsBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, `invalid request: ${parsed.error.issues[0]?.message ?? "bad body"}`);
  }
  const client = vaultClient(requirePlatform(event).env.VAULT_DO, vault.id);
  return json(await client.ackDecisions({ id: event.params.id!, by: parsed.data.by ?? accessor }));
});
