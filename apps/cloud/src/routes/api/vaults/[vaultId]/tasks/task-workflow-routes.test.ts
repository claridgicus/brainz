/**
 * Route tests for task workflows (SPEC-CLOUD.md "Task workflows (cloud)"):
 * GET/PUT/DELETE …/task-workflow, POST …/tasks/:id/transition and the board's
 * PATCH …/tasks/:id. The real tenancy gate, `guarded` wrapper, body parsing,
 * vault client and VaultDO (over better-sqlite3) run, so role checks, response
 * shapes and the `actor` the feed records are the shipped ones; only the D1
 * lookup is stubbed.
 */
import type { RequestEvent } from "@sveltejs/kit";
import {
  apiErrorSchema,
  fieldErrorsResponseSchema,
  taskMoveResponseSchema,
  taskWorkflowResponseSchema,
  transitionRefusalSchema,
  transitionTaskOutputSchema,
} from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultDO } from "#lib/server/vault-do.ts";
import { freshVault, namespaceOf, TICKETS } from "#lib/server/vault-do-fixtures.testutil.ts";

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

const workflowRoute = await import("../task-workflow/+server");
const { POST: TRANSITION } = await import("./[id]/transition/+server");
const { PATCH } = await import("./[id]/+server");
const { POST: CREATE } = await import("./+server");
const { PUT: PUT_CONCEPT } = await import("../concepts/[id]/+server");

const BEARER = `bz_${"a".repeat(32)}`;
let vault: VaultDO;
let caller: { user: { id: string; name?: string } | null; bearer?: string };

/** Sign in as a member with `role`. */
function asMember(role: "owner" | "editor" | "viewer"): void {
  caller = { user: { id: "user-2", name: "Ed" } };
  vaultRows = [{ vault: { id: "vault-1", ownerId: "someone-else" }, role }];
}

/** Call with a vault API key (null role = a dashboard key, an editor). */
function asKey(role: "viewer" | null = null, vaultId = "vault-1"): void {
  caller = { user: null, bearer: BEARER };
  vaultRows = [{ key: { id: "k1", name: "orch-key", role }, vault: { id: vaultId, archivedAt: null }, ownerExpiresAt: null, minterRole: "owner" }];
}

function event(method: string, path: string, body?: unknown, id?: string): RequestEvent {
  const request = new Request(`https://x/api/vaults/vault-1/${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(caller.bearer ? { authorization: `Bearer ${caller.bearer}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    request,
    params: { vaultId: "vault-1", ...(id ? { id } : {}) },
    url: new URL(request.url),
    locals: { user: caller.user },
    platform: { env: { DB: {}, VAULT_DO: namespaceOf(vault) }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

const workflow = (method: "GET" | "PUT" | "DELETE", body?: unknown) =>
  workflowRoute[method](event(method, "task-workflow", body));
const transition = (body: unknown, id = "t") => TRANSITION(event("POST", `tasks/${id}/transition`, body, id));
const move = (body: unknown, id = "t") => PATCH(event("PATCH", `tasks/${id}`, body, id));

/** The feed's transitions, as [from, to, by, actor]. */
const transitions = () =>
  vault
    .taskFeed()
    .events.filter((e) => e.kind === "transition")
    .map((e) => [e.from, e.to, e.by, e.actor]);

beforeEach(async () => {
  ({ vault } = await freshVault());
  vault.configureTaskWorkflow(TICKETS);
  await vault.upsertConcept({ id: "t", title: "Theme publish fails", body: "b", type: "task", state: "triaged" });
  asMember("editor");
});

describe("GET/PUT/DELETE …/task-workflow", () => {
  it("GET answers the workflow to a viewer and to a viewer key", async () => {
    for (const as of [() => asMember("viewer"), () => asKey("viewer")]) {
      as();
      const res = await workflow("GET");
      expect(res.status).toBe(200);
      const body = taskWorkflowResponseSchema.parse(await res.json());
      expect(body.isDefault).toBe(false);
      expect(body.workflow.states.map((s) => s.id)).toEqual(TICKETS.states.map((s) => s.id));
    }
  });

  it("DELETE goes back to the default and PUT replaces it, for an editor and an editor key", async () => {
    for (const as of [() => asMember("editor"), () => asKey()]) {
      as();
      const reset = await workflow("DELETE");
      expect(reset.status).toBe(200);
      expect(taskWorkflowResponseSchema.parse(await reset.json())).toMatchObject({
        isDefault: true,
        workflow: { states: [{ id: "open" }, { id: "taken" }, { id: "done" }] },
      });
      const put = await workflow("PUT", TICKETS);
      expect(put.status).toBe(200);
      expect(taskWorkflowResponseSchema.parse(await put.json())).toEqual({ workflow: TICKETS, isDefault: false });
      expect(vault.taskWorkflowResult().isDefault).toBe(false);
    }
  });

  it("refuses PUT and DELETE to a viewer (member or key) with 403, changing nothing", async () => {
    for (const as of [() => asMember("viewer"), () => asKey("viewer")]) {
      as();
      expect((await workflow("PUT", { states: [] })).status).toBe(403);
      expect((await workflow("DELETE")).status).toBe(403);
    }
    expect(vault.taskWorkflowResult().isDefault).toBe(false);
  });

  it("is 404 to a non-member and to another vault's key, 401 to nobody", async () => {
    vaultRows = [];
    expect((await workflow("GET")).status).toBe(404);
    asKey(null, "vault-2");
    expect((await workflow("GET")).status).toBe(404);
    caller = { user: null };
    expect((await workflow("GET")).status).toBe(401);
  });

  it("PUT of an invalid workflow is a 400 with fieldErrors; a malformed one is a 400 with an error", async () => {
    const invalid = await workflow("PUT", { ...TICKETS, transitions: { new: ["ghost"] } });
    expect(invalid.status).toBe(400);
    expect(fieldErrorsResponseSchema.parse(await invalid.json()).fieldErrors[0]!.path).toMatch(/^transitions/);
    const malformed = await workflow("PUT", { states: "nope" });
    expect(malformed.status).toBe(400);
    apiErrorSchema.parse(await malformed.json());
    expect(vault.taskWorkflowResult().workflow).toEqual(TICKETS);
  });
});

describe("POST …/tasks/:id/transition", () => {
  it("moves the task and answers {task, from, to} without the body", async () => {
    const res = await transition({ to: "in_progress", note: "on it" });
    expect(res.status).toBe(200);
    const raw = await res.json();
    expect(raw.task).not.toHaveProperty("body");
    expect(transitionTaskOutputSchema.parse(raw)).toMatchObject({
      from: "triaged",
      to: "in_progress",
      task: { id: "t", state: "in_progress", taskStatus: "taken", takenBy: "Ed" },
    });
    expect(transitions()).toEqual([["triaged", "in_progress", "Ed", "user:user-2"]]);
  });

  it("an API key is the actor, and names the move unless the body has `by`", async () => {
    asKey();
    expect((await transition({ to: "in_progress" })).status).toBe(200);
    expect((await transition({ to: "needs_merchant", by: "lane-x" })).status).toBe(200);
    expect(transitions()).toEqual([
      ["triaged", "in_progress", "orch-key", "key:k1"],
      ["in_progress", "needs_merchant", "lane-x", "key:k1"],
    ]);
  });

  it("a refused move is a 409 with the allowed states; nothing is recorded", async () => {
    const res = await transition({ to: "done" });
    expect(res.status).toBe(409);
    expect(transitionRefusalSchema.parse(await res.json())).toMatchObject({
      from: "triaged",
      to: "done",
      allowed: ["in_progress", "rejected"],
    });
    expect(transitions()).toEqual([]);
  });

  it("403 to a viewer or viewer key, 404 for an unknown task, 400 for a non-task or a bad body", async () => {
    for (const as of [() => asMember("viewer"), () => asKey("viewer")]) {
      as();
      expect((await transition({ to: "in_progress" })).status).toBe(403);
    }
    asMember("editor");
    await vault.upsertConcept({ id: "auth", title: "Auth", body: "b", type: "domain", relations: { related_to: ["t"] } });
    expect((await transition({ to: "in_progress" }, "ghost")).status).toBe(404);
    expect((await transition({ to: "in_progress" }, "auth")).status).toBe(400);
    expect((await transition({})).status).toBe(400);
    expect((await transition({ to: "in_progress", actor: "user:james" })).status).toBe(400);
    expect(transitions()).toEqual([]);
  });
});

describe("PATCH …/tasks/:id (board moves)", () => {
  it("transition answers the task meta and records the user as `by` and `actor`", async () => {
    const res = await move({ action: "transition", to: "in_progress", note: "dragged" });
    expect(res.status).toBe(200);
    const raw = await res.json();
    expect(raw).not.toHaveProperty("body");
    expect(taskMoveResponseSchema.parse(raw)).toMatchObject({ id: "t", state: "in_progress", taskStatus: "taken" });
    expect(transitions()).toEqual([["triaged", "in_progress", "Ed", "user:user-2"]]);
  });

  it("a refused transition is a 409 with the allowed states", async () => {
    const res = await move({ action: "transition", to: "done" });
    expect(res.status).toBe(409);
    expect(transitionRefusalSchema.parse(await res.json()).allowed).toEqual(["in_progress", "rejected"]);
  });

  it("take, complete and reopen record the user as `actor`", async () => {
    for (const body of [{ action: "take", takenBy: "board" }, { action: "complete", outcome: "fixed" }, { action: "reopen" }]) {
      const res = await move(body);
      expect(res.status).toBe(200);
      taskMoveResponseSchema.parse(await res.json());
    }
    expect(transitions().map(([from, to, , actor]) => [from, to, actor])).toEqual([
      ["triaged", "in_progress", "user:user-2"],
      ["in_progress", "done", "user:user-2"],
      ["done", "new", "user:user-2"],
    ]);
  });

  it("is session-only and editor+: 401 to a key, 403 to a viewer", async () => {
    asKey();
    expect((await move({ action: "transition", to: "in_progress" })).status).toBe(401);
    asMember("viewer");
    expect((await move({ action: "transition", to: "in_progress" })).status).toBe(403);
    expect(transitions()).toEqual([]);
  });
});

describe("other writes that move a task", () => {
  it("PUT …/concepts/:id records an API key as `actor`, and drops one sent in the body", async () => {
    asKey();
    const body = { title: "Theme publish fails", body: "b", state: "in_progress", actor: "user:james" };
    expect((await PUT_CONCEPT(event("PUT", "concepts/t", body, "t"))).status).toBe(200);
    expect(transitions().map(([from, to, , actor]) => [from, to, actor])).toEqual([["triaged", "in_progress", "key:k1"]]);
  });

  it("POST …/tasks with duplicateOf + reopen records the user as `actor`", async () => {
    await vault.completeTask({ id: "t", outcome: "fixed" });
    const res = await CREATE(event("POST", "tasks", { title: "Again", body: "b", duplicateOf: "t", reopen: true }));
    expect(res.status).toBe(200);
    expect(transitions().at(-1)).toEqual(["done", "new", undefined, "user:user-2"]);
  });
});
