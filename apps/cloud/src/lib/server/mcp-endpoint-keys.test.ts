/**
 * The `/mcp` and `/mcp/agent` tool surfaces a `bz_` key gets (SPEC-CLOUD.md
 * "Service provisioning"): an editor key on a personal vault keeps every vault
 * tool plus the account tools; a viewer key gets the read tools only; any key
 * on a SERVICE vault gets no account tools (claim, create_vault); a `bzs_`
 * service key and a key on an archived vault are 401s. Real handler over the
 * migrated control plane; tools/list never reaches the VaultDO.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { PUBLIC_VAULT_READ_TOOL_NAMES } from "@brainz/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateApiKey, hashApiKey } from "./api-keys";

// auth.ts (pulled in via the magic-link path) imports $app/server at load.
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

import { fakeD1, seedOwner } from "./fake-d1.testutil";
import { handleMcpRequest, type McpSurface } from "./mcp-endpoint";
import { generateServiceKey } from "./service-keys";

let d1: ReturnType<typeof fakeD1>;

const VAULT_DO = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async () => {
      throw new Error("VaultDO must not be reached");
    },
  }),
};

async function addKey(vaultId: string, role: "editor" | "viewer"): Promise<string> {
  const key = generateApiKey();
  d1.db
    .prepare(`INSERT INTO api_key (id, vault_id, name, key_hash, key_prefix, created_at, role) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(crypto.randomUUID(), vaultId, `${role} key`, await hashApiKey(key), "bz_xxxxx…", Date.now(), role);
  return key;
}

async function listTools(bearer: string, surface: McpSurface = "agent"): Promise<{ status: number; tools: string[] }> {
  const url = new URL(`http://localhost${surface === "agent" ? "/mcp/agent" : "/mcp"}`);
  const request = new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": "203.0.113.9",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const event = {
    locals: { user: null },
    platform: { env: { DB: d1, VAULT_DO }, context: { waitUntil: () => {} } },
    params: {},
    request,
    url,
  } as unknown as RequestEvent;
  const res = await handleMcpRequest(event, surface);
  const text = await res.text();
  const tools = [...text.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]);
  return { status: res.status, tools: [...new Set(tools)].sort() };
}

beforeEach(() => {
  d1 = fakeD1();
  seedOwner(d1, "u1", "personal");
  seedOwner(d1, "u1b", "service-vault");
  d1.db.prepare(`UPDATE vault SET provisioned_by = 'sk1' WHERE id = 'service-vault'`).run();
});

describe("bz_ key tool surfaces", () => {
  it("an editor key on a personal vault keeps the account tools", async () => {
    const { status, tools } = await listTools(await addKey("personal", "editor"));
    expect(status).toBe(200);
    expect(tools).toContain("upsert_concept");
    expect(tools).toContain("claim");
    expect(tools).toContain("create_vault");
  });

  it("a viewer key gets the read tools only", async () => {
    const { status, tools } = await listTools(await addKey("service-vault", "viewer"));
    expect(status).toBe(200);
    expect(tools).toEqual([...PUBLIC_VAULT_READ_TOOL_NAMES].sort());
  });

  it("an editor key on a service vault gets no account tools", async () => {
    const { tools } = await listTools(await addKey("service-vault", "editor"));
    expect(tools).toContain("upsert_concept");
    expect(tools).not.toContain("claim");
    expect(tools).not.toContain("create_vault");
  });

  it("a key on an archived vault and a bzs_ service key are refused", async () => {
    const key = await addKey("service-vault", "editor");
    d1.db.prepare(`UPDATE vault SET archived_at = ? WHERE id = 'service-vault'`).run(Date.now());
    expect((await listTools(key)).status).toBe(401);
    expect((await listTools(generateServiceKey())).status).toBe(401);
    expect((await listTools(generateServiceKey(), "directory")).status).toBe(401);
  });
});
