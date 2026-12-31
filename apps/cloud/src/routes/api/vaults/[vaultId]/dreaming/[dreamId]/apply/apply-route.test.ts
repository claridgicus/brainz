/**
 * POST …/dreaming/:dreamId/apply passes the authenticated caller to the vault
 * as `actor` (SPEC-CLOUD.md "Task workflows (cloud)"), never one from the body.
 * The real tenancy gate and vault client run; the VaultDO's own use of `actor`
 * is covered in vault-do-dream.test.ts.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { beforeEach, expect, it, vi } from "vitest";

/** Rows the mocked `db.select()...` chain resolves to: a membership, or an api_key join. */
let vaultRows: unknown[] = [];

vi.mock("#lib/server/db.ts", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "innerJoin", "leftJoin", "update", "set"]) chain[m] = () => chain;
  (chain as { then: unknown }).then = (resolve: (rows: unknown[]) => unknown) => resolve(vaultRows);
  return {
    createDb: () => chain,
    schema: { vault: {}, apiKey: {}, user: {}, serviceKey: {}, vaultMember: { role: {}, vaultId: {}, userId: {} }, vaultInvite: {} },
  };
});

const { POST } = await import("./+server");

let calls: unknown[] = [];
beforeEach(() => {
  calls = [];
});

const VAULT_DO = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async (url: string, init: RequestInit) => {
      calls.push([new URL(url).pathname, JSON.parse(String(init.body))]);
      return Response.json({});
    },
  }),
};

function apply(body: unknown, caller: { user: { id: string; name: string } | null; bearer?: string }) {
  const request = new Request("https://x/api/vaults/vault-1/dreaming/d1/apply", {
    method: "POST",
    headers: { "content-type": "application/json", ...(caller.bearer ? { authorization: `Bearer ${caller.bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  return POST({
    request,
    params: { vaultId: "vault-1", dreamId: "d1" },
    url: new URL(request.url),
    locals: { user: caller.user },
    platform: { env: { DB: {}, VAULT_DO }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent);
}

it("a signed-in editor is the actor", async () => {
  vaultRows = [{ vault: { id: "vault-1", ownerId: "someone-else" }, role: "editor" }];
  expect((await apply({ proposals: [0] }, { user: { id: "user-2", name: "Ed" } })).status).toBe(200);
  expect(calls).toEqual([["/dreamApply", { id: "d1", proposals: [0], actor: "user:user-2" }]]);
});

it("an API key is the actor", async () => {
  vaultRows = [{ key: { id: "k1", name: "orch-key", role: null }, vault: { id: "vault-1", archivedAt: null }, ownerExpiresAt: null, minterRole: "owner" }];
  expect((await apply({}, { user: null, bearer: `bz_${"a".repeat(32)}` })).status).toBe(200);
  expect(calls).toEqual([["/dreamApply", { id: "d1", actor: "key:k1" }]]);
});
