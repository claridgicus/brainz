/**
 * Brainz Cloud account commands (SPEC-CLOUD.md "Terminal device login"):
 * `login`, `logout`, `vault create`, `key create`, `service-key create`.
 *
 * `login` prints a code and an address and waits. It never opens a browser: a
 * person approves the code wherever they are signed in. The account token it
 * gets lives in `~/.config/brainz/credentials` (0600). No command prints a
 * token or key; new keys go to a new 0600 file.
 */
import {
  apiErrorSchema,
  apiKeyCreateResponseSchema,
  type CliKeyCreateJson,
  type CliLoginJson,
  type CliLogoutJson,
  type CliServiceKeyCreateJson,
  type CliVaultCreateJson,
  deviceCodeResponseSchema,
  deviceTokenErrorSchema,
  deviceTokenResponseSchema,
  SERVICE_KEY_SCOPES,
  serviceKeyCreateResponseSchema,
  vaultListResponseSchema,
  vaultSchema,
} from "@brainz/contracts";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import pc from "picocolors";
import type { z } from "zod";
import { CliError } from "./errors.js";
import type { Ctx } from "./program.js";

export const DEFAULT_SERVER = "https://brainz.brownmatter.ai";
const REQUEST_TIMEOUT_MS = 30_000;

/** "brainz CLI on <hostname>": how this machine introduces itself on the approval screen. */
export function defaultClientName(): string {
  return `brainz CLI on ${os.hostname().replace(/[^\x20-\x7e]/g, "") || "a computer"}`.slice(0, 80).trim();
}

// -------------------------------------------------------------- credentials

interface Credentials {
  server: string;
  token: string;
  tokenId: string;
  email: string;
}

function isCredentials(v: unknown): v is Credentials {
  const c = v as Record<string, unknown> | null;
  return typeof c === "object" && c !== null && ["server", "token", "tokenId", "email"].every((k) => typeof c[k] === "string");
}

export function credentialsPath(): string {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "brainz", "credentials");
}

const isCode = (err: unknown, code: string) => (err as NodeJS.ErrnoException | null)?.code === code;
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The stored credentials; null when there are none. */
async function readCredentials(): Promise<Credentials | null> {
  const file = credentialsPath();
  let text: string;
  try {
    text = await fsp.readFile(file, "utf8");
  } catch (err) {
    if (isCode(err, "ENOENT")) return null;
    throw err;
  }
  let creds: unknown = null;
  try {
    creds = JSON.parse(text);
  } catch {
    // Refused below.
  }
  if (!isCredentials(creds)) {
    throw new CliError(`${file} is not a brainz credentials file: delete it, then run \`brainz login\``);
  }
  return creds;
}

/** Written to a new 0600 file and renamed over the old one, so it is never readable by others or half-written. */
async function writeCredentials(creds: Credentials): Promise<void> {
  const file = credentialsPath();
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.rm(tmp, { force: true });
  try {
    await fsp.writeFile(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

async function requireCredentials(): Promise<Credentials> {
  const creds = await readCredentials();
  if (!creds) {
    throw new CliError("not signed in: run `brainz login` and approve the code on a device where you're signed in to Brainz");
  }
  return creds;
}

// --------------------------------------------------------------------- HTTP

/** The server's origin. Plain http only for this machine, so a token never crosses a network in the clear. */
function serverOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`--server: "${raw}" is not a URL`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new CliError(`--server: ${url.origin} must be https`);
  }
  return url.origin;
}

interface ApiResult {
  status: number;
  body: unknown;
}

/** One JSON request. Throws CliError when the server can't be reached. */
async function send(
  server: string,
  method: string,
  route: string,
  opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  try {
    const res = await fetch(`${server}${route}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      // A redirect could carry the token or the request elsewhere.
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON (a proxy's error page): the status says enough.
    }
    return { status: res.status, body };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    throw new CliError(`could not reach ${server}: ${reason(cause)}`);
  }
}

/** The CliError for a refused request. */
function refusal(what: string, res: ApiResult): CliError {
  if (res.status === 401) {
    return new CliError(`${what}: this machine's sign-in is no longer valid; run \`brainz login\` again`);
  }
  const parsed = apiErrorSchema.safeParse(res.body);
  return new CliError(`${what}: ${parsed.success ? parsed.data.error : `the server answered ${res.status}`}`);
}

function parsed<S extends z.ZodTypeAny>(what: string, schema: S, res: ApiResult): z.infer<S> {
  if (res.status >= 400) throw refusal(what, res);
  const result = schema.safeParse(res.body);
  if (!result.success) throw new CliError(`${what}: unexpected answer from the server; update the brainz CLI`);
  return result.data;
}

const printJson = (ctx: Ctx, value: unknown) => ctx.out(`${JSON.stringify(value, null, 2)}\n`);

// ----------------------------------------------------------- login / logout

/** Revoke a token on its server. Throws unless it is certainly dead (a 401: it already was). */
async function revokeToken(creds: { server: string; token: string }): Promise<void> {
  const res = await send(creds.server, "DELETE", "/api/device/token", { token: creds.token });
  if (res.status !== 401 && res.status >= 400) throw refusal(`could not revoke the token on ${creds.server}`, res);
}

/** Give up a token just issued; returns what to tell the user when even that fails. */
async function discardToken(creds: { server: string; token: string }): Promise<string> {
  try {
    await revokeToken(creds);
    return "";
  } catch {
    return `. The new sign-in could not be revoked either: revoke it at ${creds.server}/account`;
  }
}

export async function login(ctx: Ctx, opts: { server: string; name: string; json: boolean }): Promise<void> {
  const server = serverOrigin(opts.server);
  // A broken credentials file must stop the login before anyone approves it.
  await readCredentials();
  const code = parsed(
    "login",
    deviceCodeResponseSchema,
    await send(server, "POST", "/api/device/code", { body: { clientName: opts.name } }),
  );

  // With --json stdout carries only the result, so the instructions go to stderr.
  const say = (text: string) => (opts.json ? ctx.err(text) : ctx.out(text));
  say(
    `To sign in, open ${pc.cyan(code.verification_uri)} on any device where you're signed in to Brainz\n` +
      `and enter the code ${pc.bold(code.user_code)}\n\n` +
      `Or open ${pc.cyan(code.verification_uri_complete)}\n\n` +
      pc.dim(`Waiting for approval as "${opts.name}". The code expires in ${Math.round(code.expires_in / 60)} minutes.\n`),
  );

  let interval = code.interval;
  // Slow or timed-out requests count towards the expiry too.
  const deadline = Date.now() + code.expires_in * 1000;
  for (let waited = 0; waited < code.expires_in && Date.now() < deadline; waited += interval) {
    await ctx.sleep(interval * 1000);
    let res: ApiResult;
    try {
      res = await send(server, "POST", "/api/device/token", {
        body: { device_code: code.device_code },
        timeoutMs: Math.min(REQUEST_TIMEOUT_MS, Math.max(1000, deadline - Date.now())),
      });
    } catch {
      continue; // A dropped connection: keep waiting, the code is still good.
    }
    if (res.status >= 500 || res.status === 429) continue;
    const refused = deviceTokenErrorSchema.safeParse(res.body);
    if (res.status === 400 && refused.success) {
      if (refused.data.error === "authorization_pending") continue;
      if (refused.data.error === "slow_down") {
        interval += 5;
        continue;
      }
      if (refused.data.error === "access_denied") throw new CliError("login: the request was denied");
      break;
    }
    const token = parsed("login", deviceTokenResponseSchema, res);
    const next: Credentials = { server, token: token.access_token, tokenId: token.token_id, email: token.account_email };
    // The token this one replaces goes first: once its file is overwritten, nothing here could revoke it.
    // Every failure leaves at most one live token, and the file that holds it.
    try {
      // Read now, not when the login began: another login may have finished since.
      const previous = await readCredentials();
      if (previous) await revokeToken(previous);
    } catch (err) {
      throw new CliError(
        `login: ${reason(err)}. This machine keeps its previous sign-in; try again, or revoke it on your ` +
          `account page and delete ${credentialsPath()}${await discardToken(next)}`,
      );
    }
    try {
      await writeCredentials(next);
    } catch (err) {
      throw new CliError(`login: could not write ${credentialsPath()}: ${reason(err)}${await discardToken(next)}`);
    }
    if (opts.json) {
      printJson(ctx, { server, email: token.account_email, credentials: credentialsPath() } satisfies CliLoginJson);
    } else {
      ctx.out(`${pc.green("Signed in")} as ${token.account_email}. Token saved to ${credentialsPath()}\n`);
    }
    return;
  }
  throw new CliError("login: the code expired before it was approved; run `brainz login` again");
}

export async function logout(ctx: Ctx, opts: { json: boolean }): Promise<void> {
  const creds = await readCredentials();
  if (creds) {
    // A failure keeps the file, so logout can be retried.
    await revokeToken(creds);
    // A login that finished meanwhile wrote its own token: leave that one.
    if ((await readCredentials())?.token === creds.token) await fsp.rm(credentialsPath(), { force: true });
  }
  if (opts.json) printJson(ctx, { loggedOut: creds !== null } satisfies CliLogoutJson);
  else ctx.out(creds ? `Signed out of ${creds.server}; the token is revoked.\n` : "Not signed in.\n");
}

// ------------------------------------------------------------ vaults / keys

export async function createVault(ctx: Ctx, opts: { slug: string; name?: string; json: boolean }): Promise<void> {
  const creds = await requireCredentials();
  const vault = parsed(
    "vault create",
    vaultSchema,
    await send(creds.server, "POST", "/api/vaults", {
      token: creds.token,
      body: { slug: opts.slug, name: opts.name ?? opts.slug },
    }),
  );
  if (opts.json) printJson(ctx, vault satisfies CliVaultCreateJson);
  else ctx.out(`Created vault ${pc.cyan(vault.slug)}: ${creds.server}/v/${vault.id}\n`);
}

/**
 * Create `file` (0600, must not exist) and fill it with the secret `mint`
 * returns. The file comes first, so a path that can't be written never costs a
 * key; it is removed again when minting fails.
 */
async function writeSecret<T extends { id: string; key: string }>(
  file: string,
  mint: () => Promise<T>,
): Promise<T> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, "wx", 0o600);
  } catch (err) {
    if (isCode(err, "EEXIST")) throw new CliError(`--out: ${file} already exists; pick a new file`);
    throw new CliError(`--out: could not create ${file}: ${reason(err)}`);
  }
  let minted: T | null = null;
  try {
    minted = await mint();
    await handle.writeFile(`${minted.key}\n`);
    await handle.sync();
    return minted;
  } catch (err) {
    await fsp.rm(file, { force: true });
    if (!minted) throw err;
    throw new CliError(`could not write ${file} (${reason(err)}); revoke the unused key ${minted.id} in Brainz`);
  } finally {
    await handle.close();
  }
}

export async function createVaultKey(
  ctx: Ctx,
  opts: { vault: string; out: string; name: string; json: boolean },
): Promise<void> {
  const creds = await requireCredentials();
  const { vaults } = parsed(
    "key create",
    vaultListResponseSchema,
    await send(creds.server, "GET", "/api/vaults", { token: creds.token }),
  );
  // An exact id wins. Slugs are unique per owner, so vaults shared with you can repeat one.
  const byId = vaults.filter((v) => v.id === opts.vault);
  const matches = byId.length > 0 ? byId : vaults.filter((v) => v.slug === opts.vault);
  const owned = matches.filter((v) => v.role === "owner");
  if (matches.length === 0) throw new CliError(`key create: you have no vault "${opts.vault}"`);
  if (owned.length === 0) throw new CliError(`key create: only an owner of "${opts.vault}" can create its keys`);
  if (owned.length > 1) {
    throw new CliError(`key create: several vaults are called "${opts.vault}"; pass an id: ${owned.map((v) => v.id).join(", ")}`);
  }
  const vault = owned[0]!;
  const file = path.resolve(opts.out);
  const key = await writeSecret(file, async () =>
    parsed(
      "key create",
      apiKeyCreateResponseSchema,
      await send(creds.server, "POST", `/api/vaults/${encodeURIComponent(vault.id)}/keys`, {
        token: creds.token,
        body: { name: opts.name },
      }),
    ),
  );
  if (opts.json) {
    printJson(ctx, {
      id: key.id,
      name: key.name,
      keyPrefix: key.keyPrefix,
      vaultId: vault.id,
      vaultSlug: vault.slug,
      file,
    } satisfies CliKeyCreateJson);
  } else {
    ctx.out(`Created key ${key.keyPrefix} for vault ${pc.cyan(vault.slug)}; saved to ${file}\n`);
  }
}

export async function createServiceKey(
  ctx: Ctx,
  opts: { prefix: string; out: string; name?: string; scopes?: string[]; json: boolean },
): Promise<void> {
  const creds = await requireCredentials();
  const file = path.resolve(opts.out);
  const key = await writeSecret(file, async () =>
    parsed(
      "service-key create",
      serviceKeyCreateResponseSchema,
      await send(creds.server, "POST", "/api/account/service-keys", {
        token: creds.token,
        body: { name: opts.name ?? opts.prefix, scopes: opts.scopes ?? SERVICE_KEY_SCOPES, vaultPrefix: opts.prefix },
      }),
    ),
  );
  if (opts.json) {
    printJson(ctx, {
      id: key.id,
      name: key.name,
      keyPrefix: key.keyPrefix,
      scopes: key.scopes,
      vaultPrefix: key.vaultPrefix,
      file,
    } satisfies CliServiceKeyCreateJson);
  } else {
    ctx.out(`Created service key ${key.keyPrefix} for vaults ${pc.cyan(`${key.vaultPrefix}*`)}; saved to ${file}\n`);
  }
}
