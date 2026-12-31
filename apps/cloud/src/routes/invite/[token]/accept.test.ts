/**
 * Accepting an invite from the page must open the INVITED vault, also when the
 * invitee already has another vault with the same slug (slugs are only unique
 * per owner). Real accept action, GET /api/vaults and /v/[slug] layout load
 * over the migrated fake D1.
 */
import type { D1Database } from "@cloudflare/workers-types";
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

import { createDb } from "#lib/server/db.ts";
import { fakeD1, seedOwner } from "#lib/server/fake-d1.testutil.ts";
import { createInvite, inviteDbFrom } from "#lib/server/invites.ts";
import * as vaultsRoute from "../../api/vaults/+server.js";
import { load as vaultLayoutLoad } from "../../(app)/v/[slug]/+layout.server.js";
import { actions } from "./+page.server.js";

let d1: ReturnType<typeof fakeD1>;
const DANA = { id: "dana", name: "dana", email: "dana@example.com" };

function event(extra: Record<string, unknown>) {
  return {
    platform: { env: { DB: d1 } },
    locals: { user: DANA },
    request: new Request("https://brainz.test/"),
    url: new URL("https://brainz.test/"),
    params: {},
    ...extra,
  } as never;
}

/** The vault the app shows Dana at /v/<segment>. */
async function openVault(segment: string) {
  const fetch = async () => (vaultsRoute.GET as (e: never) => Promise<Response>)(event({}));
  return (await vaultLayoutLoad({ fetch, params: { slug: segment } } as never)) as { vault: { id: string }; vaultRef: string };
}

/** Dana accepts alice's invite; the path segment she is redirected to. */
async function acceptAndFollow(): Promise<string> {
  const created = await createInvite(
    {
      db: inviteDbFrom(createDb(d1 as unknown as D1Database)),
      mailer: { async sendMagicLink() {} },
      origin: "https://brainz.test",
      ip: "203.0.113.7",
      now: () => new Date(),
    },
    { vaultId: "alices", email: DANA.email, role: "editor", invitedByUserId: "alice", invitedByName: "alice" },
  );
  if (!created.ok) throw new Error(created.message);
  const token = created.url.split("/invite/")[1];
  const thrown = await Promise.resolve(actions.accept(event({ params: { token } }))).catch((e: unknown) => e);
  expect(thrown).toMatchObject({ status: 303 });
  return (thrown as { location: string }).location.replace("/v/", "");
}

beforeEach(() => {
  d1 = fakeD1();
  seedOwner(d1, "dana", "danas");
  seedOwner(d1, "alice", "alices");
  d1.db.prepare(`UPDATE vault SET slug = 'notes'`).run();
  d1.db.prepare(`UPDATE vault SET created_at = 1 WHERE id = 'danas'`).run();
  d1.db
    .prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) SELECT 'm-' || id, id, owner_id, 'owner', 1 FROM vault`)
    .run();
});

it("opens the invited vault, not the invitee's own vault of the same slug", async () => {
  const opened = await openVault(await acceptAndFollow());
  expect(opened.vault.id).toBe("alices");
  // The links on that page stay on it, and Dana's own vault keeps a URL too.
  expect((await openVault(opened.vaultRef)).vault.id).toBe("alices");
  const own = await openVault("danas");
  expect((await openVault(own.vaultRef)).vault.id).toBe("danas");
});

it("links by slug when nothing shares it", async () => {
  d1.db.prepare(`UPDATE vault SET slug = 'team' WHERE id = 'alices'`).run();
  const opened = await openVault(await acceptAndFollow());
  expect(opened).toMatchObject({ vault: { id: "alices" }, vaultRef: "team" });
  expect((await openVault("team")).vault.id).toBe("alices");
});
