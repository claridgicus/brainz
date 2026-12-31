/**
 * Route-level tests for the task REST surface — exercise the PATCH
 * `/api/vaults/:vaultId/tasks/:id` handler (take / complete / reopen) and the
 * POST `/api/vaults/:vaultId/tasks` handler directly, NOT via the DO or MCP.
 *
 * The real tenancy gate (`requireVaultAccess`), the `guarded` error wrapper,
 * and body parsing all run for real; only the two Cloudflare seams are stubbed:
 *   - `#lib/server/db.ts` → a tiny chainable drizzle stub (session vault lookup),
 *   - `#lib/server/vault-client.ts` → an in-memory fake VaultClient (the DO).
 * So bearer-vs-session tenancy, foreign-vault 404, action dispatch, and the
 * already-taken conflict are asserted against the actual HTTP surface.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { createTaskConflictSchema, taskCreateResponseSchema } from "@brainz/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- Cloudflare seams: a chainable drizzle stub + an in-memory vault client ---

/** Rows the mocked `db.select()...` chain resolves to (set per test). */
let vaultRows: unknown[] = [];

vi.mock("#lib/server/db.ts", () => {
  // drizzle query builder is a thenable chain: select().from().where().limit()
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "innerJoin", "leftJoin", "update", "set"]) {
    chain[m] = () => chain;
  }
  (chain as { then: unknown }).then = (resolve: (rows: unknown[]) => unknown) =>
    resolve(vaultRows);
  // schema.vaultMember/.vaultInvite must exist — requireVaultAccess's session
  // query reads schema.vaultMember.role at call time (Wave M membership join).
  return {
    createDb: () => chain,
    schema: {
      vault: {},
      apiKey: {},
      serviceKey: {}, vaultMember: { role: {}, vaultId: {}, userId: {} },
      vaultInvite: {},
    },
  };
});

interface FakeTask {
  id: string;
  title?: string;
  body?: string;
  tags?: string[];
  taskStatus: "open" | "taken" | "done";
  takenBy?: string;
  takenAt?: string;
  doneAt?: string;
}

let fakeTasks: Record<string, FakeTask>;
/** What the transition route passed to the vault client's transitionTask. */
let transitionCalls: Record<string, unknown>[] = [];

vi.mock("#lib/server/vault-client.ts", async () => {
  const actual = await vi.importActual<typeof import("#lib/server/vault-client.ts")>(
    "#lib/server/vault-client.ts",
  );
  const meta = (t: FakeTask) => ({
    id: t.id,
    title: t.id,
    type: "task" as const,
    status: "active" as const,
    tags: [],
    taskStatus: t.taskStatus,
    ...(t.takenBy !== undefined ? { takenBy: t.takenBy } : {}),
    ...(t.takenAt !== undefined ? { takenAt: t.takenAt } : {}),
    ...(t.doneAt !== undefined ? { doneAt: t.doneAt } : {}),
  });
  const { runCreateTask } = await import("@brainz/engine");
  const wire = (t: FakeTask) => ({ ...meta(t), title: t.title ?? t.id, tags: t.tags ?? [], body: t.body ?? "" });
  return {
    ...actual,
    vaultClient: () => ({
      // The real engine guard over the in-memory pile (VaultDO.createTask runs the same code).
      createTask: (req: Parameters<typeof runCreateTask>[0]) =>
        runCreateTask(req, {
          get: (id) => {
            const t = fakeTasks[id];
            if (t) {
              return { id, title: t.title ?? id, type: "task", body: t.body ?? "", tags: t.tags ?? [], codeAreas: [], relations: {}, taskStatus: t.taskStatus };
            }
            // The "auth" domain exists in the fake vault (a task can link to it).
            return id === "auth" ? { id, title: "Auth", type: "domain", body: "", tags: [], codeAreas: [], relations: {} } : null;
          },
          search: async () => Object.keys(fakeTasks).map((id) => ({ id })),
          commitCreate: async (base, fields, { unique }) => {
            if (!unique && fakeTasks[base]) {
              const t = fakeTasks[base];
              return {
                existing: { id: base, title: t.title ?? base, type: "task", body: t.body ?? "", tags: t.tags ?? [], codeAreas: [], relations: {}, taskStatus: t.taskStatus },
              };
            }
            let id = base;
            for (let n = 2; unique && fakeTasks[id]; n++) id = `${base}-${n}`;
            fakeTasks[id] = { id, title: fields.title, body: fields.body, tags: fields.tags ?? [], taskStatus: "open" };
            return { task: wire(fakeTasks[id]) };
          },
          commitMerge: async (id, plan) => {
            const t = fakeTasks[id];
            if (!t) return null;
            const w = plan({ id, title: t.title ?? id, type: "task", body: t.body ?? "", tags: t.tags ?? [], codeAreas: [], relations: {}, taskStatus: t.taskStatus });
            Object.assign(t, { title: w.title, body: w.body, tags: w.tags });
            if (w.reopen) {
              t.taskStatus = "open";
              delete t.doneAt;
            }
            return { task: wire(t), reopened: w.reopen };
          },
        }),
      takeTask: async (args: { id?: string; takenBy?: string } = {}) => {
        const t = fakeTasks[args.id ?? ""];
        if (!t) throw new actual.VaultDoError(`no task with id "${args.id}"`, 404);
        if (t.taskStatus !== "open")
          throw new actual.VaultDoError(`task "${t.id}" is already ${t.taskStatus}`, 400);
        t.taskStatus = "taken";
        t.takenBy = args.takenBy ?? "an agent";
        t.takenAt = "2026-07-11T00:00:00.000Z";
        return {
          task: meta(t),
          body: "body\n",
          context: { markdown: "", included: [], truncated: false, approxTokens: 0 },
        };
      },
      completeTask: async (args: { id: string; outcome: string }) => {
        const t = fakeTasks[args.id];
        if (!t) throw new actual.VaultDoError(`no task with id "${args.id}"`, 404);
        t.taskStatus = "done";
        t.doneAt = "2026-07-11T01:00:00.000Z";
        return { task: meta(t), reminder: "index what changed" };
      },
      transitionTask: async (args: { id: string; to: string; by?: string; actor?: string }) => {
        transitionCalls.push(args);
        const t = fakeTasks[args.id];
        if (!t) throw new actual.VaultDoError(`no task with id "${args.id}"`, 404);
        t.taskStatus = "taken";
        return { task: { ...wire(t), state: args.to }, from: "open", to: args.to };
      },
      reopenTask: async (args: { id: string }) => {
        const t = fakeTasks[args.id];
        if (!t) throw new actual.VaultDoError(`no task with id "${args.id}"`, 404);
        t.taskStatus = "open";
        delete t.takenBy;
        delete t.takenAt;
        delete t.doneAt;
        return { task: meta(t) };
      },
    }),
  };
});

// Imported AFTER the mocks so the route binds to the stubbed modules.
const { PATCH } = await import("./[id]/+server");
const { POST } = await import("./+server");
const { POST: TRANSITION } = await import("./[id]/transition/+server");

// ---------------------------------------------------------------- test helpers

/** Build a minimal RequestEvent for the PATCH route. */
function patchEvent(opts: {
  vaultId: string;
  id: string;
  body: unknown;
  bearer?: string;
  user?: { id: string } | null;
}): RequestEvent {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const request = new Request(`https://x/api/vaults/${opts.vaultId}/tasks/${opts.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(opts.body),
  });
  return {
    request,
    params: { vaultId: opts.vaultId, id: opts.id },
    url: new URL(request.url),
    locals: { user: opts.user ?? null },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

const BEARER = "bz_" + "a".repeat(32); // valid bz_ format

describe("PATCH /api/vaults/:vaultId/tasks/:id", () => {
  beforeEach(() => {
    // A session user who is an OWNER member of "vault-1" (Wave M: access is
    // membership-based). requireVaultAccess's session query selects
    // { vault, role } off the vault_member ⋈ vault join, so each row carries a
    // nested `vault` and the member's `role`.
    vaultRows = [{ vault: { id: "vault-1", ownerId: "user-1" }, role: "owner" }];
    fakeTasks = {
      "task-a": { id: "task-a", taskStatus: "open" },
      "task-b": { id: "task-b", taskStatus: "open" },
    };
  });
  afterEach(() => vi.clearAllMocks());

  it("rejects a bearer key (data-plane) with 401 — the route is session-only", async () => {
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "take" }, bearer: BEARER, user: null }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "authentication required" });
    // The claim never ran.
    expect(fakeTasks["task-a"].taskStatus).toBe("open");
  });

  it("returns 404 for a vault the session user does not own (indistinguishable from missing)", async () => {
    vaultRows = []; // owner filter matches nothing
    const res = await PATCH(
      patchEvent({ vaultId: "other-vault", id: "task-a", body: { action: "take" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "vault not found" });
  });

  it("member of vault-1 probing a DIFFERENT vault gets 404 (no cross-tenant leak)", async () => {
    // The member query filters on (vaultId, userId); a foreign vault the user
    // isn't a member of matches nothing → 404, indistinguishable from missing.
    vaultRows = [];
    const res = await PATCH(
      patchEvent({ vaultId: "vault-2", id: "task-a", body: { action: "take" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "vault not found" });
  });

  it("an EDITOR member may move a card (writes are editor+)", async () => {
    vaultRows = [{ vault: { id: "vault-1", ownerId: "someone-else" }, role: "editor" }];
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "take", takenBy: "ed" }, user: { id: "user-2" } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "task-a", taskStatus: "taken", takenBy: "ed" });
  });

  it("a VIEWER member is refused a card move with 403 (read-only)", async () => {
    vaultRows = [{ vault: { id: "vault-1", ownerId: "someone-else" }, role: "viewer" }];
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "take" }, user: { id: "user-3" } }),
    );
    expect(res.status).toBe(403);
    // The write never ran.
    expect(fakeTasks["task-a"].taskStatus).toBe("open");
  });

  it("take: claims the task and returns the updated task meta", async () => {
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "take", takenBy: "board" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(200);
    const task = await res.json();
    expect(task).toMatchObject({ id: "task-a", taskStatus: "taken", takenBy: "board" });
    expect(fakeTasks["task-a"].taskStatus).toBe("taken");
  });

  it("complete: marks the task done", async () => {
    fakeTasks["task-a"].taskStatus = "taken";
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "complete", outcome: "shipped" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "task-a", taskStatus: "done" });
  });

  it("reopen: resets the task to open (no MCP equivalent — route-only path)", async () => {
    fakeTasks["task-a"] = { id: "task-a", taskStatus: "done", takenBy: "board", doneAt: "x" };
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "reopen" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(200);
    const task = await res.json();
    expect(task).toMatchObject({ id: "task-a", taskStatus: "open" });
    expect(task.takenBy).toBeUndefined();
  });

  it("take on an already-taken task surfaces the DO conflict as a 400 error", async () => {
    fakeTasks["task-a"].taskStatus = "taken";
    fakeTasks["task-a"].takenBy = "agent-x";
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "take" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("already taken");
  });

  it("rejects an invalid action body with 400 (contract-parsed)", async () => {
    const res = await PATCH(
      patchEvent({ vaultId: "vault-1", id: "task-a", body: { action: "bogus" }, user: { id: "user-1" } }),
    );
    expect(res.status).toBe(400);
  });
});

/** Build a minimal RequestEvent for the POST route. */
function postEvent(opts: { vaultId: string; body: unknown; user?: { id: string } | null }): RequestEvent {
  const request = new Request(`https://x/api/vaults/${opts.vaultId}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts.body),
  });
  return {
    request,
    params: { vaultId: opts.vaultId },
    url: new URL(request.url),
    locals: { user: opts.user ?? null },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

describe("POST /api/vaults/:vaultId/tasks (create_task guard)", () => {
  const user = { id: "user-1" };
  beforeEach(() => {
    vaultRows = [{ vault: { id: "vault-1", ownerId: "user-1" }, role: "owner" }];
    fakeTasks = {
      "ship-the-board": {
        id: "ship-the-board",
        title: "Ship the board",
        body: "Build the Kanban view.",
        tags: ["high"],
        taskStatus: "done",
        doneAt: "2026-07-11T01:00:00.000Z",
      },
    };
  });
  afterEach(() => vi.clearAllMocks());

  it("creates a new task → 201 with resolution created (parses with the contract)", async () => {
    const res = await POST(
      postEvent({ vaultId: "vault-1", body: { title: "Rework auth flow", body: "x", domain: "auth" }, user }),
    );
    expect(res.status).toBe(201);
    const body = taskCreateResponseSchema.parse(await res.json());
    expect(body).toMatchObject({ id: "rework-auth-flow", resolution: "created", taskStatus: "open" });
  });

  it("a task with no relation → 409 with the unlinked conflict (orphan guard)", async () => {
    const res = await POST(postEvent({ vaultId: "vault-1", body: { title: "Zebra quokka chore", body: "x" }, user }));
    expect(res.status).toBe(409);
    expect(createTaskConflictSchema.parse(await res.json())).toMatchObject({ conflict: "unlinked" });
  });

  it("an existing id → 409 with the exists conflict; the done task is untouched", async () => {
    const res = await POST(postEvent({ vaultId: "vault-1", body: { title: "Ship the board", body: "again" }, user }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(createTaskConflictSchema.parse(body)).toMatchObject({
      conflict: "exists",
      existing: { id: "ship-the-board", taskStatus: "done" },
    });
    expect(body.error).toContain("never overwrites");
    expect(fakeTasks["ship-the-board"]).toMatchObject({ taskStatus: "done", body: "Build the Kanban view." });
  });

  it("a similar task → 409 with candidates", async () => {
    const res = await POST(
      postEvent({ vaultId: "vault-1", body: { title: "Ship the Kanban board", body: "Build the Kanban board view." }, user }),
    );
    expect(res.status).toBe(409);
    const body = createTaskConflictSchema.parse(await res.json());
    expect(body.conflict).toBe("similar");
    if (body.conflict === "similar") expect(body.candidates[0]).toMatchObject({ id: "ship-the-board", taskStatus: "done" });
    expect(Object.keys(fakeTasks)).toEqual(["ship-the-board"]);
  });

  it("duplicateOf → 200 merged, reopening only with reopen: true", async () => {
    const res = await POST(
      postEvent({
        vaultId: "vault-1",
        body: { title: "Ship the Kanban board", body: "Seen again.", duplicateOf: "ship-the-board", reopen: true },
        user,
      }),
    );
    expect(res.status).toBe(200);
    const body = taskCreateResponseSchema.parse(await res.json());
    expect(body).toMatchObject({ id: "ship-the-board", resolution: "merged", reopened: true, taskStatus: "open" });
    expect(body.body).toContain("## Also reported");
  });

  it("force → 201 forced under a deduped id", async () => {
    const res = await POST(
      postEvent({ vaultId: "vault-1", body: { title: "Ship the board", body: "A second board.", force: true }, user }),
    );
    expect(res.status).toBe(201);
    expect(taskCreateResponseSchema.parse(await res.json())).toMatchObject({
      id: "ship-the-board-2",
      resolution: "forced",
      relatedTo: ["ship-the-board"],
    });
  });

  it("duplicateOf a missing task → 404", async () => {
    const res = await POST(
      postEvent({ vaultId: "vault-1", body: { title: "x", body: "", duplicateOf: "nope" }, user }),
    );
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('no task with id "nope"');
  });

  it("a viewer is refused with 403", async () => {
    vaultRows = [{ vault: { id: "vault-1", ownerId: "user-2" }, role: "viewer" }];
    const res = await POST(postEvent({ vaultId: "vault-1", body: { title: "New", body: "x" }, user }));
    expect(res.status).toBe(403);
  });
});

describe("POST /api/vaults/:vaultId/tasks/:id/transition attribution", () => {
  beforeEach(() => {
    vaultRows = [{ vault: { id: "vault-1", ownerId: "someone-else" }, role: "editor" }];
    fakeTasks = { "task-a": { id: "task-a", taskStatus: "open" } };
    transitionCalls = [];
  });
  afterEach(() => vi.clearAllMocks());

  function transitionEvent(body: unknown, user: { id: string; name?: string }): RequestEvent {
    const request = new Request("https://x/api/vaults/vault-1/tasks/task-a/transition", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      request,
      params: { vaultId: "vault-1", id: "task-a" },
      url: new URL(request.url),
      locals: { user },
      platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
    } as unknown as RequestEvent;
  }

  it("keeps the body's `by` as the label and records the session caller as `actor`", async () => {
    const res = await TRANSITION(transitionEvent({ to: "taken", by: "someone-else" }, { id: "user-2", name: "Ed" }));
    expect(res.status).toBe(200);
    expect(transitionCalls).toEqual([{ id: "task-a", to: "taken", by: "someone-else", actor: "user:user-2" }]);
  });

  it("defaults `by` to the caller's name; `actor` is still the caller's id", async () => {
    await TRANSITION(transitionEvent({ to: "taken" }, { id: "user-2", name: "Ed" }));
    expect(transitionCalls[0]).toMatchObject({ by: "Ed", actor: "user:user-2" });
  });

  it("never takes `actor` from the body (the strict body schema refuses it)", async () => {
    const res = await TRANSITION(transitionEvent({ to: "taken", actor: "user:james" }, { id: "user-2", name: "Ed" }));
    expect(res.status).toBe(400);
    expect(transitionCalls).toEqual([]);
  });
});
