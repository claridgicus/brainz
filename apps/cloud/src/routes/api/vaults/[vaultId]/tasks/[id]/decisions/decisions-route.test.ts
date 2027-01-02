/**
 * Route-level tests for GET /api/vaults/:vaultId/tasks/:id/decisions and
 * POST .../decisions/ack (SPEC.md "Decision flow"): the real tenancy gate,
 * body parsing (ackDecisionsBodySchema, an empty body allowed) and the
 * `guarded` error mapping, over a stubbed drizzle + in-memory vault client
 * (same seams as task-events-route.test.ts). Bodies parse with the contracts.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { ackDecisionsOutputSchema, taskDecisionsResponseSchema } from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

let vaultRows: unknown[] = [];
let lastAck: Record<string, unknown> | null = null;
let clientCalls = 0;

vi.mock("#lib/server/db.ts", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "innerJoin", "leftJoin", "update", "set"]) {
    chain[m] = () => chain;
  }
  (chain as { then: unknown }).then = (resolve: (rows: unknown[]) => unknown) => resolve(vaultRows);
  return {
    createDb: () => chain,
    schema: {
      vault: {},
      apiKey: {},
      user: {},
      serviceKey: {}, vaultMember: { role: {}, vaultId: {}, userId: {} },
      vaultInvite: {},
    },
  };
});

const DECISION = {
  id: "decision-x",
  title: "Use X",
  type: "decision",
  status: "active",
  from: "epic-a",
  relation: "governs",
  depth: 2,
  at: "2026-12-01T00:00:00.000Z",
  new: true,
};

vi.mock("#lib/server/vault-client.ts", async () => {
  const actual = await vi.importActual<typeof import("#lib/server/vault-client.ts")>(
    "#lib/server/vault-client.ts",
  );
  const check = (id: string) => {
    if (id === "ghost") throw new actual.VaultDoError('no task with id "ghost"', 404);
    if (id === "feat") throw new actual.VaultDoError('concept "feat" is not a task', 400);
  };
  return {
    ...actual,
    vaultClient: () => {
      clientCalls++;
      return {
        taskDecisions: async ({ id }: { id: string }) => {
          check(id);
          return { task: id, decisions: [DECISION], decisionsTotal: 1, decisionsSince: ["decision-x"] };
        },
        ackDecisions: async (args: { id: string; by?: string }) => {
          check(args.id);
          lastAck = args;
          return { task: args.id, ackedAt: "2026-12-02T00:00:00.000Z", acked: ["decision-x"] };
        },
      };
    },
  };
});

const { GET } = await import("./+server");
const ack = await import("./ack/+server");

const BEARER = "bz_" + "a".repeat(32);

function event(opts: {
  path: string;
  method?: string;
  body?: string;
  role?: string | null;
  bearer?: boolean;
  id?: string;
  keyVault?: string;
}): RequestEvent {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.bearer) {
    headers.authorization = `Bearer ${BEARER}`;
    vaultRows = [
      { key: { id: "k1", name: "runner" }, vault: { id: opts.keyVault ?? "vault-1", ownerId: "user-9" }, ownerExpiresAt: null, minterRole: "owner" },
    ];
  } else {
    vaultRows = opts.role ? [{ vault: { id: "vault-1", ownerId: "user-9" }, role: opts.role }] : [];
  }
  const request = new Request(`https://x/api/vaults/vault-1/${opts.path}`, {
    method: opts.method ?? "GET",
    headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
  return {
    request,
    params: { vaultId: "vault-1", id: opts.id ?? "task-a" },
    url: new URL(request.url),
    locals: { user: opts.bearer ? null : { id: "user-1", name: "Jo" } },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

describe("GET /api/vaults/:vaultId/tasks/:id/decisions", () => {
  it("lets a viewer read a task's inherited decisions", async () => {
    const res = await GET(event({ path: "tasks/task-a/decisions", role: "viewer" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(taskDecisionsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.decisionsSince).toEqual(["decision-x"]);
  });

  it("maps unknown ids to 404, non-tasks to 400, and non-members to 404", async () => {
    expect((await GET(event({ path: "tasks/ghost/decisions", role: "viewer", id: "ghost" }))).status).toBe(404);
    expect((await GET(event({ path: "tasks/feat/decisions", role: "viewer", id: "feat" }))).status).toBe(400);
    expect((await GET(event({ path: "tasks/task-a/decisions", role: null }))).status).toBe(404);
  });
});

describe("POST /api/vaults/:vaultId/tasks/:id/decisions/ack", () => {
  beforeEach(() => {
    lastAck = null;
  });

  it("an editor acks with an empty body, recorded as the caller", async () => {
    const res = await ack.POST(event({ path: "tasks/task-a/decisions/ack", method: "POST", role: "editor" }));
    expect(res.status).toBe(200);
    expect(ackDecisionsOutputSchema.safeParse(await res.json()).success).toBe(true);
    expect(lastAck).toEqual({ id: "task-a", by: "Jo" });
  });

  it("a bearer key acks under an explicit label; a viewer may not; bad bodies are 400", async () => {
    const res = await ack.POST(
      event({ path: "tasks/task-a/decisions/ack", method: "POST", bearer: true, body: JSON.stringify({ by: "herdr:x" }) }),
    );
    expect(res.status).toBe(200);
    expect(lastAck).toEqual({ id: "task-a", by: "herdr:x" });
    expect((await ack.POST(event({ path: "tasks/task-a/decisions/ack", method: "POST", role: "viewer" }))).status).toBe(403);
    expect(
      (await ack.POST(event({ path: "tasks/task-a/decisions/ack", method: "POST", role: "editor", body: "{nope" }))).status,
    ).toBe(400);
    expect(
      (await ack.POST(event({ path: "tasks/task-a/decisions/ack", method: "POST", role: "editor", body: '{"who":"x"}' }))).status,
    ).toBe(400);
    expect(
      (await ack.POST(event({ path: "tasks/ghost/decisions/ack", method: "POST", role: "editor", id: "ghost" }))).status,
    ).toBe(404);
  });

  it("a key for another vault gets 404 before any vault call", async () => {
    clientCalls = 0;
    const foreign = { bearer: true, keyVault: "vault-2" };
    expect((await GET(event({ path: "tasks/task-a/decisions", ...foreign }))).status).toBe(404);
    expect((await ack.POST(event({ path: "tasks/task-a/decisions/ack", method: "POST", ...foreign }))).status).toBe(404);
    expect(clientCalls).toBe(0);
  });
});
