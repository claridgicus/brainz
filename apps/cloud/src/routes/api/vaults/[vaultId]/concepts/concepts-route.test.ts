/**
 * Route tests for POST /api/vaults/:vaultId/concepts and
 * PUT /api/vaults/:vaultId/concepts/:id: a `baseCommit` (git-backed local
 * vaults only, contracts 40) is refused with a 400 before the VaultDO is
 * called. The real tenancy gate, `guarded` wrapper and body parsing run; only
 * the D1 lookup and the VaultDO are stubbed.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { apiErrorSchema } from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Rows the mocked `db.select()...` chain resolves to: the caller's membership. */
let vaultRows: unknown[] = [];

vi.mock("#lib/server/db.ts", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "innerJoin", "leftJoin", "update", "set"]) chain[m] = () => chain;
  (chain as { then: unknown }).then = (resolve: (rows: unknown[]) => unknown) => resolve(vaultRows);
  return {
    createDb: () => chain,
    schema: { vault: {}, apiKey: {}, serviceKey: {}, vaultMember: { role: {}, vaultId: {}, userId: {} }, vaultInvite: {} },
  };
});

const upserts: unknown[] = [];
/** The options each upsert carried (the authenticated caller). */
const upsertOpts: unknown[] = [];

vi.mock("#lib/server/vault-client.ts", async () => {
  const actual = await vi.importActual<typeof import("#lib/server/vault-client.ts")>("#lib/server/vault-client.ts");
  return {
    ...actual,
    vaultClient: () => ({
      upsertConcept: async (input: { id?: string; title: string; body?: string }, opts?: unknown) => {
        upserts.push(input);
        upsertOpts.push(opts);
        const now = "2026-12-22T00:00:00.000Z";
        return {
          concept: {
            id: input.id ?? "new-note",
            title: input.title,
            type: "concept",
            status: "active",
            tags: [],
            createdAt: now,
            updatedAt: now,
            body: input.body ?? "",
          },
        };
      },
    }),
  };
});

const { POST } = await import("./+server");
const { PUT } = await import("./[id]/+server");
const { CLOUD_BASE_COMMIT_UNSUPPORTED } = await import("#lib/server/mcp.ts");

const SHA = "0123456789abcdef0123456789abcdef01234567";

function event(method: "POST" | "PUT", body: unknown, id?: string): RequestEvent {
  const url = `https://x/api/vaults/vault-1/concepts${id ? `/${id}` : ""}`;
  const request = new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return {
    request,
    params: { vaultId: "vault-1", ...(id ? { id } : {}) },
    url: new URL(request.url),
    locals: { user: { id: "user-1" } },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

beforeEach(() => {
  upserts.length = 0;
  upsertOpts.length = 0;
  vaultRows = [{ vault: { id: "vault-1", ownerId: "someone" }, role: "editor" }];
});

describe("baseCommit on cloud concept writes", () => {
  it("POST …/concepts with a baseCommit is a 400 naming why, and nothing is written", async () => {
    const res = await POST(event("POST", { title: "Auth", body: "x", baseCommit: SHA }));
    expect(res.status).toBe(400);
    expect(apiErrorSchema.parse(await res.json())).toEqual({ error: CLOUD_BASE_COMMIT_UNSUPPORTED });
    expect(upserts).toEqual([]);
  });

  it("PUT …/concepts/:id with a baseCommit is a 400 naming why, and nothing is written", async () => {
    const res = await PUT(event("PUT", { title: "Auth", body: "x", baseCommit: SHA }, "auth"));
    expect(res.status).toBe(400);
    expect(apiErrorSchema.parse(await res.json())).toEqual({ error: CLOUD_BASE_COMMIT_UNSUPPORTED });
    expect(upserts).toEqual([]);
  });

  it("the refusal comes after the role gate: a viewer still gets 403", async () => {
    vaultRows = [{ vault: { id: "vault-1", ownerId: "someone" }, role: "viewer" }];
    const res = await PUT(event("PUT", { title: "Auth", body: "x", baseCommit: SHA }, "auth"));
    expect(res.status).toBe(403);
    expect(upserts).toEqual([]);
  });

  it("without baseCommit both writes reach the VaultDO", async () => {
    expect((await POST(event("POST", { title: "Auth", body: "x" }))).status).toBe(201);
    expect((await PUT(event("PUT", { title: "Auth", body: "y" }, "auth"))).status).toBe(200);
    expect(upserts).toEqual([
      { title: "Auth", body: "x" },
      { title: "Auth", body: "y", id: "auth" },
    ]);
    // The caller rides next to the input, for the transition event it may record.
    expect(upsertOpts).toEqual([{ actor: "user:user-1" }, { actor: "user:user-1" }]);
  });
});
