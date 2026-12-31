/**
 * Route-level tests for GET /api/vaults/:vaultId/task-events and
 * PUT|DELETE /api/vaults/:vaultId/tasks/:id/lane: the real tenancy gate,
 * query/body parsing (taskEventsQuerySchema, setLaneBodySchema) and the
 * `guarded` error mapping, over a stubbed drizzle + in-memory vault client
 * (same seams as burndown-route.test.ts). Bodies parse with the contracts.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { laneResponseSchema, taskEventsResponseSchema } from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

let vaultRows: unknown[] = [];
let lastQuery: Record<string, unknown> | null = null;
let lastLane: Record<string, unknown> | null = null;
/** Every vault-client call, so a test can assert none happened. */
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

const TASK = {
  id: "task-a",
  title: "Task A",
  type: "task",
  status: "active",
  tags: ["job-running"],
  taskStatus: "taken",
  lane: { branch: "feat", updatedAt: "2026-11-20T00:00:00.000Z" },
  body: "Body.\n",
};

vi.mock("#lib/server/vault-client.ts", async () => {
  const actual = await vi.importActual<typeof import("#lib/server/vault-client.ts")>(
    "#lib/server/vault-client.ts",
  );
  return {
    ...actual,
    vaultClient: () => {
      clientCalls++;
      return {
      taskFeed: async (q: Record<string, unknown>) => {
        lastQuery = q;
        if (q.epic === "ghost") throw new actual.VaultDoError('unknown epic: "ghost"', 404);
        if (q.since === "old") return { events: [], cursor: "tf1.do.9", hasMore: false, reset: true };
        return {
          events: [{ at: "2026-11-20T00:00:00.000Z", task: "task-a", kind: "taken", by: "herdr:a" }],
          cursor: "tf1.do.9",
          hasMore: false,
        };
      },
      setLane: async (args: Record<string, unknown>) => {
        lastLane = args;
        if (args.id === "ghost") throw new actual.VaultDoError("unknown task: ghost", 404);
        return { task: TASK };
      },
      clearLane: async (args: { id: string }) => {
        if (args.id === "ghost") throw new actual.VaultDoError("unknown task: ghost", 404);
        const { lane: _lane, ...rest } = TASK;
        return { task: { ...rest, tags: [] } };
      },
      };
    },
  };
});

const { GET } = await import("./+server");
const lane = await import("../tasks/[id]/lane/+server");

const BEARER = "bz_" + "a".repeat(32);

function event(opts: {
  path: string;
  method?: string;
  body?: unknown;
  role?: string | null;
  bearer?: boolean;
  id?: string;
  /** The vault the bearer key belongs to (default the requested vault-1). */
  keyVault?: string;
}): RequestEvent {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.bearer) {
    headers.authorization = `Bearer ${BEARER}`;
    vaultRows = [{ key: { id: "k1" }, vault: { id: opts.keyVault ?? "vault-1", ownerId: "user-9" }, ownerExpiresAt: null, minterRole: "owner" }];
  } else {
    vaultRows = opts.role ? [{ vault: { id: "vault-1", ownerId: "user-9" }, role: opts.role }] : [];
  }
  const request = new Request(`https://x/api/vaults/vault-1/${opts.path}`, {
    method: opts.method ?? "GET",
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return {
    request,
    params: { vaultId: "vault-1", id: opts.id ?? "task-a" },
    url: new URL(request.url),
    locals: { user: opts.bearer ? null : { id: "user-1" } },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

describe("GET /api/vaults/:vaultId/task-events", () => {
  beforeEach(() => {
    lastQuery = null;
  });

  it("lets a viewer read it and parses the query (tags comma-separated, limit coerced)", async () => {
    const res = await GET(event({ path: "task-events?since=tf1.do.3&limit=50&tags=ready,job-running&epic=e1", role: "viewer" }));
    expect(res.status).toBe(200);
    expect(taskEventsResponseSchema.safeParse(await res.json()).success).toBe(true);
    expect(lastQuery).toEqual({ since: "tf1.do.3", limit: 50, tags: ["ready", "job-running"], epic: "e1" });
  });

  it("serves a bearer key, passes a reset through, and maps errors", async () => {
    const res = await GET(event({ path: "task-events?since=old", bearer: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reset: true, cursor: "tf1.do.9" });
    expect((await GET(event({ path: "task-events?limit=0", role: "viewer" }))).status).toBe(400);
    expect((await GET(event({ path: "task-events?limit=501", role: "viewer" }))).status).toBe(400);
    expect((await GET(event({ path: "task-events?epic=ghost", role: "viewer" }))).status).toBe(404);
    expect((await GET(event({ path: "task-events", role: null }))).status).toBe(404);
  });
});

describe("PUT|DELETE /api/vaults/:vaultId/tasks/:id/lane", () => {
  beforeEach(() => {
    lastLane = null;
  });

  it("an editor sets the lane; the response is {task} without a body", async () => {
    const res = await lane.PUT(
      event({ path: "tasks/task-a/lane", method: "PUT", role: "editor", body: { lane: { branch: "feat", head: null }, state: "running" } }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(laneResponseSchema.safeParse(body).success).toBe(true);
    expect(body.task.body).toBeUndefined();
    expect(lastLane).toEqual({ id: "task-a", lane: { branch: "feat", head: null }, state: "running" });
  });

  it("a bearer key (a runner) may write it; a viewer may not; bad bodies are 400", async () => {
    expect((await lane.PUT(event({ path: "tasks/task-a/lane", method: "PUT", bearer: true, body: { state: "pr" } }))).status).toBe(200);
    expect((await lane.PUT(event({ path: "tasks/task-a/lane", method: "PUT", role: "viewer", body: {} }))).status).toBe(403);
    expect((await lane.PUT(event({ path: "tasks/task-a/lane", method: "PUT", role: "editor", body: { state: "bogus" } }))).status).toBe(400);
    expect((await lane.PUT(event({ path: "tasks/task-a/lane", method: "PUT", role: "editor", body: { lane: { colour: "x" } } }))).status).toBe(400);
    expect((await lane.PUT(event({ path: "tasks/ghost/lane", method: "PUT", role: "editor", body: {}, id: "ghost" }))).status).toBe(404);
  });

  it("DELETE clears the lane", async () => {
    const res = await lane.DELETE(event({ path: "tasks/task-a/lane", method: "DELETE", role: "editor" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(laneResponseSchema.safeParse(body).success).toBe(true);
    expect(body.task.lane).toBeUndefined();
    expect((await lane.DELETE(event({ path: "tasks/ghost/lane", method: "DELETE", role: "editor", id: "ghost" }))).status).toBe(404);
  });
});

describe("GET /api/keys/self", () => {
  it("names the key's vault for a bearer and refuses anything else", async () => {
    const { apiKeySelfResponseSchema } = await import("@brainz/contracts");
    const self = await import("../../../keys/self/+server");
    const ev = event({ path: "x", bearer: true });
    vaultRows = [
      { key: { id: "k1", name: "runner" }, vault: { id: "vault-1", slug: "brainz", name: "Brainz" }, ownerExpiresAt: null, minterRole: "owner" },
    ];
    const res = await self.GET(ev);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(apiKeySelfResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({ vaultId: "vault-1", vaultSlug: "brainz", vaultName: "Brainz", keyName: "runner" });
    expect((await self.GET(event({ path: "x", role: "owner" }))).status).toBe(401);
  });
});

describe("a key for another vault", () => {
  it("gets 404 on the feed and both lane routes, before any vault call", async () => {
    clientCalls = 0;
    const foreign = { bearer: true, keyVault: "vault-2" };
    expect((await GET(event({ path: "task-events", ...foreign }))).status).toBe(404);
    expect(
      (await lane.PUT(event({ path: "tasks/task-a/lane", method: "PUT", body: { state: "running" }, ...foreign }))).status,
    ).toBe(404);
    expect((await lane.DELETE(event({ path: "tasks/task-a/lane", method: "DELETE", ...foreign }))).status).toBe(404);
    expect(clientCalls).toBe(0);
  });
});
