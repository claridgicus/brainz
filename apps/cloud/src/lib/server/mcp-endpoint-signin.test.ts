/**
 * Sign-in at connect time (SPEC-CLOUD.md "`/mcp` with OAuth"): `/mcp` answers
 * every request without credentials with the 401 OAuth challenge, so an MCP
 * client runs OAuth while connecting. Driven by the SDK's own OAuth client over
 * the real handler and discovery documents. `/mcp/agent` stays public.
 */
import type { RequestEvent } from "@sveltejs/kit";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// auth.ts (pulled in via the magic-link path) imports $app/server at load.
vi.mock("$app/server", () => ({ getRequestEvent: () => ({}) }));

import { fakeD1 } from "./fake-d1.testutil";
import { handleMcpRequest } from "./mcp-endpoint";
import { authorizationServerMetadata, protectedResourceMetadata } from "./oauth";

const ORIGIN = "https://brainz.example";
const CHALLENGE = `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="vault"`;

let d1: ReturnType<typeof fakeD1>;
beforeEach(() => {
  d1 = fakeD1();
});

/** The Worker's routes this flow touches, by path. */
async function worker(request: Request): Promise<Response> {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/.well-known/oauth-protected-resource/mcp":
      return Response.json(protectedResourceMetadata(ORIGIN));
    case "/.well-known/oauth-authorization-server":
      return Response.json(authorizationServerMetadata(ORIGIN));
    case "/mcp":
    case "/mcp/agent": {
      const event = {
        locals: { user: null },
        platform: { env: { DB: d1, BETTER_AUTH_URL: ORIGIN }, context: { waitUntil: () => {} } },
        params: {},
        request,
        url,
      } as unknown as RequestEvent;
      return handleMcpRequest(event, url.pathname === "/mcp" ? "directory" : "agent");
    }
    default:
      return new Response("not found", { status: 404 });
  }
}

function send(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  return worker(
    new Request(`${ORIGIN}${path}`, {
      method: init.method ?? "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": "203.0.113.9",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
  );
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };

describe("/mcp without credentials", () => {
  it.each([
    ["initialize", { body: INITIALIZE }],
    ["tools/list", { body: LIST }],
    ["tools/call", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vault_stats", arguments: {} } } }],
    ["ping", { body: { jsonrpc: "2.0", id: 1, method: "ping" } }],
    ["a notification", { body: { jsonrpc: "2.0", method: "notifications/initialized" } }],
    ["a batch", { body: [LIST, { jsonrpc: "2.0", id: 3, method: "ping" }] }],
    ["the GET stream", { method: "GET" }],
    ["DELETE", { method: "DELETE" }],
  ])("answers %s with the 401 OAuth challenge", async (_name, init) => {
    const res = await send("/mcp", init);
    expect(res.status).toBe(401);
    // RFC 6750 §3.1: no `error` code, because no token was presented.
    expect(res.headers.get("www-authenticate")).toBe(CHALLENGE);
  });

  it("makes an OAuth client start sign-in while connecting", async () => {
    let authorizeUrl: URL | undefined;
    let verifier = "";
    const provider: OAuthClientProvider = {
      redirectUrl: "http://127.0.0.1:33418/callback",
      clientMetadata: { client_name: "Test client", redirect_uris: ["http://127.0.0.1:33418/callback"] },
      clientInformation: () => ({ client_id: "bzc_test" }),
      tokens: () => undefined,
      saveTokens: () => {},
      redirectToAuthorization: (url) => {
        authorizeUrl = url;
      },
      saveCodeVerifier: (v) => {
        verifier = v;
      },
      codeVerifier: () => verifier,
    };
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      authProvider: provider,
      fetch: (url, init) => worker(new Request(url, init)),
    });
    const client = new Client({ name: "test-client", version: "0.0.0" });

    await expect(client.connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);

    expect(`${authorizeUrl?.origin}${authorizeUrl?.pathname}`).toBe(`${ORIGIN}/oauth/authorize`);
    expect(authorizeUrl?.searchParams.get("client_id")).toBe("bzc_test");
    expect(authorizeUrl?.searchParams.get("resource")).toBe(`${ORIGIN}/mcp`);
    expect(authorizeUrl?.searchParams.get("scope")).toContain("vault");
    expect(authorizeUrl?.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("/mcp/agent without credentials", () => {
  it("still lists signup and sign_in", async () => {
    expect((await send("/mcp/agent", { body: INITIALIZE })).status).toBe(200);
    const res = await send("/mcp/agent", { body: LIST });
    expect(res.status).toBe(200);
    const names = [...(await res.text()).matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(["signup", "sign_in"]);
  });
});
