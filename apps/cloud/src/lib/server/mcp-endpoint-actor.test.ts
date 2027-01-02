/**
 * Who `/mcp` says moved a task (SPEC-CLOUD.md "Task workflows (cloud)"): the
 * `actor` on a `transition` event is the caller the endpoint authenticated,
 * for a bz_ key and for every kind of OAuth grant. Real handler, control plane,
 * vault client and VaultDO, so what the feed records is the shipped wiring.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateApiKey, hashApiKey } from "./api-keys";

// auth.ts (pulled in via the magic-link path) imports $app/server at load.
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

import { fakeD1, seedMember, seedOwner } from "./fake-d1.testutil";
import { handleMcpRequest, type McpSurface } from "./mcp-endpoint";
import type { VaultScope } from "./oauth";
import type { VaultDO } from "./vault-do";
import { freshVault, namespaceOf } from "./vault-do-fixtures.testutil";

let d1: ReturnType<typeof fakeD1>;
let vault: VaultDO;

beforeEach(async () => {
  d1 = fakeD1();
  seedOwner(d1, "u1", "v1");
  ({ vault } = await freshVault());
  await vault.upsertConcept({ id: "t", title: "Theme publish fails", body: "b", type: "task" });
});

/** A `bz_` key `k1` on v1, minted by its owner "minter". */
async function apiKey(role: "editor" | "viewer"): Promise<string> {
  const key = generateApiKey();
  seedOwner(d1, "minter", "elsewhere");
  seedMember(d1, "v1", "minter", "owner");
  d1.db
    .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, role, created_by) VALUES ('k1', 'v1', 'orch-key', ?, 'bz_xxxxx…', ?, ?, 'minter')`)
    .run(await hashApiKey(key), Date.now(), role);
  return key;
}

/** An OAuth access token of u1, a member of v1 with `role`, over a grant of `scope`. */
async function accessToken(scope: VaultScope, role: "owner" | "viewer" = "owner"): Promise<string> {
  const token = `bzat_${"a".repeat(40)}`;
  const now = Date.now();
  d1.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES ('m1', 'v1', 'u1', ?, ?)`).run(role, now);
  d1.db
    .prepare(`INSERT INTO oauth_grant (id, client_id, user_id, vault_id, scope, created_at, vault_scope) VALUES ('g1', 'c1', 'u1', 'v1', 'vault', ?, ?)`)
    .run(now, scope);
  if (scope !== "all") d1.db.prepare(`INSERT INTO oauth_grant_vault (grant_id, vault_id) VALUES ('g1', 'v1')`).run();
  d1.db
    .prepare(`INSERT INTO oauth_token (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, 'g1', 'access', ?, ?)`)
    .run(await hashApiKey(token), now, now + 60_000);
  return token;
}

/** Call one tool over the endpoint; returns the raw response text. */
async function callTool(bearer: string, surface: McpSurface, name: string, args: Record<string, unknown>): Promise<string> {
  const url = new URL(`http://localhost${surface === "agent" ? "/mcp/agent" : "/mcp"}`);
  const event = {
    locals: { user: null },
    platform: { env: { DB: d1, VAULT_DO: namespaceOf(vault) }, context: { waitUntil: () => {} } },
    params: {},
    url,
    request: new Request(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": "203.0.113.9",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  } as unknown as RequestEvent;
  const res = await handleMcpRequest(event, surface);
  expect(res.status).toBe(200);
  return res.text();
}

/** The feed's transitions, as [from, to, by, actor]. */
const transitions = () =>
  vault
    .taskFeed()
    .events.filter((e) => e.kind === "transition")
    .map((e) => [e.from, e.to, e.by, e.actor]);

describe("the actor of a task moved over MCP", () => {
  it.each(["agent", "directory"] as const)("is the bz_ key on the %s surface, whatever the arguments say", async (surface) => {
    await callTool(await apiKey("editor"), surface, "transition_task", { id: "t", to: "taken", by: "lane-x", actor: "user:spoofed" });
    expect(transitions()).toEqual([["open", "taken", "lane-x", "key:k1"]]);
  });

  it("is the OAuth user on a single-vault grant", async () => {
    await callTool(await accessToken("single"), "directory", "transition_task", { id: "t", to: "taken", by: "lane-x" });
    expect(transitions()).toEqual([["open", "taken", "lane-x", "user:u1"]]);
  });

  it.each(["selected", "all"] as const)("is the OAuth user on a multi-vault grant (%s)", async (scope) => {
    await callTool(await accessToken(scope), "directory", "transition_task", { vault: "v1", id: "t", to: "taken", by: "lane-x" });
    expect(transitions()).toEqual([["open", "taken", "lane-x", "user:u1"]]);
  });

  it("a viewer key or a viewer's grant moves nothing", async () => {
    for (const [bearer, surface] of [
      [await apiKey("viewer"), "agent"],
      [await accessToken("single", "viewer"), "directory"],
    ] as const) {
      expect(await callTool(bearer, surface, "transition_task", { id: "t", to: "taken" })).toContain('"isError":true');
    }
    expect(transitions()).toEqual([]);
  });
});
