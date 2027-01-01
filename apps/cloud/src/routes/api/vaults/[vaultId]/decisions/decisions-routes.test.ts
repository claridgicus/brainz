/**
 * Route-level tests for /api/vaults/:vaultId/decisions, .../:id and
 * .../:id/answer (SPEC.md "Decision requests"): who may ask, read and answer,
 * body and query parsing, the caller's labels, and refusal mapping, over a
 * stubbed drizzle + in-memory vault client (same seams as the task decisions
 * route test). Bodies parse with the contracts.
 */
import type { RequestEvent } from "@sveltejs/kit";
import {
  answerDecisionOutputSchema,
  askDecisionOutputSchema,
  decisionRefusalSchema,
  getDecisionOutputSchema,
  listDecisionsOutputSchema,
} from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

let vaultRows: unknown[] = [];
let lastCall: Record<string, unknown> | null = null;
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
      serviceKey: {},
      user: {},
      vaultMember: { role: {}, vaultId: {}, userId: {} },
      vaultInvite: {},
    },
  };
});

const DECISION = {
  id: "decision-x",
  title: "Use X?",
  state: "pending",
  question: "Use X?",
  options: [{ id: "yes", label: "Yes" }],
  allowFreeText: true,
  askedBy: "lane-a",
  askedAt: "2026-12-01T00:00:00.000Z",
  blocks: [],
  context: [],
  urgency: "normal",
};

vi.mock("#lib/server/vault-client.ts", async () => {
  const actual = await vi.importActual<typeof import("#lib/server/vault-client.ts")>("#lib/server/vault-client.ts");
  return {
    ...actual,
    vaultClient: () => {
      clientCalls++;
      return {
        listDecisions: async (args: Record<string, unknown>) => {
          lastCall = args;
          return { total: 1, decisions: [DECISION] };
        },
        getDecision: async ({ id }: { id: string }) => {
          if (id === "ghost") throw new actual.VaultDoError("no decision request", 404, { code: "not_found" });
          return { decision: DECISION, body: "Use X?\n" };
        },
        askDecision: async (args: Record<string, unknown>) => {
          lastCall = args;
          return { decision: DECISION, existing: args.key === "again" };
        },
        answerDecision: async (args: Record<string, unknown>) => {
          lastCall = args;
          if (args.option === "no") {
            throw new actual.VaultDoError("already answered", 409, { code: "already_answered", decision: DECISION });
          }
          return { decision: DECISION };
        },
      };
    },
  };
});

const collection = await import("./+server");
const single = await import("./[id]/+server");
const answer = await import("./[id]/answer/+server");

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
    params: { vaultId: "vault-1", id: opts.id ?? "decision-x" },
    url: new URL(request.url),
    locals: { user: opts.bearer ? null : { id: "user-1", name: "Jo" } },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

const post = (path: string, body: unknown, who: { role?: string; bearer?: boolean; keyVault?: string }) =>
  event({ path, method: "POST", body: JSON.stringify(body), ...who });
const ASK = { question: "Use X?", blocks: ["t1"] };

beforeEach(() => {
  lastCall = null;
  clientCalls = 0;
});

describe("reading decision requests", () => {
  it("lets a viewer list and get", async () => {
    const list = await collection.GET(event({ path: "decisions?state=pending&limit=5", role: "viewer" }));
    expect(list.status).toBe(200);
    expect(listDecisionsOutputSchema.safeParse(await list.json()).success).toBe(true);
    expect(lastCall).toEqual({ state: "pending", limit: 5 });
    const one = await single.GET(event({ path: "decisions/decision-x", role: "viewer" }));
    expect(getDecisionOutputSchema.safeParse(await one.json()).success).toBe(true);
    expect((await single.GET(event({ path: "decisions/ghost", role: "viewer", id: "ghost" }))).status).toBe(404);
  });

  it("refuses a bad filter and a non-member", async () => {
    expect((await collection.GET(event({ path: "decisions?state=held", role: "viewer" }))).status).toBe(400);
    for (const since of ["soon", "1", "2026-02-31"]) {
      expect((await collection.GET(event({ path: `decisions?since=${since}`, role: "viewer" }))).status).toBe(400);
    }
    expect((await collection.GET(event({ path: "decisions", role: null }))).status).toBe(404);
    expect(clientCalls).toBe(0);
  });
});

describe("asking", () => {
  it("answers 201 for a new request and 200 for a repeated one, asked by the caller unless named", async () => {
    const res = await collection.POST(post("decisions", ASK, { bearer: true }));
    expect(res.status).toBe(201);
    expect(askDecisionOutputSchema.safeParse(await res.json()).success).toBe(true);
    expect(lastCall).toEqual({ ...ASK, askedBy: "runner" });
    expect((await collection.POST(post("decisions", { ...ASK, key: "again", askedBy: "lane-a" }, { role: "editor" }))).status).toBe(200);
    expect(lastCall).toMatchObject({ askedBy: "lane-a" });
  });

  it("refuses a viewer and an unsafe link", async () => {
    expect((await collection.POST(post("decisions", ASK, { role: "viewer" }))).status).toBe(403);
    const bad = { ...ASK, context: [{ label: "x", url: "javascript:alert(1)" }] };
    const res = await collection.POST(post("decisions", bad, { role: "editor" }));
    expect(res.status).toBe(400);
    expect(decisionRefusalSchema.parse(await res.json()).code).toBe("invalid");
    expect(clientCalls).toBe(0);
  });
});

describe("answering", () => {
  it("lets owners, editors and editor keys answer, with the authenticated actor", async () => {
    for (const role of ["owner", "editor"]) {
      const res = await answer.POST(post("decisions/decision-x/answer", { option: "yes" }, { role }));
      expect(answerDecisionOutputSchema.safeParse(await res.json()).success).toBe(true);
      expect(lastCall).toEqual({ id: "decision-x", option: "yes", by: "Jo", actor: "user:user-1" });
    }
    await answer.POST(post("decisions/decision-x/answer", { text: "Later", by: "James" }, { bearer: true }));
    expect(lastCall).toEqual({ id: "decision-x", text: "Later", by: "James", actor: "key:k1" });
  });

  it("refuses a viewer, another vault's key and a body naming its own actor", async () => {
    const path = "decisions/decision-x/answer";
    expect((await answer.POST(post(path, { option: "yes" }, { role: "viewer" }))).status).toBe(403);
    expect((await answer.POST(post(path, { option: "yes" }, { bearer: true, keyVault: "vault-2" }))).status).toBe(404);
    expect((await answer.POST(post(path, { option: "yes", actor: "user:x" }, { role: "editor" }))).status).toBe(400);
    expect(clientCalls).toBe(0);
  });

  it("passes the standing decision through on a 409", async () => {
    const res = await answer.POST(post("decisions/decision-x/answer", { option: "no" }, { role: "editor" }));
    expect(res.status).toBe(409);
    expect(decisionRefusalSchema.safeParse(await res.json()).success).toBe(true);
  });
});
