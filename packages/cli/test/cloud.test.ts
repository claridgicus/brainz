/** `brainz login` and the account commands against a stubbed Brainz Cloud. */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cliKeyCreateJsonSchema,
  cliLoginJsonSchema,
  cliLogoutJsonSchema,
  cliServiceKeyCreateJsonSchema,
  cliVaultCreateJsonSchema,
  deviceCodeRequestSchema,
  serviceKeyCreateRequestSchema,
} from "@brainz/contracts";
import { runCli } from "../src/program.js";

const SERVER = "https://brainz.brownmatter.ai";
const TOKEN = `bzd_${"T".repeat(40)}`;
const KEY = `bz_${"K".repeat(32)}`;
const SERVICE_KEY = `bzs_${"S".repeat(32)}`;
const CODE = {
  device_code: `bzdc_${"D".repeat(40)}`,
  user_code: "BCDF-GHJK",
  verification_uri: `${SERVER}/device`,
  verification_uri_complete: `${SERVER}/device?code=BCDF-GHJK`,
  expires_in: 600,
  interval: 5,
};
const GRANTED = { access_token: TOKEN, token_type: "Bearer", token_id: "t1", account_email: "me@example.com" };
const pending = (error: string) => [400, { error, error_description: error }] as const;
const vault = (id: string, slug: string, role = "owner") => ({ id, slug, name: slug, createdAt: "2027-01-01T00:00:00.000Z", role });

type Answer = readonly [number, unknown] | Error;
interface Call {
  route: string;
  auth: string | null;
  body: unknown;
}

let dir: string;
let calls: Call[];
let sleeps: number[];
/** Answers per "METHOD /path", in order; the last one repeats. */
let answers: Record<string, Answer[]>;

const credentials = () => path.join(dir, "brainz", "credentials");
const mode = async (file: string) => ((await stat(file)).mode & 0o777).toString(8);
const saveLogin = async (token = TOKEN) => {
  answers["POST /api/device/token"] = [[200, { ...GRANTED, access_token: token }]];
  expect((await run(["login"])).code).toBe(0);
  calls = [];
};

async function run(args: string[]) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    out: (t) => void (out += t),
    err: (t) => void (err += t),
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { code, out, err };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "brainz-cloud-test-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("BRAINZ_SERVER", "");
  calls = [];
  sleeps = [];
  answers = {
    "POST /api/device/code": [[200, CODE]],
    "DELETE /api/device/token": [[204, null]],
    "GET /api/vaults": [[200, { vaults: [vault("v1", "mine"), vault("v2", "theirs", "editor")] }]],
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const route = `${init.method} ${u.pathname}`;
    calls.push({
      route,
      auth: new Headers(init.headers).get("authorization"),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const queue = answers[route];
    if (!queue) throw new Error(`unexpected request: ${route}`);
    const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (answer instanceof Error) throw answer;
    return new Response(answer[1] === null ? null : JSON.stringify(answer[1]), { status: answer[0] });
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("login", () => {
  it("prints the code and address, polls until approved, and stores the token privately", async () => {
    answers["POST /api/device/token"] = [
      pending("authorization_pending"),
      pending("slow_down"),
      new Error("connection reset"),
      [200, GRANTED],
    ];
    const res = await run(["login", "--name", "my box"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("BCDF-GHJK");
    expect(res.out).toContain(`${SERVER}/device`);
    expect(res.out).toContain("me@example.com");
    expect(res.out + res.err).not.toContain(TOKEN);
    expect(calls[0]!.body).toEqual({ clientName: "my box" });
    expect(sleeps).toEqual([5000, 5000, 10_000, 10_000]);
    expect(JSON.parse(await readFile(credentials(), "utf8"))).toEqual({
      server: SERVER,
      token: TOKEN,
      tokenId: "t1",
      email: "me@example.com",
    });
    expect(await mode(credentials())).toBe("600");
    expect(await readdir(path.dirname(credentials()))).toEqual(["credentials", "credentials.lock"]);
  });

  it("introduces the machine with a name the server accepts", async () => {
    await saveLogin();
    answers["POST /api/device/token"] = [[200, GRANTED]];
    await run(["login"]);
    const sent = calls.find((c) => c.route === "POST /api/device/code")!.body;
    expect(deviceCodeRequestSchema.safeParse(sent).success).toBe(true);
  });

  it("keeps stdout to the result with --json", async () => {
    answers["POST /api/device/token"] = [[200, GRANTED]];
    const res = await run(["login", "--json"]);
    expect(cliLoginJsonSchema.parse(JSON.parse(res.out)).email).toBe("me@example.com");
    expect(res.err).toContain("BCDF-GHJK");
  });

  it.each([
    ["access_denied", "denied"],
    ["expired_token", "expired"],
    ["invalid_grant", "already used"],
  ])("fails on %s and stores nothing", async (error, message) => {
    answers["POST /api/device/token"] = [pending(error)];
    const res = await run(["login"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(message);
    await expect(stat(credentials())).rejects.toThrow();
  });

  it("gives up when nobody approves in time", async () => {
    answers["POST /api/device/token"] = [pending("authorization_pending")];
    expect((await run(["login"])).err).toContain("expired");
    expect(sleeps).toHaveLength(120);
  });

  it("revokes the token it replaces", async () => {
    const old = `bzd_${"O".repeat(40)}`;
    await saveLogin(old);
    answers["POST /api/device/token"] = [[200, GRANTED]];
    await run(["login"]);
    expect(calls.filter((c) => c.route === "DELETE /api/device/token").map((c) => c.auth)).toEqual([`Bearer ${old}`]);
    expect(await readFile(credentials(), "utf8")).toContain(TOKEN);
  });

  it("keeps the previous sign-in, and gives up the new token, when the previous one can't be revoked", async () => {
    const old = `bzd_${"O".repeat(40)}`;
    await saveLogin(old);
    answers["POST /api/device/token"] = [[200, GRANTED]];
    answers["DELETE /api/device/token"] = [[503, null], [204, null]];
    const res = await run(["login"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("earlier sign-in is still there");
    expect(res.err).not.toContain("could not be revoked either");
    expect(calls.filter((c) => c.route === "DELETE /api/device/token").map((c) => c.auth)).toEqual([
      `Bearer ${old}`,
      `Bearer ${TOKEN}`,
    ]);
    expect(await readFile(credentials(), "utf8")).toContain(old);

    answers["DELETE /api/device/token"] = [new Error("offline")];
    expect((await run(["login"])).err).toContain("could not be revoked either");
    expect(await readFile(credentials(), "utf8")).toContain(old);
  });

  it("keeps the previous sign-in alive when the new one can't be written", async () => {
    const old = `bzd_${"O".repeat(40)}`;
    await saveLogin(old);
    answers["POST /api/device/token"] = [[200, GRANTED]];
    // A directory in the way of the temporary file fails like a full disk, for any user.
    await mkdir(`${credentials()}.tmp`);
    expect((await run(["login"])).code).toBe(1);
    expect(calls.filter((c) => c.route === "DELETE /api/device/token").map((c) => c.auth)).toEqual([`Bearer ${TOKEN}`]);
    expect(await readFile(credentials(), "utf8")).toContain(old);
  });

  it("revokes a login that was interrupted before it was saved", async () => {
    const stuck = `bzd_${"I".repeat(40)}`;
    const interrupt = async () => {
      await mkdir(path.dirname(credentials()), { recursive: true });
      await writeFile(`${credentials()}.tmp`, JSON.stringify({ server: SERVER, token: stuck, tokenId: "t0", email: "me@example.com" }));
      calls = [];
    };
    const revoked = () => calls.filter((c) => c.route === "DELETE /api/device/token").map((c) => c.auth);

    // Before any login was saved.
    await interrupt();
    expect(cliLogoutJsonSchema.parse(JSON.parse((await run(["logout", "--json"])).out)).loggedOut).toBe(true);
    expect(revoked()).toEqual([`Bearer ${stuck}`]);

    // While replacing one: logout, when it can reach the server, revokes both.
    await saveLogin();
    await interrupt();
    answers["DELETE /api/device/token"] = [[503, null], [204, null]];
    expect((await run(["logout"])).code).toBe(1);
    expect((await run(["logout"])).code).toBe(0);
    expect(revoked()).toEqual([`Bearer ${stuck}`, `Bearer ${stuck}`, `Bearer ${TOKEN}`]);
    expect(await readdir(path.dirname(credentials()))).toEqual(["credentials.lock"]);

    // And so does the next login.
    await interrupt();
    answers["POST /api/device/token"] = [[200, GRANTED]];
    expect((await run(["login"])).code).toBe(0);
    expect(revoked()).toEqual([`Bearer ${stuck}`]);
    expect(await readFile(credentials(), "utf8")).toContain(TOKEN);
  });

  it("counts slow requests towards the code's expiry", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    answers["POST /api/device/token"] = [new Error("timed out")];
    const stub = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/api/device/token")) now += 35_000;
      return stub(url, init);
    });
    const { err } = await run(["login"]);
    expect(err).toContain("expired");
    // The lost answers may have carried the token.
    expect(err).toContain(`${SERVER}/account`);
    expect(sleeps.length).toBeLessThan(20);
    clock.mockRestore();
  });

  it("refuses to send anything over plain http, except to this machine", async () => {
    expect((await run(["login", "--server", "http://example.com"])).err).toContain("must be https");
    expect(calls).toEqual([]);
    answers["POST /api/device/token"] = [[200, GRANTED]];
    expect((await run(["login", "--server", "http://localhost:8787"])).code).toBe(0);
  });
});

describe("logout", () => {
  it("revokes the token and deletes the file", async () => {
    await saveLogin();
    const res = await run(["logout", "--json"]);
    expect(cliLogoutJsonSchema.parse(JSON.parse(res.out))).toEqual({ loggedOut: true });
    expect(calls).toMatchObject([{ route: "DELETE /api/device/token", auth: `Bearer ${TOKEN}` }]);
    await expect(stat(credentials())).rejects.toThrow();
    expect((await run(["logout"])).out).toContain("Not signed in");
  });

  it("deletes the file when the token was already revoked, and keeps it when the server can't be reached", async () => {
    await saveLogin();
    answers["DELETE /api/device/token"] = [new Error("offline"), [401, { error: "authentication required" }]];
    expect((await run(["logout"])).code).toBe(1);
    await stat(credentials());
    expect((await run(["logout"])).code).toBe(0);
    await expect(stat(credentials())).rejects.toThrow();
  });
});

describe("logins and logouts at the same time", () => {
  /** A server that knows which tokens are live and answers slowly enough for requests to overlap. */
  const serve = () => {
    const live = new Set<string>();
    let issued = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const route = `${init.method} ${new URL(url).pathname}`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (route === "POST /api/device/code") return Response.json(CODE);
      if (route === "POST /api/device/token") {
        const token = `bzd_${String(issued++).padStart(40, "0")}`;
        live.add(token);
        return Response.json({ ...GRANTED, access_token: token });
      }
      const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
      return new Response(null, { status: live.delete(bearer) ? 204 : 401 });
    });
    return live;
  };

  it("leaves exactly the saved login alive, and nothing after logout", async () => {
    const live = serve();
    const codes = await Promise.all([1, 2, 3].map(async () => (await run(["login"])).code));
    expect(codes).toEqual([0, 0, 0]);
    expect([...live]).toEqual([JSON.parse(await readFile(credentials(), "utf8")).token]);

    await Promise.all([run(["login"]), run(["logout"])]);
    const saved = await readFile(credentials(), "utf8").then((t) => [JSON.parse(t).token], () => []);
    expect([...live]).toEqual(saved);

    await run(["logout"]);
    expect([...live]).toEqual([]);
    await expect(stat(credentials())).rejects.toThrow();
  });
});

describe("vaults and keys", () => {
  it("asks for a login first", async () => {
    const res = await run(["vault", "create", "x"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("brainz login");
  });

  it("creates a vault", async () => {
    await saveLogin();
    answers["POST /api/vaults"] = [[201, vault("v9", "fresh")]];
    const res = await run(["vault", "create", "fresh", "--json"]);
    expect(cliVaultCreateJsonSchema.parse(JSON.parse(res.out)).slug).toBe("fresh");
    expect(calls).toEqual([{ route: "POST /api/vaults", auth: `Bearer ${TOKEN}`, body: { slug: "fresh", name: "fresh" } }]);
  });

  it("writes a new vault key to a private file and never prints it", async () => {
    await saveLogin();
    const info = { id: "k1", vaultId: "v1", name: "n", keyPrefix: "bz_KKKKK…", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: null };
    answers["POST /api/vaults/v1/keys"] = [[201, { ...info, key: KEY }]];
    const out = path.join(dir, "key");
    const res = await run(["key", "create", "--vault", "mine", "--out", out, "--json"]);
    expect(res.err).toBe("");
    expect(cliKeyCreateJsonSchema.parse(JSON.parse(res.out))).toMatchObject({ vaultSlug: "mine", file: out });
    expect(res.out).not.toContain(KEY);
    expect(await readFile(out, "utf8")).toBe(`${KEY}\n`);
    expect(await mode(out)).toBe("600");
  });

  it("mints nothing when the file exists or can't be created, and leaves no file when minting fails", async () => {
    await saveLogin();
    const taken = path.join(dir, "taken");
    await writeFile(taken, "precious");
    expect((await run(["key", "create", "--vault", "mine", "--out", taken])).err).toContain("already exists");
    expect(await readFile(taken, "utf8")).toBe("precious");
    expect((await run(["key", "create", "--vault", "mine", "--out", path.join(dir, "no", "dir")])).code).toBe(1);
    expect(calls.some((c) => c.route.startsWith("POST"))).toBe(false);

    answers["POST /api/vaults/v1/keys"] = [[401, { error: "authentication required" }]];
    const out = path.join(dir, "key");
    expect((await run(["key", "create", "--vault", "mine", "--out", out])).err).toContain("brainz login");
    await expect(stat(out)).rejects.toThrow();

    // No answer: the server may have made the key.
    answers["POST /api/vaults/v1/keys"] = [new Error("connection reset")];
    expect((await run(["key", "create", "--vault", "mine", "--out", out])).err).toContain(`${SERVER}/v/v1/settings`);
    await expect(stat(out)).rejects.toThrow();
  });

  it("says why a vault can't be used", async () => {
    await saveLogin();
    const create = async (...args: string[]) => (await run(["key", "create", "--out", path.join(dir, "k"), ...args])).err;
    expect(await create()).toContain("--vault <slug> is required");
    expect(await create("--vault", "nope")).toContain('no vault "nope"');
    expect(await create("--vault", "theirs")).toContain("only an owner");
    answers["GET /api/vaults"] = [[200, { vaults: [vault("v1", "mine"), vault("v3", "mine")] }]];
    expect(await create("--vault", "mine")).toContain("v1, v3");
    // An exact id wins over a vault that uses it as a slug.
    answers["GET /api/vaults"] = [[200, { vaults: [vault("v1", "v2"), vault("v2", "theirs", "editor")] }]];
    expect(await create("--vault", "v2")).toContain("only an owner");
  });

  it("writes a new service key to a private file and never prints it", async () => {
    await saveLogin();
    answers["POST /api/account/service-keys"] = [
      [
        201,
        {
          id: "s1",
          name: "nf-",
          keyPrefix: "bzs_SSSSS…",
          scopes: ["vaults:create"],
          vaultPrefix: "nf-",
          createdAt: "2027-01-01T00:00:00.000Z",
          lastUsedAt: null,
          revokedAt: null,
          previousKeyValidUntil: null,
          mintedKeyCount: 0,
          key: SERVICE_KEY,
        },
      ],
    ];
    const out = path.join(dir, "skey");
    const res = await run(["service-key", "create", "--prefix", "nf-", "--out", out, "--json"]);
    expect(cliServiceKeyCreateJsonSchema.parse(JSON.parse(res.out)).file).toBe(out);
    expect(res.out + res.err).not.toContain(SERVICE_KEY);
    expect(await readFile(out, "utf8")).toBe(`${SERVICE_KEY}\n`);
    expect(await mode(out)).toBe("600");
    expect(serviceKeyCreateRequestSchema.safeParse(calls[0]!.body).success).toBe(true);
  });
});
