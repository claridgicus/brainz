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
import { generateServiceKey, serviceKeyPrefixOf } from "./service-keys";

let d1: ReturnType<typeof fakeD1>;

/** Every VaultDO call is recorded; none of these tests should reach it. */
let doCalls: string[] = [];
const VAULT_DO = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async (url: string) => {
      doCalls.push(url);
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

async function rpc(
  bearer: string,
  surface: McpSurface,
  body: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
  const url = new URL(`http://localhost${surface === "agent" ? "/mcp/agent" : "/mcp"}`);
  const request = new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": "203.0.113.9",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
  const event = {
    locals: { user: null },
    platform: { env: { DB: d1, VAULT_DO }, context: { waitUntil: () => {} } },
    params: {},
    request,
    url,
  } as unknown as RequestEvent;
  const res = await handleMcpRequest(event, surface);
  return { status: res.status, text: await res.text() };
}

async function listTools(bearer: string, surface: McpSurface = "agent"): Promise<{ status: number; tools: string[] }> {
  const { status, text } = await rpc(bearer, surface, { method: "tools/list", params: {} });
  const tools = [...text.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]);
  return { status, tools: [...new Set(tools)].sort() };
}

beforeEach(() => {
  doCalls = [];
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

/** A real, active service key of u1 with every scope. */
async function addServiceKey(): Promise<string> {
  const key = generateServiceKey();
  d1.db
    .prepare(`INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run("sk1", "u1", "svc", await hashApiKey(key), serviceKeyPrefixOf(key), JSON.stringify(["keys:mint", "vaults:create", "vaults:read-meta"]), Date.now());
  return key;
}

const CALL_UPSERT = {
  method: "tools/call",
  params: { name: "upsert_concept", arguments: { title: "Injected", body: "written by a viewer" } },
};

describe("service keys and viewer keys over MCP", () => {
  it("a real minted bzs_ key is a 401 for tools/list and tools/call on both endpoints", async () => {
    const key = await addServiceKey();
    for (const surface of ["agent", "directory"] as const) {
      expect((await rpc(key, surface, { method: "tools/list", params: {} })).status).toBe(401);
      expect((await rpc(key, surface, CALL_UPSERT)).status).toBe(401);
      expect((await rpc(key, surface, { method: "tools/call", params: { name: "list_concepts", arguments: {} } })).status).toBe(401);
    }
    expect(doCalls).toEqual([]);
  });

  it("a viewer key calling a write tool is refused and nothing reaches the vault", async () => {
    const key = await addKey("service-vault", "viewer");
    for (const surface of ["agent", "directory"] as const) {
      const res = await rpc(key, surface, CALL_UPSERT);
      // The tool isn't registered for a viewer: an isError result naming it.
      expect(res.status).toBe(200);
      expect(res.text).toContain('"isError":true');
      expect(res.text).toContain("Tool upsert_concept not found");
    }
    expect(doCalls).toEqual([]);
  });
});
