import { describe, expect, it } from "vitest";
import {
  oauthAuthorizationServerMetadataSchema,
  oauthClientRegistrationResponseSchema,
  oauthErrorSchema,
  oauthProtectedResourceMetadataSchema,
  oauthTokenResponseSchema,
  type OAuthTokenResponse,
} from "@brainz/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import type { Db } from "./db";
import { hashApiKey as sha256Hex } from "./api-keys";
import { applyMigration, fakeD1, seedOwner } from "./fake-d1.testutil";
import { membersDbFrom } from "./members";
import {
  AuthorizationAlreadyExchangedError,
  authorizationServerMetadata,
  connectedAppName,
  createAuthorizationCode,
  fetchClientMetadataDocument,
  handleRevokeRequest,
  handleTokenRequest,
  ipInCidr,
  isAnthropicEgress,
  isDirectoryEgress,
  isOpenAiEgress,
  listConnectedApps,
  revokeConnectedApp,
  supersedeChildrenStatement,
  isCrossSiteFormPost,
  purgeExpiredOAuthState,
  purgeUnusedClients,
  REGISTER_GLOBAL_LIMIT,
  REGISTER_RATE_LIMIT,
  touchClient,
  registrationThrottled,
  protectedResourceMetadata,
  readOAuthForm,
  redirectUriMatches,
  redirectUriProblem,
  registerClient,
  memberRemovalStatements,
  prepareGrantsForVaultDelete,
  randomToken,
  resolveAccessToken,
  s256,
  validateAuthorizeRequest,
  wwwAuthenticate,
  type AuthorizeRequest,
  type FetchLike,
  type VaultSelection,
  vaultScopeOf,
} from "./oauth";

const ISSUER = "https://brainz.example";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(20) + "-._~" + "A1".repeat(10);
/** The post-deploy re-backfill in apps/cloud/README.md ("Migrations 0013–0014"), verbatim. */
const REBACKFILL_SQL =
  "INSERT OR IGNORE INTO oauth_grant_vault (grant_id, vault_id) SELECT id, vault_id FROM oauth_grant g " +
  "WHERE vault_scope='single' AND vault_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM oauth_grant_vault WHERE grant_id=g.id)";
const SINGLE_V1 = { selection: { all: false, vaultIds: ["v1"] }, anchorVaultId: "v1" } as const;
const noFetch: FetchLike = async () => {
  throw new Error("unexpected fetch");
};
const SECRET = "test-oauth-secret";

/** The exchange needs 0023's columns; the older-schema migration tests add just those. */
const add0023Columns = (d1: ReturnType<typeof fakeD1>) =>
  d1.db.exec(`ALTER TABLE oauth_code ADD replayed_at integer; ALTER TABLE oauth_grant ADD code_hash text`);

type MintArgs = { request: AuthorizeRequest; userId: string; selection: VaultSelection; anchorVaultId: string; now: Date };

/**
 * Mint a code for a FRESH authorize request (a new `state` each call; codes
 * are idempotent per request). On a pre-0015 schema (the migration tests) it
 * inserts the legacy row shape directly.
 */
async function mint(d1: ReturnType<typeof fakeD1>, args: MintArgs): Promise<string> {
  const request = { ...args.request, state: crypto.randomUUID() };
  const cols = d1.db.prepare(`PRAGMA table_info(oauth_code)`).all() as { name: string }[];
  if (cols.some((c) => c.name === "request_key")) return createAuthorizationCode(d1, { ...args, request, secret: SECRET });
  const code = randomToken("", 43);
  const scope = vaultScopeOf(args.selection);
  d1.db
    .prepare(
      `INSERT INTO oauth_code (code_hash, client_id, user_id, vault_id, redirect_uri, redirect_uri_explicit, code_challenge, scope, created_at, expires_at, vault_scope, vault_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      await sha256Hex(code),
      request.client.clientId,
      args.userId,
      args.anchorVaultId,
      request.redirectUri,
      request.redirectUriExplicit ? 1 : 0,
      request.codeChallenge,
      request.scope,
      args.now.getTime(),
      args.now.getTime() + 5 * 60 * 1000,
      scope,
      scope === "all" ? null : JSON.stringify(args.selection.vaultIds),
    );
  return code;
}

function setup() {
  const d1 = fakeD1();
  seedOwner(d1, "u1", "v1");
  addMember(d1, "v1", "u1", "owner");
  return d1;
}

function addMember(d1: ReturnType<typeof fakeD1>, vaultId: string, userId: string, role: string) {
  d1.db
    .prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(crypto.randomUUID(), vaultId, userId, role, Date.now());
}

async function authorizeParams(clientId: string, overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: await s256(VERIFIER),
    code_challenge_method: "S256",
    state: "st-1",
    scope: "vault offline_access",
    resource: `${ISSUER}/mcp`,
    ...overrides,
  });
}

/**
 * `d1` with the first statement (or batch with one) starting with `sql` held until release():
 * the request using `db` stops there while the test runs another one on `d1`.
 */
function heldAt(d1: ReturnType<typeof fakeD1>, sql: string) {
  let hit!: () => void;
  const reached = new Promise<void>((r) => (hit = r));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  const waitIf = async (match: boolean) => {
    if (held || !match) return;
    held = true;
    hit();
    await gate;
  };
  const matching = new Set<unknown>();
  const db: typeof d1 = {
    ...d1,
    async batch(statements) {
      await waitIf(statements.some((st) => matching.has(st)));
      return d1.batch(statements);
    },
    prepare(query: string) {
      const stmt = d1.prepare(query);
      const matches = query.trimStart().startsWith(sql);
      const wait = () => waitIf(matches);
      return {
        bind(...values: unknown[]) {
          const bound = stmt.bind(...values);
          const wrapped = {
            ...bound,
            first: async <T>() => (await wait(), bound.first<T>()),
            all: async <T>() => (await wait(), bound.all<T>()),
            run: async () => (await wait(), bound.run()),
          };
          if (matches) matching.add(wrapped);
          return wrapped;
        },
      };
    },
  };
  return { db, reached, release };
}

/** Register a public client and walk authorize → code → token. */
async function connect(
  d1: ReturnType<typeof fakeD1>,
  now = new Date(),
  vaults: { selection: VaultSelection; anchorVaultId: string } = SINGLE_V1,
) {
  const client = await registerClient(
    d1,
    { redirect_uris: [CLAUDE_CALLBACK, "http://localhost/callback"], token_endpoint_auth_method: "none", client_name: "Claude" },
    now,
  );
  const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
  if (!v.ok) throw new Error("authorize failed");
  const code = await mint(d1, { request: v.request, userId: "u1", ...vaults, now });
  const res = await handleTokenRequest(
    { db: d1, now, fetchImpl: noFetch },
    { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
    null,
  );
  return { client, code, res, tokens: res.body as OAuthTokenResponse };
}

describe("discovery documents", () => {
  it("protected-resource metadata names /mcp and the issuer", () => {
    const prm = protectedResourceMetadata(ISSUER);
    expect(oauthProtectedResourceMetadataSchema.safeParse(prm).success).toBe(true);
    expect(prm.resource).toBe(`${ISSUER}/mcp`);
    expect(prm.authorization_servers).toEqual([ISSUER]);
  });

  it("AS metadata advertises S256, DCR, CIMD and public clients", () => {
    const as = authorizationServerMetadata(ISSUER);
    expect(oauthAuthorizationServerMetadataSchema.safeParse(as).success).toBe(true);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.registration_endpoint).toBe(`${ISSUER}/oauth/register`);
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.token_endpoint_auth_methods_supported).toContain("none");
  });

  it("the no-token 401 challenge has no error code (RFC 6750 §3.1)", () => {
    const h = wwwAuthenticate(ISSUER);
    expect(h).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp", scope="vault"`,
    );
    expect(h).not.toContain("error");
  });

  it("a rejected token's challenge carries invalid_token (quotes stripped)", () => {
    const h = wwwAuthenticate(ISSUER, { invalidToken: 'expired "token"' });
    expect(h).toMatch(/^Bearer error="invalid_token", error_description="expired token"/);
    expect(h).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
  });
});

describe("redirect URIs", () => {
  it("registration accepts https and loopback http only", () => {
    expect(redirectUriProblem(CLAUDE_CALLBACK)).toBeNull();
    expect(redirectUriProblem("http://localhost:3118/callback")).toBeNull();
    expect(redirectUriProblem("http://127.0.0.1/callback")).toBeNull();
    expect(redirectUriProblem("http://[::1]:9/cb")).toBeNull();
    expect(redirectUriProblem("http://evil.example/cb")).not.toBeNull();
    expect(redirectUriProblem("https://x.example/cb#frag")).not.toBeNull();
    expect(redirectUriProblem("javascript:alert(1)")).not.toBeNull();
    expect(redirectUriProblem("not a url")).not.toBeNull();
  });

  it("matches exactly, except loopback ports", () => {
    const reg = [CLAUDE_CALLBACK, "http://localhost/callback", "http://127.0.0.1/callback"];
    expect(redirectUriMatches(reg, CLAUDE_CALLBACK)).toBe(true);
    expect(redirectUriMatches(reg, "http://localhost:3118/callback")).toBe(true);
    expect(redirectUriMatches(reg, "http://127.0.0.1:55555/callback")).toBe(true);
    expect(redirectUriMatches(reg, "http://localhost:3118/other")).toBe(false);
    expect(redirectUriMatches(reg, "https://claude.ai:444/api/mcp/auth_callback")).toBe(false);
    expect(redirectUriMatches(reg, "https://claude.ai/api/mcp/auth_callback?x=1")).toBe(false);
    expect(redirectUriMatches(reg, "http://localhost.evil.example:3118/callback")).toBe(false);
  });
});

describe("dynamic client registration", () => {
  it("registers a public client with no secret", async () => {
    const d1 = fakeD1();
    const res = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, new Date());
    expect(oauthClientRegistrationResponseSchema.safeParse(res).success).toBe(true);
    expect(res.client_id).toMatch(/^bzc_/);
    expect(res.client_secret).toBeUndefined();
    expect(res.grant_types).toContain("refresh_token");
  });

  it("issues a hashed secret to confidential clients (default method)", async () => {
    const d1 = fakeD1();
    const res = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK] }, new Date());
    expect(res.token_endpoint_auth_method).toBe("client_secret_basic");
    expect(res.client_secret).toMatch(/^bzcs_/);
    const row = d1.db.prepare(`SELECT client_secret_hash FROM oauth_client`).get() as { client_secret_hash: string };
    expect(row.client_secret_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects bad redirect URIs and unsupported grants", async () => {
    const d1 = fakeD1();
    await expect(registerClient(d1, { redirect_uris: ["http://evil.example/cb"] }, new Date())).rejects.toMatchObject({
      code: "invalid_redirect_uri",
    });
    await expect(
      registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], grant_types: ["client_credentials"] }, new Date()),
    ).rejects.toMatchObject({ code: "invalid_client_metadata" });
    await expect(registerClient(d1, { redirect_uris: [] }, new Date())).rejects.toMatchObject({
      code: "invalid_client_metadata",
    });
  });

  it("caps registrations at 5 redirect URIs of 512 chars", async () => {
    const d1 = fakeD1();
    const six = Array.from({ length: 6 }, (_, i) => `https://x.example/cb${i}`);
    await expect(registerClient(d1, { redirect_uris: six }, new Date())).rejects.toMatchObject({
      code: "invalid_client_metadata",
    });
    const long = `https://x.example/${"a".repeat(500)}`;
    await expect(registerClient(d1, { redirect_uris: [long] }, new Date())).rejects.toMatchObject({
      code: "invalid_client_metadata",
    });
    await expect(
      registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], logo_uri: `https://x/${"a".repeat(600)}` }, new Date()),
    ).rejects.toMatchObject({ code: "invalid_client_metadata" });
  });

  it("refuses an over-limit bucket without recording another row", async () => {
    const d1 = fakeD1();
    const now = new Date();
    for (let i = 0; i <= REGISTER_RATE_LIMIT; i++) await registrationThrottled(d1, "198.51.100.1", now);
    const rows = () => (d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_register_events`).get() as { n: number }).n;
    const before = rows();
    for (let i = 0; i < 50; i++) expect(await registrationThrottled(d1, "198.51.100.1", now)).toBe(true);
    expect(rows()).toBe(before);
  });

  it("caps registrations globally across buckets (non-Anthropic)", async () => {
    const d1 = fakeD1();
    const now = new Date();
    const insert = d1.db.prepare(`INSERT INTO oauth_register_events (id, ip, created_at) VALUES (?, ?, ?)`);
    d1.db.transaction(() => {
      for (let i = 0; i < REGISTER_GLOBAL_LIMIT; i++) insert.run(`e${i}`, `bucket-${i}`, now.getTime());
    })();
    expect(REGISTER_GLOBAL_LIMIT).toBeGreaterThanOrEqual(20_000);
    expect(await registrationThrottled(d1, "192.0.2.200", now)).toBe(true);
    // Anthropic's egress is never subject to it.
    expect(await registrationThrottled(d1, "160.79.105.3", now)).toBe(false);
  });

  it("limits registrations per IP, exempting Anthropic's egress range", async () => {
    const d1 = fakeD1();
    const now = new Date();
    for (let i = 0; i < REGISTER_RATE_LIMIT; i++) {
      expect(await registrationThrottled(d1, "203.0.113.9", now)).toBe(false);
    }
    expect(await registrationThrottled(d1, "203.0.113.9", now)).toBe(true);
    expect(await registrationThrottled(d1, "203.0.113.10", now)).toBe(false);
    // An hour later the window has moved on.
    expect(await registrationThrottled(d1, "203.0.113.9", new Date(now.getTime() + 61 * 60 * 1000))).toBe(false);
    for (let i = 0; i < REGISTER_RATE_LIMIT * 3; i++) {
      expect(await registrationThrottled(d1, "160.79.104.17", now)).toBe(false);
    }
  });

  it("buckets IPv6 registrations by /48, so rotating /64s doesn't multiply the limit", async () => {
    const d1 = fakeD1();
    const now = new Date();
    for (let i = 0; i < REGISTER_RATE_LIMIT; i++) {
      // A different /64 (and address) inside 2001:db8:aa::/48 every time.
      expect(await registrationThrottled(d1, `2001:db8:aa:${i.toString(16)}::1`, now)).toBe(false);
    }
    expect(await registrationThrottled(d1, "2001:db8:aa:ffff::9", now)).toBe(true);
    // A different /48 is a different bucket.
    expect(await registrationThrottled(d1, "2001:db8:ab::1", now)).toBe(false);
  });

  it("exempts OpenAI's published ChatGPT egress from the DCR limits", async () => {
    const d1 = fakeD1();
    const now = new Date();
    // 100.31.168.162/32 is in the openai-egress snapshot.
    expect(isOpenAiEgress("100.31.168.162")).toBe(true);
    for (let i = 0; i < REGISTER_RATE_LIMIT * 3; i++) {
      expect(await registrationThrottled(d1, "100.31.168.162", now)).toBe(false);
    }
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_register_events`).get()).toEqual({ n: 0 });
  });

  it("daily purge drops expired codes and tokens, dead grants and their idle clients", async () => {
    const d1 = setup();
    const day = 24 * 60 * 60 * 1000;
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * day);
    const grantOf = (clientId: string) =>
      (d1.db.prepare(`SELECT id FROM oauth_grant WHERE client_id = ?`).get(clientId) as { id: string }).id;
    const revoke = (clientId: string, when: Date) =>
      d1.db.prepare(`UPDATE oauth_grant SET revoked_at = ? WHERE client_id = ?`).run(when.getTime(), clientId);
    const count = (sql: string, ...args: unknown[]) => (d1.db.prepare(sql).get(...args) as { n: number }).n;

    // Live, and refreshed once: the rotated (used, unexpired) refresh token stays for reuse detection.
    const live = await connect(d1, ago(2));
    const liveGrant = grantOf(live.client.client_id);
    const rotated = await handleTokenRequest(
      { db: d1, now: ago(1), fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: live.tokens.refresh_token, client_id: live.client.client_id },
      null,
    );
    // Abandoned: its last refresh token expired 10 days ago, so the grant is tokenless.
    const abandoned = await connect(d1, ago(40));
    const abandonedGrant = grantOf(abandoned.client.client_id);
    // Revoked recently: tokens go, grant and client stay (30-day retention).
    const recent = await connect(d1, ago(5));
    revoke(recent.client.client_id, ago(4));
    // Revoked long ago: grant goes, then its idle client.
    const old = await connect(d1, ago(50));
    revoke(old.client.client_id, ago(35));
    const oldGrant = grantOf(old.client.client_id);
    // Codes: one a day past expiry, one just expired.
    const code = (hash: string, expires: Date) =>
      d1.db
        .prepare(
          `INSERT INTO oauth_code (code_hash, client_id, user_id, vault_id, redirect_uri, code_challenge, scope, created_at, expires_at)
           VALUES (?, 'bzc_x', 'u1', 'v1', ?, 'c', 'vault', ?, ?)`,
        )
        .run(hash, CLAUDE_CALLBACK, expires.getTime() - 5 * 60 * 1000, expires.getTime());
    code("stale-code", ago(2));
    code("fresh-code", new Date(now.getTime() - 60 * 60 * 1000));

    await purgeExpiredOAuthState(d1, now);

    // Both 1-hour access tokens are gone; the rotated and the current refresh token stay.
    expect(d1.db.prepare(`SELECT kind, used_at IS NOT NULL AS used FROM oauth_token WHERE grant_id = ? ORDER BY used`).all(liveGrant)).toEqual([
      { kind: "refresh", used: 0 },
      { kind: "refresh", used: 1 },
    ]);
    expect(count(`SELECT COUNT(*) AS n FROM oauth_token WHERE expires_at < ?`, now.getTime())).toBe(0);
    const grants = (d1.db.prepare(`SELECT id FROM oauth_grant`).all() as { id: string }[]).map((r) => r.id);
    expect(grants).toContain(liveGrant);
    expect(grants).toContain(grantOf(recent.client.client_id));
    expect(grants).not.toContain(abandonedGrant);
    expect(grants).not.toContain(oldGrant);
    expect(count(`SELECT COUNT(*) AS n FROM oauth_token WHERE grant_id = ?`, grantOf(recent.client.client_id))).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM oauth_grant_vault WHERE grant_id IN (?, ?)`, abandonedGrant, oldGrant)).toBe(0);
    const clients = (d1.db.prepare(`SELECT client_id FROM oauth_client`).all() as { client_id: string }[]).map(
      (r) => r.client_id,
    );
    expect(clients).toContain(live.client.client_id);
    expect(clients).toContain(recent.client.client_id);
    expect(clients).not.toContain(abandoned.client.client_id);
    expect(clients).not.toContain(old.client.client_id);
    const codes = (d1.db.prepare(`SELECT code_hash FROM oauth_code`).all() as { code_hash: string }[]).map(
      (r) => r.code_hash,
    );
    expect(codes).toContain("fresh-code");
    expect(codes).not.toContain("stale-code");
    // The live connection still refreshes after the purge.
    const refreshed = await handleTokenRequest(
      { db: d1, now, fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: (rotated.body as OAuthTokenResponse).refresh_token, client_id: live.client.client_id },
      null,
    );
    expect(refreshed.status).toBe(200);
  });

  it("matches IPv4 and IPv6 CIDRs", () => {
    expect(ipInCidr("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipInCidr("11.1.2.3", "10.0.0.0/8")).toBe(false);
    expect(ipInCidr("104.192.219.207", "104.192.219.204/30")).toBe(true);
    expect(ipInCidr("104.192.219.208", "104.192.219.204/30")).toBe(false);
    expect(ipInCidr("1.2.3.4", "0.0.0.0/0")).toBe(true);
    expect(ipInCidr("2001:db8::1", "2001:db8::/32")).toBe(true);
    expect(ipInCidr("2001:db9::1", "2001:db8::/32")).toBe(false);
    expect(ipInCidr("2001:db8::1", "10.0.0.0/8")).toBe(false);
    expect(ipInCidr("999.1.1.1", "0.0.0.0/0")).toBe(false);
    expect(isOpenAiEgress("192.0.2.1")).toBe(false);
    expect(isDirectoryEgress("160.79.110.1")).toBe(true);
    expect(isDirectoryEgress("100.31.168.162")).toBe(true);
    expect(isDirectoryEgress("192.0.2.1")).toBe(false);
  });

  it("recognises exactly 160.79.104.0/21 as Anthropic egress", () => {
    expect(isAnthropicEgress("160.79.104.0")).toBe(true);
    expect(isAnthropicEgress("160.79.111.255")).toBe(true);
    expect(isAnthropicEgress("160.79.103.255")).toBe(false);
    expect(isAnthropicEgress("160.79.112.0")).toBe(false);
    expect(isAnthropicEgress("2001:db8::1")).toBe(false);
    expect(isAnthropicEgress("local")).toBe(false);
  });

  it("purges grantless clients only after 30 idle days, counting authorize use", async () => {
    const d1 = setup();
    const day = 24 * 60 * 60 * 1000;
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * day);
    const reg = (when: Date) =>
      registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, when);
    const dayOld = await reg(ago(2)); // cached by e.g. Claude Code: must survive
    const stale = await reg(ago(31));
    const staleButUsed = await reg(ago(40));
    await touchClient(d1, staleButUsed.client_id, ago(3));
    const { client: connected } = await connect(d1, ago(45));
    // A client whose only grant was cascade-deleted with its vault.
    const orphaned = await reg(ago(10));
    d1.db.prepare(`INSERT INTO oauth_register_events (id, ip, created_at) VALUES ('e1', '1.2.3.4', ?)`).run(ago(1).getTime());
    await purgeUnusedClients(d1, now);
    const ids = (d1.db.prepare(`SELECT client_id FROM oauth_client`).all() as { client_id: string }[]).map((r) => r.client_id);
    expect(ids).toContain(dayOld.client_id);
    expect(ids).toContain(staleButUsed.client_id);
    expect(ids).toContain(connected.client_id);
    expect(ids).toContain(orphaned.client_id);
    expect(ids).not.toContain(stale.client_id);
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_register_events`).get()).toEqual({ n: 0 });
  });

});

describe("client ID metadata documents", () => {
  const URL_ID = "https://claude.ai/oauth/claude-code-client-metadata";
  const doc = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      client_id: URL_ID,
      client_name: "Claude Code",
      redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
      ...over,
    });
  const serving = (body: string, status = 200, type = "application/json"): FetchLike => async () =>
    new Response(body, { status, headers: { "content-type": type } });

  it("accepts a self-consistent document and names the host", async () => {
    const c = await fetchClientMetadataDocument(URL_ID, serving(doc()));
    expect(c).toMatchObject({ kind: "cimd", displayName: "claude.ai", selfAsserted: false, authMethod: "none" });
  });

  it("rejects mismatched ids, redirects, bad URIs, confidential methods and oversize docs", async () => {
    expect(await fetchClientMetadataDocument(URL_ID, serving(doc({ client_id: "https://other.example/x" })))).toBeNull();
    expect(await fetchClientMetadataDocument(URL_ID, serving(doc(), 302))).toBeNull();
    expect(await fetchClientMetadataDocument(URL_ID, serving(doc({ redirect_uris: ["http://evil.example/cb"] })))).toBeNull();
    expect(
      await fetchClientMetadataDocument(URL_ID, serving(doc({ token_endpoint_auth_method: "client_secret_basic" }))),
    ).toBeNull();
    expect(await fetchClientMetadataDocument(URL_ID, serving(doc({ pad: "x".repeat(20_000) })))).toBeNull();
    expect(await fetchClientMetadataDocument(URL_ID, serving("not json"))).toBeNull();
    expect(await fetchClientMetadataDocument(URL_ID, serving(doc(), 200, "text/html"))).toBeNull();
  });

  it("streams the body and gives up past 16 KB without buffering it (no content-length)", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulled++;
        ctrl.enqueue(new Uint8Array(4096).fill(32));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchEndless: FetchLike = async () =>
      new Response(endless, { status: 200, headers: { "content-type": "application/json" } });
    expect(await fetchClientMetadataDocument(URL_ID, fetchEndless)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
  });

  it("never fetches IP-literal, localhost or non-https ids", async () => {
    for (const id of ["https://127.0.0.1/meta", "https://localhost/meta", "http://claude.ai/meta", "https://[::1]/meta"]) {
      expect(await fetchClientMetadataDocument(id, noFetch)).toBeNull();
    }
  });

  it("is resolved at authorize time for a URL client_id", async () => {
    const d1 = fakeD1();
    const params = await authorizeParams(URL_ID, { redirect_uri: "http://localhost:4242/callback" });
    const v = await validateAuthorizeRequest(d1, params, ISSUER, serving(doc()));
    expect(v.ok).toBe(true);
  });

  it("accepts claude.ai's own document, which claude.ai and Cowork connectors use", async () => {
    // Verbatim from https://claude.ai/oauth/mcp-oauth-client-metadata (2026-12-14). The extra
    // jwt-bearer grant type and client_uri must not make the document invalid.
    const CLAUDE_AI_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    const live = JSON.stringify({
      client_id: CLAUDE_AI_ID,
      client_name: "Claude",
      client_uri: "https://claude.ai",
      redirect_uris: [CLAUDE_CALLBACK],
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    const c = await fetchClientMetadataDocument(CLAUDE_AI_ID, serving(live));
    expect(c).toMatchObject({ kind: "cimd", displayName: "claude.ai", redirectUris: [CLAUDE_CALLBACK] });
    const v = await validateAuthorizeRequest(
      fakeD1(),
      await authorizeParams(CLAUDE_AI_ID, { redirect_uri: CLAUDE_CALLBACK }),
      ISSUER,
      serving(live),
    );
    expect(v.ok).toBe(true);
  });
});

describe("authorize validation", () => {
  it("never redirects for an unknown client or unregistered redirect", async () => {
    const d1 = fakeD1();
    const unknown = await validateAuthorizeRequest(d1, await authorizeParams("bzc_nope"), ISSUER, noFetch);
    expect(unknown).toMatchObject({ ok: false, fatal: true });
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, new Date());
    const bad = await validateAuthorizeRequest(
      d1,
      await authorizeParams(client.client_id, { redirect_uri: "https://evil.example/cb" }),
      ISSUER,
      noFetch,
    );
    expect(bad).toMatchObject({ ok: false, fatal: true });
  });

  it("bounces request errors back to the client with state and iss", async () => {
    const d1 = fakeD1();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, new Date());
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://elsewhere.example/mcp" }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id, over), ISSUER, noFetch);
      if (v.ok || v.fatal) throw new Error(`expected a bounce for ${JSON.stringify(over)}`);
      const u = new URL(v.redirectTo);
      expect(u.origin + u.pathname).toBe(CLAUDE_CALLBACK);
      expect(u.searchParams.get("error")).toBe(error);
      expect(u.searchParams.get("state")).toBe("st-1");
      expect(u.searchParams.get("iss")).toBe(ISSUER);
    }
  });

  it("never bounces from the GET: request errors carry a redirect only the consent action may use", async () => {
    // The page load renders every invalid request (see authorize/+page.server.ts);
    // validateAuthorizeRequest still computes the bounce for the POST actions.
    const d1 = fakeD1();
    const evil = await registerClient(d1, { redirect_uris: ["https://evil.example/x"], token_endpoint_auth_method: "none" }, new Date());
    const v = await validateAuthorizeRequest(
      d1,
      await authorizeParams(evil.client_id, { redirect_uri: "https://evil.example/x", response_type: "bad" }),
      ISSUER,
      noFetch,
    );
    expect(v).toMatchObject({ ok: false, fatal: false });
  });

  it("defaults the redirect when exactly one is registered", async () => {
    const d1 = fakeD1();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, new Date());
    const params = await authorizeParams(client.client_id);
    params.delete("redirect_uri");
    const v = await validateAuthorizeRequest(d1, params, ISSUER, noFetch);
    expect(v.ok && v.request.redirectUri).toBe(CLAUDE_CALLBACK);
    expect(v.ok && v.request.redirectUriExplicit).toBe(false);
  });
});

describe("token endpoint", () => {
  it("exchanges a code for a Bearer pair bound to the vault", async () => {
    const d1 = setup();
    const { res, tokens } = await connect(d1);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(oauthTokenResponseSchema.safeParse(tokens).success).toBe(true);
    const access = await resolveAccessToken(d1, tokens.access_token, new Date());
    expect(access).toMatchObject({
      ok: true,
      userId: "u1",
      vaultScope: "single",
      vaults: [{ id: "v1", slug: "v1", role: "owner", ownerId: "u1" }],
    });
    // Hashed at rest: no plaintext token anywhere in the table.
    const rows = d1.db.prepare(`SELECT token_hash FROM oauth_token`).all() as { token_hash: string }[];
    expect(rows.some((r) => r.token_hash === tokens.access_token)).toBe(false);
  });

  it("burns a code on replay and revokes the grant it produced", async () => {
    const d1 = setup();
    const { client, code, tokens } = await connect(d1);
    const replay = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: client.client_id },
      null,
    );
    expect(replay.status).toBe(400);
    expect(replay.body).toMatchObject({ error: "invalid_grant" });
    expect((await resolveAccessToken(d1, tokens.access_token, new Date())).ok).toBe(false);
  });

  it("a replay while the first exchange is still in flight kills the grant too", async () => {
    const d1 = setup();
    const now = new Date();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const code = await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    const form = {
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: CLAUDE_CALLBACK,
      client_id: client.client_id,
    };
    const { db, reached, release } = heldAt(d1, "INSERT INTO oauth_grant ");
    const first = handleTokenRequest({ db, now, fetchImpl: noFetch }, form, null);
    await reached;
    const replay = await handleTokenRequest({ db: d1, now, fetchImpl: noFetch }, form, null);
    expect(replay.body).toMatchObject({ error: "invalid_grant" });
    release();
    expect(await first).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    for (const t of ["oauth_grant", "oauth_grant_vault", "oauth_token"]) {
      expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    }
  });

  it("rejects a wrong verifier, wrong redirect, expired code and another client", async () => {
    const d1 = setup();
    const now = new Date();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
    const other = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const freshCode = () => mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    const deps = { db: d1, now, fetchImpl: noFetch };
    const base = {
      grant_type: "authorization_code",
      client_id: client.client_id,
      code_verifier: VERIFIER,
      redirect_uri: CLAUDE_CALLBACK,
    };

    const wrongVerifier = await handleTokenRequest(deps, { ...base, code: await freshCode(), code_verifier: "w".repeat(43) }, null);
    expect(wrongVerifier.body).toMatchObject({ error: "invalid_grant" });
    const wrongRedirect = await handleTokenRequest(deps, { ...base, code: await freshCode(), redirect_uri: "https://x.example/cb" }, null);
    expect(wrongRedirect.body).toMatchObject({ error: "invalid_grant" });
    const otherClient = await handleTokenRequest(deps, { ...base, code: await freshCode(), client_id: other.client_id }, null);
    expect(otherClient.body).toMatchObject({ error: "invalid_grant" });
    const late = await handleTokenRequest(
      { ...deps, now: new Date(now.getTime() + 6 * 60 * 1000) },
      { ...base, code: await freshCode() },
      null,
    );
    expect(late.body).toMatchObject({ error: "invalid_grant" });
    const noPkce = await handleTokenRequest(deps, { ...base, code: await freshCode(), code_verifier: "" }, null);
    expect(noPkce.body).toMatchObject({ error: "invalid_request" });
    const noRedirect = await handleTokenRequest(
      deps,
      { grant_type: "authorization_code", client_id: client.client_id, code_verifier: VERIFIER, code: await freshCode() },
      null,
    );
    expect(noRedirect.body).toMatchObject({ error: "invalid_request" });
    for (const r of [wrongVerifier, wrongRedirect, otherClient, late, noPkce, noRedirect]) {
      expect(oauthErrorSchema.safeParse(r.body).success).toBe(true);
    }
  });

  it("omitting redirect_uri is fine when the authorize request omitted it too", async () => {
    const d1 = setup();
    const now = new Date();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
    const params = await authorizeParams(client.client_id);
    params.delete("redirect_uri");
    const v = await validateAuthorizeRequest(d1, params, ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const code = await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    const res = await handleTokenRequest(
      { db: d1, now, fetchImpl: noFetch },
      { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: client.client_id },
      null,
    );
    expect(res.status).toBe(200);
  });

  it("returns invalid_client, not a 500, for a malformed Basic header", async () => {
    const d1 = setup();
    const deps = { db: d1, now: new Date(), fetchImpl: noFetch };
    for (const header of [`Basic ${btoa("%E0%A4%A:secret")}`, `Basic ${btoa("id:%zz")}`, "Basic !!!not-base64", `Basic ${btoa("nocolon")}`]) {
      const res = await handleTokenRequest(deps, { grant_type: "authorization_code" }, header);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "invalid_client" });
    }
  });

  describe("refresh grace window (token family)", () => {
    async function family() {
      const d1 = setup();
      const { client, tokens } = await connect(d1);
      const t0 = Date.now();
      const at = (ms: number) => ({ db: d1, now: new Date(t0 + ms), fetchImpl: noFetch });
      const refresh = (token: string, ms = 0) =>
        handleTokenRequest(at(ms), { grant_type: "refresh_token", refresh_token: token, client_id: client.client_id }, null);
      const live = async (access: string, ms = 0) => (await resolveAccessToken(d1, access, new Date(t0 + ms))).ok;
      return { d1, client, tokens, refresh, live };
    }

    it("a retry inside the window gets a new pair and supersedes the first one", async () => {
      const { tokens, refresh, live } = await family();
      const a = (await refresh(tokens.refresh_token, 0)).body as OAuthTokenResponse;
      const retry = await refresh(tokens.refresh_token, 30_000);
      expect(retry.status).toBe(200);
      const b = retry.body as OAuthTokenResponse;
      // Exactly one live chain: the retry's pair. The first pair is superseded.
      expect(await live(b.access_token, 30_000)).toBe(true);
      expect(await live(a.access_token, 30_000)).toBe(false);
      // The surviving chain keeps working.
      expect((await refresh(b.refresh_token, 40_000)).status).toBe(200);
    });

    it("presenting a superseded sibling later is reuse and revokes the grant", async () => {
      const { tokens, refresh, live } = await family();
      const legit = (await refresh(tokens.refresh_token, 0)).body as OAuthTokenResponse;
      // A thief replays the stolen parent inside the window…
      const thief = (await refresh(tokens.refresh_token, 10_000)).body as OAuthTokenResponse;
      expect(await live(thief.access_token, 10_000)).toBe(true);
      // …and the legitimate client's next refresh trips reuse detection.
      const next = await refresh(legit.refresh_token, 20_000);
      expect(next.body).toMatchObject({ error: "invalid_grant" });
      expect(await live(thief.access_token, 20_000)).toBe(false);
      expect((await refresh(thief.refresh_token, 21_000)).body).toMatchObject({ error: "invalid_grant" });
    });

    it("no grace once the chain has moved on past the token", async () => {
      const { tokens, refresh, live } = await family();
      const a = (await refresh(tokens.refresh_token, 0)).body as OAuthTokenResponse;
      const c = (await refresh(a.refresh_token, 5_000)).body as OAuthTokenResponse;
      const replay = await refresh(tokens.refresh_token, 10_000);
      expect(replay.body).toMatchObject({ error: "invalid_grant" });
      expect(await live(c.access_token, 10_000)).toBe(false);
    });

    it("repeated retries never leave more than one live pair", async () => {
      const { d1, tokens, refresh } = await family();
      for (let i = 0; i < 5; i++) expect((await refresh(tokens.refresh_token, i * 1000)).status).toBe(200);
      const liveRefresh = d1.db
        .prepare(`SELECT COUNT(*) AS n FROM oauth_token WHERE kind = 'refresh' AND used_at IS NULL AND revoked_at IS NULL`)
        .get() as { n: number };
      expect(liveRefresh.n).toBe(1);
    });

    it("two refreshes of one token at once: the last to commit wins, never two live chains", async () => {
      const d1 = setup();
      const { client, tokens } = await connect(d1);
      // X = a refresh that read the token as unused, held just before its transaction.
      const { db: held, reached: atInsert, release } = heldAt(d1, "INSERT INTO oauth_token");
      const form = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id };
      const now = new Date();
      const x = handleTokenRequest({ db: held, now, fetchImpl: noFetch }, form, null);
      await atInsert;
      // Y = the same token again, committed first. X then becomes the grace re-issue.
      const y = await handleTokenRequest({ db: d1, now, fetchImpl: noFetch }, form, null);
      expect(y.status).toBe(200);
      release();
      expect((await x).status).toBe(200);
      const live = (kind: string) =>
        (
          d1.db
            .prepare(
              `SELECT COUNT(*) AS n FROM oauth_token WHERE kind = ? AND parent_hash IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL`,
            )
            .get(kind) as { n: number }
        ).n;
      expect(live("refresh")).toBe(1);
      expect(live("access")).toBe(1);
      // The survivor is X's pair (the last to commit).
      const xPair = (await x).body as OAuthTokenResponse;
      expect((await resolveAccessToken(d1, xPair.access_token, now)).ok).toBe(true);
      expect((await resolveAccessToken(d1, (y.body as OAuthTokenResponse).access_token, now)).ok).toBe(false);
    });

    it("a token superseded while its own refresh is in flight starts no second chain", async () => {
      const { d1, client, tokens, refresh, live } = await family();
      const c1 = (await refresh(tokens.refresh_token)).body as OAuthTokenResponse;
      // X refreshes C1 and has read it as current, but not claimed it yet...
      const { db, reached, release } = heldAt(d1, "UPDATE oauth_token SET used_at");
      const x = handleTokenRequest(
        { db, now: new Date(), fetchImpl: noFetch },
        { grant_type: "refresh_token", refresh_token: c1.refresh_token, client_id: client.client_id },
        null,
      );
      await reached;
      // ...when Y's grace re-issue of the parent supersedes C1.
      const c2 = await refresh(tokens.refresh_token);
      expect(c2.status).toBe(200);
      release();
      // Presenting a superseded token is reuse: refused, and the grant dies.
      expect(await x).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
      expect(await live((c2.body as OAuthTokenResponse).access_token)).toBe(false);
    });

    it("a grace re-issue whose child rotates while it is in flight is reuse, not a displaced chain", async () => {
      const { d1, client, tokens, refresh, live } = await family();
      const c1 = (await refresh(tokens.refresh_token)).body as OAuthTokenResponse;
      const { db, reached, release } = heldAt(d1, "INSERT INTO oauth_token");
      const retry = handleTokenRequest(
        { db, now: new Date(), fetchImpl: noFetch },
        { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
        null,
      );
      await reached;
      const d = await refresh(c1.refresh_token);
      expect(d.status).toBe(200);
      release();
      expect(await retry).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
      expect(await live((d.body as OAuthTokenResponse).access_token)).toBe(false);
    });

    it("superseding a sibling also kills the chain that grew from it", async () => {
      const d1 = setup();
      const { tokens } = await connect(d1);
      const grant = (d1.db.prepare(`SELECT id FROM oauth_grant`).get() as { id: string }).id;
      const ins = d1.db.prepare(
        `INSERT INTO oauth_token (token_hash, grant_id, kind, created_at, expires_at, parent_hash) VALUES (?, ?, 'refresh', 0, 9e15, ?)`,
      );
      // P → A → B → C, and P → K (the pair being kept).
      ins.run("A", grant, "P");
      ins.run("B", grant, "A");
      ins.run("C", grant, "B");
      ins.run("K", grant, "P");
      ins.run("K-access", grant, "P");
      await supersedeChildrenStatement(d1, "P", ["K", "K-access"], new Date()).run();
      const revoked = (h: string) =>
        (d1.db.prepare(`SELECT revoked_at FROM oauth_token WHERE token_hash = ?`).get(h) as { revoked_at: number | null })
          .revoked_at !== null;
      expect(["A", "B", "C"].map(revoked)).toEqual([true, true, true]);
      expect(revoked("K")).toBe(false);
      expect(revoked("K-access")).toBe(false);
      void tokens;
    });

    it("past the window, re-presenting the rotated token is theft", async () => {
      const { tokens, refresh, live } = await family();
      const a = (await refresh(tokens.refresh_token, 0)).body as OAuthTokenResponse;
      expect((await refresh(tokens.refresh_token, 61_000)).body).toMatchObject({ error: "invalid_grant" });
      expect(await live(a.access_token, 61_000)).toBe(false);
    });
  });

  it("reads the grace override from env, defaulting to 60 s and capped at 300 s", async () => {
    const { refreshGraceFromEnv } = await import("./oauth");
    expect(refreshGraceFromEnv(undefined)).toBe(60);
    expect(refreshGraceFromEnv("")).toBe(60);
    expect(refreshGraceFromEnv("nope")).toBe(60);
    expect(refreshGraceFromEnv("-1")).toBe(60);
    expect(refreshGraceFromEnv("3")).toBe(3);
    // Clamped: a long window would make the family-split check meaningless.
    expect(refreshGraceFromEnv("1000")).toBe(300);
  });

  it("rotates refresh tokens and treats reuse as theft", async () => {
    const d1 = setup();
    const { client, tokens } = await connect(d1);
    const deps = { db: d1, now: new Date(), fetchImpl: noFetch };
    // Reuse is judged a minute later, past the race grace window.
    const later = { ...deps, now: new Date(deps.now.getTime() + 61_000) };
    const refresh = (token: string, clientId = client.client_id, d = deps) =>
      handleTokenRequest(d, { grant_type: "refresh_token", refresh_token: token, client_id: clientId }, null);

    const second = await refresh(tokens.refresh_token);
    expect(second.status).toBe(200);
    const pair = second.body as OAuthTokenResponse;
    expect(pair.refresh_token).not.toBe(tokens.refresh_token);
    expect((await resolveAccessToken(d1, pair.access_token, new Date())).ok).toBe(true);

    const reuse = await refresh(tokens.refresh_token, client.client_id, later);
    expect(reuse.body).toMatchObject({ error: "invalid_grant" });
    // The whole grant is dead, including the pair issued by the rotation.
    expect((await resolveAccessToken(d1, pair.access_token, later.now)).ok).toBe(false);
    expect((await refresh(pair.refresh_token, client.client_id, later)).body).toMatchObject({ error: "invalid_grant" });
  });

  it("a refresh token presented by another client fails without burning the grant", async () => {
    const d1 = setup();
    const { client, tokens } = await connect(d1);
    const other = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, new Date());
    const deps = { db: d1, now: new Date(), fetchImpl: noFetch };
    const stolen = await handleTokenRequest(
      deps,
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: other.client_id },
      null,
    );
    expect(stolen.body).toMatchObject({ error: "invalid_grant" });
    const legit = await handleTokenRequest(
      deps,
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(legit.status).toBe(200);
  });

  it("authenticates confidential clients (Basic and post) and rejects missing secrets", async () => {
    const d1 = setup();
    const now = new Date();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK] }, now);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const deps = { db: d1, now, fetchImpl: noFetch };
    const code = await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    const form = {
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      client_id: client.client_id,
      redirect_uri: CLAUDE_CALLBACK,
    };

    const missing = await handleTokenRequest(deps, form, null);
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ error: "invalid_client" });
    const wrongBasic = await handleTokenRequest(deps, {}, `Basic ${btoa(`${client.client_id}:nope`)}`);
    expect(wrongBasic.status).toBe(401);
    expect(wrongBasic.headers["www-authenticate"]).toMatch(/^Basic/);

    const basic = await handleTokenRequest(
      deps,
      { ...form, client_id: "" },
      `Basic ${btoa(`${client.client_id}:${client.client_secret}`)}`,
    );
    expect(basic.status).toBe(200);
    const code2 = await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    const post = await handleTokenRequest(deps, { ...form, code: code2, client_secret: client.client_secret! }, null);
    expect(post.status).toBe(200);
  });

  it("rejects unknown grant types", async () => {
    const d1 = setup();
    const { client } = await connect(d1);
    const res = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "client_credentials", client_id: client.client_id },
      null,
    );
    expect(res.body).toMatchObject({ error: "unsupported_grant_type" });
  });
});

describe("access resolution", () => {
  it("follows the user's current membership", async () => {
    const d1 = setup();
    const { client, tokens } = await connect(d1);
    d1.db.prepare(`UPDATE vault_member SET role = 'viewer' WHERE user_id = 'u1'`).run();
    expect(await resolveAccessToken(d1, tokens.access_token, new Date())).toMatchObject({
      ok: true,
      vaults: [{ id: "v1", role: "viewer" }],
    });
    d1.db.prepare(`DELETE FROM vault_member WHERE user_id = 'u1'`).run();
    expect(await resolveAccessToken(d1, tokens.access_token, new Date())).toEqual({ ok: false, reason: "invalid" });
    const refresh = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(refresh.body).toMatchObject({ error: "invalid_grant" });
  });

  it("expires access tokens after an hour and honours provisional-owner expiry", async () => {
    const d1 = setup();
    const { tokens } = await connect(d1);
    const later = new Date(Date.now() + 61 * 60 * 1000);
    expect((await resolveAccessToken(d1, tokens.access_token, later)).ok).toBe(false);
    d1.db.prepare(`UPDATE user SET expires_at = 1000 WHERE id = 'u1'`).run();
    expect(await resolveAccessToken(d1, tokens.access_token, new Date())).toEqual({ ok: false, reason: "owner_expired" });
  });

  it("rejects malformed and API-key-shaped tokens without a lookup", async () => {
    const d1 = setup();
    expect((await resolveAccessToken(d1, `bz_${"a".repeat(32)}`, new Date())).ok).toBe(false);
    expect((await resolveAccessToken(d1, "bzat_short", new Date())).ok).toBe(false);
  });

  it("revocation kills the grant and always answers 200", async () => {
    const d1 = setup();
    const { client, tokens } = await connect(d1);
    const deps = { db: d1, now: new Date(), fetchImpl: noFetch };
    const unknown = await handleRevokeRequest(deps, { token: "bzat_nothing", client_id: client.client_id }, null);
    expect(unknown.status).toBe(200);
    const res = await handleRevokeRequest(deps, { token: tokens.refresh_token, client_id: client.client_id }, null);
    expect(res.status).toBe(200);
    expect((await resolveAccessToken(d1, tokens.access_token, new Date())).ok).toBe(false);
  });
});

describe("connected apps", () => {
  it("lists the user's live grants with client name, vaults, created and last refresh", async () => {
    const d1 = setup();
    d1.db.prepare(`UPDATE vault SET name = 'Alpha' WHERE id = 'v1'`).run();
    const t0 = new Date(Date.UTC(2026, 11, 1));
    const { client, tokens } = await connect(d1, t0);
    let apps = await listConnectedApps(d1, "u1", t0);
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({
      clientName: "Claude",
      clientKind: "dcr",
      vaultScope: "single",
      vaults: [{ id: "v1", name: "Alpha" }],
      createdAt: t0.toISOString(),
      lastRefreshAt: t0.toISOString(),
    });

    // A refresh moves "last refresh" to the newest token.
    const t1 = new Date(t0.getTime() + 2 * 24 * 60 * 60 * 1000);
    const refresh = await handleTokenRequest(
      { db: d1, now: t1, fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(refresh.status).toBe(200);
    apps = await listConnectedApps(d1, "u1", t1);
    expect(apps[0]?.lastRefreshAt).toBe(t1.toISOString());

    // Another user sees none of it.
    expect(await listConnectedApps(d1, "u2", t1)).toEqual([]);
  });

  it("revoking kills every token at once and drops the app from the list", async () => {
    const d1 = setup();
    const now = new Date();
    const { client, tokens } = await connect(d1, now);
    const [app] = await listConnectedApps(d1, "u1", now);
    if (!app) throw new Error("no app");

    // Only the grant's own user can revoke it.
    expect(await revokeConnectedApp(d1, "u2", app.id, now)).toBe(false);
    expect((await resolveAccessToken(d1, tokens.access_token, now)).ok).toBe(true);

    expect(await revokeConnectedApp(d1, "u1", app.id, now)).toBe(true);
    expect((await resolveAccessToken(d1, tokens.access_token, now)).ok).toBe(false);
    const refresh = await handleTokenRequest(
      { db: d1, now, fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(refresh.body).toMatchObject({ error: "invalid_grant" });
    expect(await listConnectedApps(d1, "u1", now)).toEqual([]);
    // Already revoked: nothing to do.
    expect(await revokeConnectedApp(d1, "u1", app.id, now)).toBe(false);
    expect(await revokeConnectedApp(d1, "u1", "no-such-grant", now)).toBe(false);
  });

  it("hides grants whose every token has lapsed", async () => {
    const d1 = setup();
    const now = new Date();
    await connect(d1, now);
    const afterRefreshTtl = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000);
    expect(await listConnectedApps(d1, "u1", afterRefreshTtl)).toEqual([]);
  });

  it("lists an all-vaults grant with the user's current vaults", async () => {
    const d1 = setup();
    d1.db
      .prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run("v3", "u1", "gamma", "Gamma", Date.now());
    addMember(d1, "v3", "u1", "owner");
    const now = new Date();
    await connect(d1, now, { selection: { all: true, vaultIds: [] }, anchorVaultId: "v1" });
    const [app] = await listConnectedApps(d1, "u1", now);
    expect(app?.vaultScope).toBe("all");
    expect(app?.vaults.map((v) => v.id).sort()).toEqual(["v1", "v3"]);
  });

  it("names DCR clients by client_name and CIMD clients by host", () => {
    expect(connectedAppName("bzc_abc", "ChatGPT")).toBe("ChatGPT");
    expect(connectedAppName("bzc_abc", null)).toBe("An unnamed application");
    expect(connectedAppName("https://claude.ai/oauth/mcp-client.json", null)).toBe("claude.ai");
  });
});

describe("cross-site form check (hooks)", () => {
  const url = new URL("https://brainz.example/oauth/authorize?x=1");
  const req = (method: string, type: string | null, origin: string | null, path = "/oauth/authorize") => {
    const headers: Record<string, string> = {};
    if (type) headers["content-type"] = type;
    if (origin) headers.origin = origin;
    return [new Request(`https://brainz.example${path}`, { method, headers, body: method === "GET" ? undefined : "a=1" }), new URL(`https://brainz.example${path}`)] as const;
  };

  it("blocks cross-site and origin-less form posts like SvelteKit does", () => {
    expect(isCrossSiteFormPost(...req("POST", "application/x-www-form-urlencoded", "https://evil.example"))).toBe(true);
    expect(isCrossSiteFormPost(...req("POST", "multipart/form-data; boundary=x", null))).toBe(true);
    expect(isCrossSiteFormPost(...req("POST", "text/plain", null))).toBe(true);
  });

  it("allows same-origin forms, JSON, GETs and the OAuth token/revoke endpoints", () => {
    expect(isCrossSiteFormPost(...req("POST", "application/x-www-form-urlencoded", url.origin))).toBe(false);
    expect(isCrossSiteFormPost(...req("POST", "application/json", null))).toBe(false);
    expect(isCrossSiteFormPost(...req("GET", null, null))).toBe(false);
    expect(isCrossSiteFormPost(...req("POST", "application/x-www-form-urlencoded", null, "/oauth/token"))).toBe(false);
    expect(isCrossSiteFormPost(...req("POST", "application/x-www-form-urlencoded", null, "/oauth/revoke"))).toBe(false);
    expect(isCrossSiteFormPost(...req("POST", "application/x-www-form-urlencoded", null, "/oauth/register"))).toBe(true);
  });
});

describe("readOAuthForm", () => {
  it("parses form-encoded and JSON bodies", async () => {
    const form = await readOAuthForm(
      new Request("https://x/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=a%2Bb",
      }),
    );
    expect(form).toEqual({ grant_type: "authorization_code", code: "a+b" });
    const json = await readOAuthForm(
      new Request("https://x/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", n: 1 }),
      }),
    );
    expect(json).toEqual({ grant_type: "refresh_token" });
  });
});

describe("multi-vault grants", () => {
  /** v1 (u1 owns, "Alpha"), v2 (u2 owns, u1 viewer, "Beta"), v3 (u1 owns, "Gamma"). */
  function multiSetup() {
    const d1 = setup();
    seedOwner(d1, "u2", "v2");
    addMember(d1, "v2", "u2", "owner");
    addMember(d1, "v2", "u1", "viewer");
    d1.db
      .prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run("v3", "u1", "gamma", "Gamma", Date.now());
    addMember(d1, "v3", "u1", "owner");
    d1.db.prepare(`UPDATE vault SET name = 'Alpha' WHERE id = 'v1'`).run();
    d1.db.prepare(`UPDATE vault SET name = 'Beta' WHERE id = 'v2'`).run();
    return d1;
  }
  const pick = (...vaultIds: string[]) => ({ selection: { all: false, vaultIds }, anchorVaultId: vaultIds[0] });
  const ALL = { selection: { all: true, vaultIds: [] }, anchorVaultId: "v1" };
  const ids = async (d1: ReturnType<typeof fakeD1>, token: string, now = new Date()) => {
    const a = await resolveAccessToken(d1, token, now);
    return a.ok ? a.vaults.map((v) => `${v.id}:${v.role}`) : a.reason;
  };
  // Exactly what members.ts deleteMember and DELETE /api/vaults/:id run.
  const removeMember = (d1: ReturnType<typeof fakeD1>, vaultId: string, userId: string) =>
    d1.batch(memberRemovalStatements(d1, { vaultId, userId, now: new Date() }));
  const deleteVault = async (d1: ReturnType<typeof fakeD1>, vaultId: string, now = new Date()) => {
    await prepareGrantsForVaultDelete(d1, vaultId, now);
    d1.db.prepare(`DELETE FROM vault WHERE id = ?`).run(vaultId);
  };

  describe("approve is idempotent per authorize request (double submit)", () => {
    async function request(d1: ReturnType<typeof fakeD1>, now: Date, state = "st-1") {
      const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
      const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id, { state }), ISSUER, noFetch);
      if (!v.ok) throw new Error("authorize failed");
      return { client, request: v.request };
    }
    const approve = (d1: ReturnType<typeof fakeD1>, req: AuthorizeRequest, vaults: ReturnType<typeof pick>, now: Date) =>
      createAuthorizationCode(d1, { request: req, userId: "u1", ...vaults, now, secret: SECRET });
    const exchange = (d1: ReturnType<typeof fakeD1>, clientId: string, code: string, now: Date) =>
      handleTokenRequest(
        { db: d1, now, fetchImpl: noFetch },
        { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: clientId },
        null,
      );
    const codeRows = (d1: ReturnType<typeof fakeD1>) => (d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_code`).get() as { n: number }).n;

    it("a second approve returns the SAME code, with the latest selection, and mints no second row", async () => {
      const d1 = multiSetup();
      const now = new Date();
      const { client, request: req } = await request(d1, now);
      // The live bug: a single-vault click, then a two-vault click, minted two codes.
      const first = await approve(d1, req, pick("v1"), now);
      const second = await approve(d1, req, pick("v1", "v3"), now);
      expect(second).toBe(first);
      expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(codeRows(d1)).toBe(1);
      const res = await exchange(d1, client.client_id, first, now);
      expect(res.status).toBe(200);
      expect(await ids(d1, (res.body as OAuthTokenResponse).access_token)).toEqual(["v1:owner", "v3:owner"]);
    });

    it("concurrent approves all get one code", async () => {
      const d1 = multiSetup();
      const now = new Date();
      const { request: req } = await request(d1, now);
      const codes = await Promise.all([1, 2, 3].map(() => approve(d1, req, pick("v1", "v3"), now)));
      expect(new Set(codes).size).toBe(1);
      expect(codeRows(d1)).toBe(1);
    });

    it("after the exchange a duplicate approve is rejected cleanly and the grant survives (no replay)", async () => {
      const d1 = multiSetup();
      const now = new Date();
      const { client, request: req } = await request(d1, now);
      const code = await approve(d1, req, pick("v1", "v3"), now);
      const res = await exchange(d1, client.client_id, code, now);
      const token = (res.body as OAuthTokenResponse).access_token;
      await expect(approve(d1, req, pick("v1"), now)).rejects.toBeInstanceOf(AuthorizationAlreadyExchangedError);
      expect(codeRows(d1)).toBe(1);
      expect(await ids(d1, token)).toEqual(["v1:owner", "v3:owner"]);
    });

    it("a different authorize request (new state or PKCE challenge, or another user) gets its own code", async () => {
      const d1 = multiSetup();
      const now = new Date();
      const { request: req } = await request(d1, now);
      const code = await approve(d1, req, pick("v1"), now);
      expect(await approve(d1, { ...req, state: "st-2" }, pick("v1"), now)).not.toBe(code);
      expect(await approve(d1, { ...req, codeChallenge: await s256("w".repeat(43)) }, pick("v1"), now)).not.toBe(code);
      const otherUser = await createAuthorizationCode(d1, { request: req, userId: "u2", ...pick("v2"), now, secret: SECRET });
      expect(otherUser).not.toBe(code);
      expect(codeRows(d1)).toBe(4);
    });

    it("an expired, never-exchanged code for the same request is replaced, and the old one stays dead", async () => {
      const d1 = multiSetup();
      const t0 = new Date();
      const { client, request: req } = await request(d1, t0);
      const old = await approve(d1, req, pick("v1"), t0);
      const later = new Date(t0.getTime() + 6 * 60 * 1000);
      const fresh = await approve(d1, req, pick("v1"), later);
      expect(fresh).not.toBe(old);
      expect(codeRows(d1)).toBe(1);
      expect((await exchange(d1, client.client_id, old, later)).body).toMatchObject({ error: "invalid_grant" });
      expect((await exchange(d1, client.client_id, fresh, later)).status).toBe(200);
    });

    it("the code depends on the server secret", async () => {
      const d1 = multiSetup();
      const now = new Date();
      const { request: req } = await request(d1, now);
      const code = await approve(d1, req, pick("v1"), now);
      const other = await createAuthorizationCode(d1, { request: req, userId: "u1", ...pick("v1"), now, secret: "another" });
      expect(other).not.toBe(code);
    });
  });

  it("a grant over two ticked vaults covers both, by name, with each current role", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v2", "v1"));
    const access = await resolveAccessToken(d1, tokens.access_token, new Date());
    expect(access).toMatchObject({ ok: true, vaultScope: "selected" });
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner", "v2:viewer"]);
    const grant = d1.db.prepare(`SELECT vault_id, vault_scope FROM oauth_grant`).get();
    expect(grant).toEqual({ vault_id: "v2", vault_scope: "selected" });
  });

  it("one ticked vault is a single grant: the unchanged Wave OA surface", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v3"));
    expect(await resolveAccessToken(d1, tokens.access_token, new Date())).toMatchObject({
      ok: true,
      vaultScope: "single",
    });
    expect(await ids(d1, tokens.access_token)).toEqual(["v3:owner"]);
  });

  it("removing the member drops that vault, and re-adding them does not restore it", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v1", "v2"));
    await removeMember(d1, "v2", "u1");
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner"]);
    addMember(d1, "v2", "u1", "editor");
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner"]);
  });

  it("losing every covered vault kills the token and the refresh revokes the grant", async () => {
    const d1 = multiSetup();
    const { client, tokens } = await connect(d1, new Date(), pick("v1", "v2"));
    // Membership is checked on every call even before the join rows go.
    d1.db.prepare(`DELETE FROM vault_member WHERE user_id = 'u1'`).run();
    expect(await ids(d1, tokens.access_token)).toBe("invalid");
    const res = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(res.body).toMatchObject({ error: "invalid_grant" });
    expect(d1.db.prepare(`SELECT revoked_at FROM oauth_grant`).get()).not.toEqual({ revoked_at: null });
  });

  it("an all-vaults grant follows membership, including vaults joined later", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), ALL);
    expect(await resolveAccessToken(d1, tokens.access_token, new Date())).toMatchObject({ vaultScope: "all" });
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner", "v2:viewer", "v3:owner"]);
    await removeMember(d1, "v2", "u1");
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner", "v3:owner"]);
    seedOwner(d1, "u3", "v4");
    addMember(d1, "v4", "u1", "editor");
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner", "v3:owner", "v4:editor"]);
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_grant_vault`).get()).toEqual({ n: 0 });
  });

  it("deleting the anchor vault re-anchors a multi-vault grant instead of cascading it", async () => {
    const d1 = multiSetup();
    const selected = await connect(d1, new Date(), pick("v1", "v3"));
    const all = await connect(d1, new Date(), ALL);
    await deleteVault(d1, "v1");
    expect(await ids(d1, selected.tokens.access_token)).toEqual(["v3:owner"]);
    expect(await ids(d1, all.tokens.access_token)).toEqual(["v2:viewer", "v3:owner"]);
  });

  it("a code replay still revokes its grant after the code's anchor vault was deleted", async () => {
    // "selected" re-anchors onto v3; "all" loses its last vault and keeps a NULL anchor.
    for (const [d1, vaults] of [
      [multiSetup(), pick("v1", "v3")],
      [setup(), ALL],
    ] as const) {
      const { client, code } = await connect(d1, new Date(), vaults);
      await deleteVault(d1, "v1");
      expect(d1.db.prepare(`SELECT revoked_at FROM oauth_grant`).all()).toEqual([{ revoked_at: null }]);
      const replay = await handleTokenRequest(
        { db: d1, now: new Date(), fetchImpl: noFetch },
        { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: client.client_id },
        null,
      );
      expect(replay.body).toMatchObject({ error: "invalid_grant" });
      expect(d1.db.prepare(`SELECT revoked_at FROM oauth_grant`).all()).toEqual([{ revoked_at: expect.any(Number) }]);
    }
  });

  it("codes still die with their anchor vault, used or not", async () => {
    const d1 = multiSetup();
    const { client } = await connect(d1, new Date(), pick("v1")); // its grant and code go with v1
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const unused = await mint(d1, { request: v.request, userId: "u1", ...pick("v1", "v3"), now: new Date() });
    await deleteVault(d1, "v1");
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_code`).get()).toEqual({ n: 0 });
    const res = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "authorization_code", code: unused, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
      null,
    );
    expect(res.body).toMatchObject({ error: "invalid_grant" });
  });

  it("a code minted between the vault-delete cleanup and the delete itself is dead too", async () => {
    const d1 = multiSetup();
    const now = new Date();
    const { client } = await connect(d1, now, pick("v3"));
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    await prepareGrantsForVaultDelete(d1, "v1", now);
    const codes = [
      await mint(d1, { request: v.request, userId: "u1", ...pick("v1", "v3"), now }),
      await mint(d1, { request: v.request, userId: "u1", ...ALL, now }),
    ];
    d1.db.prepare(`DELETE FROM vault WHERE id = 'v1'`).run();
    for (const code of codes) {
      const res = await handleTokenRequest(
        { db: d1, now, fetchImpl: noFetch },
        { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
        null,
      );
      expect(res).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    }
  });

  it("deleting the vault a grant ended up on keeps a used code anchored elsewhere (still a 409, not a new code)", async () => {
    const d1 = multiSetup();
    const now = new Date();
    const { client } = await connect(d1, now, ALL);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const approve = (vaults: ReturnType<typeof pick>) =>
      createAuthorizationCode(d1, { request: v.request, userId: "u1", ...vaults, now, secret: SECRET });
    const code = await approve(pick("v2", "v3"));
    await removeMember(d1, "v2", "u1"); // so the grant is anchored on v3, the code on v2
    const res = await handleTokenRequest(
      { db: d1, now, fetchImpl: noFetch },
      { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
      null,
    );
    expect(res.status).toBe(200);
    await deleteVault(d1, "v3");
    await expect(approve(pick("v1"))).rejects.toThrow(AuthorizationAlreadyExchangedError);
  });

  it("a member removed while the exchange is in flight gets no row for that vault, so a re-add restores nothing", async () => {
    for (const [vaults, expected] of [
      [pick("v1", "v2"), ["v1:owner"]],
      [pick("v2"), null],
    ] as const) {
      const d1 = multiSetup();
      const now = new Date();
      const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
      const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
      if (!v.ok) throw new Error("authorize failed");
      const code = await mint(d1, { request: v.request, userId: "u1", ...vaults, now });
      const { db, reached, release } = heldAt(d1, "INSERT INTO oauth_grant ");
      const exchange = handleTokenRequest(
        { db, now, fetchImpl: noFetch },
        { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
        null,
      );
      await reached;
      await removeMember(d1, "v2", "u1");
      release();
      const res = await exchange;
      addMember(d1, "v2", "u1", "viewer");
      if (expected) {
        expect(res.status).toBe(200);
        expect(await ids(d1, (res.body as OAuthTokenResponse).access_token)).toEqual(expected);
      } else {
        expect(res).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
        expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_grant WHERE revoked_at IS NULL`).get()).toEqual({ n: 0 });
      }
    }
  });

  it("a DCR client keeps its 30-day reconnect window when its only grant goes with the vault", async () => {
    const d1 = multiSetup();
    const day = 24 * 60 * 60 * 1000;
    const now = new Date();
    const { client } = await connect(d1, new Date(now.getTime() - 50 * day), pick("v3"));
    await deleteVault(d1, "v3", now);
    const known = () => d1.db.prepare(`SELECT client_id FROM oauth_client`).all();
    await purgeUnusedClients(d1, new Date(now.getTime() + 29 * day));
    expect(known()).toEqual([{ client_id: client.client_id }]);
    await purgeUnusedClients(d1, new Date(now.getTime() + 31 * day));
    expect(known()).toEqual([]);
  });

  // Days before the vault delete → the day after it that the client is purged.
  it.each([
    { name: "revoked: 30 days from the revocation", consent: 50, revoked: 10, lastDay: 20 },
    { name: "revoked just before the delete", consent: 5, revoked: 1, lastDay: 29 },
    { name: "revoked, consent page opened again since (never moved back)", consent: 50, revoked: 10, usedAgain: 2, lastDay: 28 },
    { name: "still connected: 30 days from the delete", consent: 50, lastDay: 30 },
    { name: "one revoked and one live connection", consent: 50, revoked: 10, alsoLive: true, lastDay: 30 },
  ])("a vault delete keeps its DCR client for the right 30 days: $name", async ({ consent, revoked, usedAgain, alsoLive, lastDay }) => {
    const d1 = multiSetup();
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const at = (days: number) => new Date(now + days * day);
    const { client } = await connect(d1, at(-consent), pick("v3"));
    await touchClient(d1, client.client_id, at(-(usedAgain ?? consent)));
    if (revoked) d1.db.prepare(`UPDATE oauth_grant SET revoked_at = ?`).run(at(-revoked).getTime());
    if (alsoLive) {
      d1.db
        .prepare(
          `INSERT INTO oauth_grant (id, client_id, user_id, vault_id, scope, created_at, vault_scope) VALUES ('live', ?, 'u1', 'v3', 'vault', ?, 'single')`,
        )
        .run(client.client_id, at(-consent).getTime());
    }
    await deleteVault(d1, "v3", at(0));
    const known = () => d1.db.prepare(`SELECT client_id FROM oauth_client`).all();
    await purgeUnusedClients(d1, at(lastDay));
    expect(known()).toEqual([{ client_id: client.client_id }]);
    await purgeUnusedClients(d1, new Date(at(lastDay).getTime() + 1));
    expect(known()).toEqual([]);
  });

  it("deleting a single grant's vault still cascades the grant away", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v3"));
    await deleteVault(d1, "v3");
    expect(await ids(d1, tokens.access_token)).toBe("invalid");
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_grant`).get()).toEqual({ n: 0 });
  });

  it("the exchange keeps only vaults the user still belongs to, and refuses an empty set", async () => {
    const d1 = multiSetup();
    const now = new Date();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const exchange = async (vaults: ReturnType<typeof pick>) => {
      const code = await mint(d1, { request: v.request, userId: "u1", ...vaults, now });
      return handleTokenRequest(
        { db: d1, now, fetchImpl: noFetch },
        { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
        null,
      );
    };
    const twoCode = await mint(d1, { request: v.request, userId: "u1", ...pick("v2", "v3"), now });
    d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = 'v2' AND user_id = 'u1'`).run();
    const ok = await handleTokenRequest(
      { db: d1, now, fetchImpl: noFetch },
      { grant_type: "authorization_code", code: twoCode, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
      null,
    );
    expect(await ids(d1, (ok.body as OAuthTokenResponse).access_token)).toEqual(["v3:owner"]);
    // The anchor moved to the surviving vault.
    expect(d1.db.prepare(`SELECT vault_id FROM oauth_grant`).get()).toEqual({ vault_id: "v3" });
    expect((await exchange(pick("v2"))).body).toMatchObject({ error: "invalid_grant" });
  });

  it("drops vaults of an expired provisional owner; all expired reads as owner_expired", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v1", "v2"));
    const past = Date.now() - 1000;
    d1.db.prepare(`UPDATE user SET expires_at = ? WHERE id = 'u2'`).run(past);
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner"]);
    d1.db.prepare(`UPDATE user SET expires_at = ? WHERE id = 'u1'`).run(past);
    expect(await ids(d1, tokens.access_token)).toBe("owner_expired");
  });
  // ---- review finding 2: deploy window + no resurrection
  it("a single grant with no join row (minted by the pre-multi-vault code) still covers its anchor", async () => {
    const d1 = multiSetup();
    const { client, tokens } = await connect(d1, new Date(), pick("v3"));
    d1.db.prepare(`DELETE FROM oauth_grant_vault`).run(); // as the old code would have left it
    expect(await ids(d1, tokens.access_token)).toEqual(["v3:owner"]);
    const refreshed = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(refreshed.status).toBe(200);
    // The fallback is still intersected with membership.
    d1.db.prepare(`DELETE FROM vault_member WHERE vault_id = 'v3'`).run();
    expect(await ids(d1, (refreshed.body as OAuthTokenResponse).access_token)).toBe("invalid");
    // A selected grant gets no such fallback.
    const sel = await connect(d1, new Date(), pick("v1", "v2"));
    d1.db.prepare(`DELETE FROM oauth_grant_vault`).run();
    expect(await ids(d1, sel.tokens.access_token)).toBe("invalid");
  });

  it("the README re-backfill is idempotent and only fills single grants with no row", async () => {
    const d1 = multiSetup();
    await connect(d1, new Date(), pick("v3"));
    await connect(d1, new Date(), pick("v1", "v2"));
    await connect(d1, new Date(), ALL);
    const singleId = (d1.db.prepare(`SELECT id FROM oauth_grant WHERE vault_scope = 'single'`).get() as { id: string }).id;
    d1.db.prepare(`DELETE FROM oauth_grant_vault WHERE grant_id = ?`).run(singleId);
    const rows = () => d1.db.prepare(`SELECT grant_id, vault_id FROM oauth_grant_vault ORDER BY grant_id, vault_id`).all();
    const before = rows();
    for (let i = 0; i < 2; i++) d1.db.prepare(REBACKFILL_SQL).run();
    const after = rows();
    expect(after).toHaveLength(before.length + 1);
    expect(after).toContainEqual({ grant_id: singleId, vault_id: "v3" });
  });

  it("removing the member revokes a single grant outright, so a re-add can't resurrect it via the fallback", async () => {
    const d1 = multiSetup();
    addMember(d1, "v3", "u2", "owner"); // a last owner can't be removed
    const { client, tokens } = await connect(d1, new Date(), pick("v3"));
    await removeMember(d1, "v3", "u1");
    addMember(d1, "v3", "u1", "owner");
    expect(await ids(d1, tokens.access_token)).toBe("invalid");
    const refresh = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(refresh.body).toMatchObject({ error: "invalid_grant" });
  });

  // ---- review finding 3: atomic member removal
  it("member removal is one batch: a failure leaves the membership AND the grant rows untouched", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v1", "v2"));
    const failing = d1.prepare(`INSERT INTO vault (id) VALUES (?)`).bind("no-owner"); // NOT NULL fails at run
    await expect(
      d1.batch([...memberRemovalStatements(d1, { vaultId: "v2", userId: "u1", now: new Date() }), failing]),
    ).rejects.toThrow();
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner", "v2:viewer"]);
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_grant_vault`).get()).toEqual({ n: 2 });
  });

  it("members.ts deleteMember runs the removal as a single D1 batch", async () => {
    const d1 = multiSetup();
    const { tokens } = await connect(d1, new Date(), pick("v1", "v2"));
    const batches: number[] = [];
    const spy = { ...d1, batch: async (st: readonly { run(): Promise<unknown> }[]) => (batches.push(st.length), d1.batch(st)) };
    await membersDbFrom({} as Db, spy as unknown as D1Database).deleteMember("v2", "u1");
    // membership, both grant writes and the invites they sent
    expect(batches).toEqual([4]);
    expect(await ids(d1, tokens.access_token)).toEqual(["v1:owner"]);
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM vault_member WHERE vault_id = 'v2' AND user_id = 'u1'`).get()).toEqual({ n: 0 });
  });

  // ---- review finding 4: an "all" grant outlives the last vault
  it("an all-vaults grant survives deleting the user's last vault, 401s meanwhile, and recovers", async () => {
    const d1 = setup(); // u1 owns only v1
    const { client, tokens } = await connect(d1, new Date(), ALL);
    await deleteVault(d1, "v1");
    expect(d1.db.prepare(`SELECT vault_id, revoked_at FROM oauth_grant`).get()).toEqual({ vault_id: null, revoked_at: null });
    expect(await ids(d1, tokens.access_token)).toBe("no_vault");
    const refreshed = await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
      null,
    );
    expect(refreshed.status).toBe(200);
    seedOwner(d1, "u5", "v5");
    addMember(d1, "v5", "u1", "editor");
    expect(await ids(d1, (refreshed.body as OAuthTokenResponse).access_token)).toEqual(["v5:editor"]);
  });

  it("single and selected grants left with nothing are still deleted with the vault", async () => {
    const d1 = setup();
    const single = await connect(d1, new Date(), pick("v1"));
    await deleteVault(d1, "v1");
    expect(await ids(d1, single.tokens.access_token)).toBe("invalid");
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_grant`).get()).toEqual({ n: 0 });
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM oauth_token`).get()).toEqual({ n: 0 });
  });
});

describe("migration 0014 (nullable oauth_grant anchor) preserves live login data", () => {
  const TABLES = ["oauth_grant", "oauth_token", "oauth_grant_vault", "oauth_code"] as const;
  const ORDER: Record<(typeof TABLES)[number], string> = {
    oauth_grant: "id",
    oauth_token: "token_hash",
    oauth_grant_vault: "grant_id, vault_id",
    oauth_code: "code_hash",
  };

  /** A 0001–0013 control plane with real grants, rotated token families, join rows and codes. */
  async function populated0013() {
    const d1 = fakeD1({ through: 13 });
    add0023Columns(d1);
    seedOwner(d1, "u1", "v1");
    addMember(d1, "v1", "u1", "owner");
    seedOwner(d1, "u2", "v2");
    addMember(d1, "v2", "u2", "owner");
    addMember(d1, "v2", "u1", "viewer");
    const now = new Date();
    // Live grants (single + selected + all), each with a rotated refresh family.
    for (const vaults of [SINGLE_V1, { selection: { all: false, vaultIds: ["v1", "v2"] }, anchorVaultId: "v1" }, { selection: { all: true, vaultIds: [] }, anchorVaultId: "v1" }]) {
      const { client, tokens } = await connect(d1, now, vaults);
      await handleTokenRequest(
        { db: d1, now, fetchImpl: noFetch },
        { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id },
        null,
      );
    }
    // A revoked grant, and an unused code still waiting to be exchanged.
    const revoked = await connect(d1, now);
    await handleRevokeRequest({ db: d1, now, fetchImpl: noFetch }, { token: revoked.tokens.access_token, client_id: revoked.client.client_id }, null);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(revoked.client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    d1.db.exec(`ALTER TABLE oauth_grant DROP COLUMN code_hash`); // 0014 rebuilds this table
    return d1;
  }

  const dump = (d1: ReturnType<typeof fakeD1>) =>
    Object.fromEntries(TABLES.map((t) => [t, d1.db.prepare(`SELECT * FROM ${t} ORDER BY ${ORDER[t]}`).all()]));
  const counts = (d1: ReturnType<typeof fakeD1>) =>
    Object.fromEntries(TABLES.map((t) => [t, (d1.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]));

  it("keeps every grant, token, join row and code, byte for byte", async () => {
    const d1 = await populated0013();
    const before = { counts: counts(d1), rows: dump(d1) };
    expect(before.counts).toEqual({ oauth_grant: 4, oauth_token: 14, oauth_grant_vault: 4, oauth_code: 5 });
    applyMigration(d1, 14);
    expect(counts(d1)).toEqual(before.counts);
    expect(dump(d1)).toEqual(before.rows);
    expect(d1.db.prepare(`PRAGMA foreign_key_check`).all()).toEqual([]);
    expect(d1.db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE '\\_\\_%' ESCAPE '\\'`).all()).toEqual([]);
  });

  it("changes only vault_id's nullability and ON DELETE; every other column, FK and index is unchanged", async () => {
    const d1 = await populated0013();
    const shape = () => ({
      columns: d1.db.prepare(`PRAGMA table_info(oauth_grant)`).all() as { name: string; notnull: number }[],
      fks: d1.db.prepare(`PRAGMA foreign_key_list(oauth_grant)`).all() as { table: string; from: string; on_delete: string }[],
      indexes: (d1.db.prepare(`PRAGMA index_list(oauth_grant)`).all() as { name: string; unique: number; origin: string }[])
        .map(({ name, unique, origin }) => ({ name, unique, origin }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      childFks: ["oauth_token", "oauth_grant_vault"].map((t) => d1.db.prepare(`PRAGMA foreign_key_list(${t})`).all()),
    });
    const before = shape();
    applyMigration(d1, 14);
    const after = shape();
    const vaultCol = (cols: { name: string; notnull: number }[]) => cols.find((c) => c.name === "vault_id");
    expect(vaultCol(before.columns)?.notnull).toBe(1);
    expect(vaultCol(after.columns)?.notnull).toBe(0);
    const others = (cols: { name: string }[]) => cols.filter((c) => c.name !== "vault_id");
    expect(others(after.columns)).toEqual(others(before.columns));
    const fk = (fks: { table: string; from: string; on_delete: string }[], from: string) =>
      fks.filter((f) => f.from === from).map(({ table, on_delete }) => ({ table, on_delete }));
    expect(fk(before.fks, "vault_id")).toEqual([{ table: "vault", on_delete: "CASCADE" }]);
    expect(fk(after.fks, "vault_id")).toEqual([{ table: "vault", on_delete: "SET NULL" }]);
    expect(fk(after.fks, "user_id")).toEqual(fk(before.fks, "user_id"));
    expect(after.indexes).toEqual(before.indexes);
    expect(after.childFks).toEqual(before.childFks);
    // The children still cascade from the rebuilt table.
    d1.db.prepare(`DELETE FROM oauth_grant`).run();
    expect(counts(d1)).toMatchObject({ oauth_token: 0, oauth_grant_vault: 0 });
  });

  it("is atomic: a failure mid-migration leaves the 0013 schema and data untouched", async () => {
    const d1 = await populated0013();
    const before = { counts: counts(d1), rows: dump(d1) };
    d1.db.exec(`CREATE TABLE __bk_oauth_grant_vault (x)`); // makes the second statement fail
    expect(() => applyMigration(d1, 14)).toThrow();
    d1.db.exec(`DROP TABLE __bk_oauth_grant_vault`);
    expect(counts(d1)).toEqual(before.counts);
    expect(dump(d1)).toEqual(before.rows);
    expect((d1.db.prepare(`PRAGMA table_info(oauth_grant)`).all() as { name: string; notnull: number }[]).find((c) => c.name === "vault_id")?.notnull).toBe(1);
  });
});

describe("migration 0015 (oauth_code request_key)", () => {
  it("keeps a code minted before it exchangeable, adds nullable columns and a unique index", async () => {
    const d1 = fakeD1({ through: 14 });
    seedOwner(d1, "u1", "v1");
    addMember(d1, "v1", "u1", "owner");
    const now = new Date();
    const client = await registerClient(d1, { redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }, now);
    const v = await validateAuthorizeRequest(d1, await authorizeParams(client.client_id), ISSUER, noFetch);
    if (!v.ok) throw new Error("authorize failed");
    const legacy = await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    const second = await mint(d1, { request: v.request, userId: "u1", ...SINGLE_V1, now });
    applyMigration(d1, 15);
    add0023Columns(d1);
    expect(d1.db.prepare(`SELECT request_key, code_nonce FROM oauth_code`).all()).toEqual([
      { request_key: null, code_nonce: null },
      { request_key: null, code_nonce: null },
    ]);
    const indexes = d1.db.prepare(`PRAGMA index_list(oauth_code)`).all() as { name: string; unique: number }[];
    expect(indexes.find((i) => i.name === "oauth_code_request_key")?.unique).toBe(1);
    for (const code of [legacy, second]) {
      const res = await handleTokenRequest(
        { db: d1, now, fetchImpl: noFetch },
        { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE_CALLBACK, client_id: client.client_id },
        null,
      );
      expect(res.status).toBe(200);
    }
  });
});

describe("oauth_grant.code_hash (migration 0023)", () => {
  it("is cleared by the daily purge once the code's own retention is over", async () => {
    const d1 = setup();
    const now = new Date();
    await connect(d1, now);
    const hashes = () => d1.db.prepare(`SELECT code_hash IS NOT NULL AS kept FROM oauth_grant`).all();
    const day = 24 * 60 * 60 * 1000;
    await purgeExpiredOAuthState(d1, new Date(now.getTime() + day));
    expect(hashes()).toEqual([{ kept: 1 }]);
    await purgeExpiredOAuthState(d1, new Date(now.getTime() + day + 6 * 60 * 1000));
    expect(hashes()).toEqual([{ kept: 0 }]);
  });

  it("a grant minted before it is still revoked by a replay, through the code's grant_id", async () => {
    const d1 = setup();
    const { client, code, tokens } = await connect(d1);
    d1.db.prepare(`UPDATE oauth_grant SET code_hash = NULL`).run();
    await handleTokenRequest(
      { db: d1, now: new Date(), fetchImpl: noFetch },
      { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: client.client_id },
      null,
    );
    expect((await resolveAccessToken(d1, tokens.access_token, new Date())).ok).toBe(false);
  });
});
