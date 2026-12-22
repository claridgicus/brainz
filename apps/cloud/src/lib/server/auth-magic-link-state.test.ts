/**
 * Regression for GHSA-965c-763c-88jm (better-auth < 1.7.7): an OAuth sign-in
 * `state` value was accepted as a Magic Link token. The attack: start a GitHub
 * sign-in with `additionalData: { email: <victim> }` (stored as a verification
 * row keyed by the raw state), then send that state to /magic-link/verify,
 * which looked the token up in the same verification namespace and signed in as
 * the victim without inbox proof.
 *
 * Our config already blocked raw-state replay on 1.6.x: magicLink uses
 * `storeToken: "hashed"`, so verify looks up the HASH of the incoming token and
 * a raw state never matches. 1.7.7+ adds defence in depth: OAuth states are
 * stored under `auth-state:<state>` and magic-link tokens under
 * `magic-link:<token>`, so the two can never collide whatever the hashing.
 * The namespace assertions below only hold on 1.7.x, so this suite fails if
 * better-auth is downgraded below the fix.
 *
 * Drives the REAL createAuth config (magicLink + GitHub social + drizzle) over
 * the migrated D1 control plane on better-sqlite3.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

// getRequestEvent returns no event: sveltekitCookies then leaves the
// Set-Cookie headers on the Response, which is what these tests read.
vi.mock("$app/server", () => ({ getRequestEvent: () => null }));

const state = vi.hoisted(() => ({ sqlite: null as unknown as Database.Database }));
vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof import("./db")>("./db");
  return { ...actual, createDb: () => drizzle(state.sqlite, { schema: actual.schema }) };
});

import { createAuth } from "./auth";
import { fakeD1 } from "./fake-d1.testutil";
import type { Mailer } from "./mailer";
import type { CloudEnv } from "../../app.d";

const ORIGIN = "http://localhost:8787";
const ENV = {
  DB: {},
  BETTER_AUTH_URL: ORIGIN,
  // Obviously fake, built at runtime so secret scanners see no key-like literal.
  BETTER_AUTH_SECRET: `fake-test-secret-${"x".repeat(32)}`,
  GITHUB_CLIENT_ID: "gh-client",
  GITHUB_CLIENT_SECRET: "gh-secret",
} as unknown as CloudEnv;

let sent: string[];
const mailer: Mailer = {
  async sendMagicLink({ url }) {
    sent.push(url);
  },
};

function post(path: string, body: unknown): Request {
  return new Request(`${ORIGIN}/api/auth${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function sessionCount(): number {
  return (state.sqlite.prepare("SELECT count(*) AS n FROM session").get() as { n: number }).n;
}

function setsSessionCookie(res: Response): boolean {
  return res.headers.getSetCookie().some((c) => /session_token=[^;]+/.test(c) && !/session_token=;/.test(c));
}

const VICTIM = "victim@example.com";

function verificationIdentifiers(): string[] {
  return (state.sqlite.prepare("SELECT identifier FROM verification").all() as { identifier: string }[]).map(
    (r) => r.identifier,
  );
}

beforeEach(() => {
  state.sqlite = fakeD1().db;
  sent = [];
  const now = Date.now();
  state.sqlite
    .prepare(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`)
    .run("victim", "Victim", VICTIM, now, now);
});

describe("OAuth state is not a magic-link token (GHSA-965c-763c-88jm)", () => {
  it("refuses a victim-email OAuth state at /magic-link/verify: no cookie, no session", async () => {
    const auth = createAuth(ENV, mailer);
    // The attack's first step: a GitHub sign-in carrying the victim's email.
    const started = await auth.handler(
      post("/sign-in/social", {
        provider: "github",
        callbackURL: "/dashboard",
        additionalData: { email: VICTIM },
      }),
    );
    expect(started.status).toBe(200);
    const { url } = (await started.json()) as { url: string };
    const oauthState = new URL(url).searchParams.get("state");
    expect(oauthState).toBeTruthy();

    // The attack's starting point exists: the state (with the victim's email) is
    // a verification row, stored under the 1.7 `auth-state:` namespace.
    const row = state.sqlite
      .prepare("SELECT identifier, value FROM verification WHERE identifier = ?")
      .get(`auth-state:${oauthState}`) as { identifier: string; value: string } | undefined;
    expect(row).toBeDefined();
    expect(JSON.parse(row!.value)).toMatchObject({ email: VICTIM });
    expect(verificationIdentifiers()).not.toContain(oauthState);

    // The attack's second step: replay the state as a magic-link token.
    for (const query of [
      `token=${encodeURIComponent(oauthState!)}&callbackURL=%2Fdashboard`,
      `token=${encodeURIComponent(oauthState!)}`,
    ]) {
      const res = await auth.handler(new Request(`${ORIGIN}/api/auth/magic-link/verify?${query}`));
      expect(setsSessionCookie(res)).toBe(false);
      if (res.status === 302) {
        expect(new URL(res.headers.get("location")!, ORIGIN).searchParams.get("error")).toBe("INVALID_TOKEN");
      } else {
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(await res.text()).toContain("INVALID_TOKEN");
      }
    }
    expect(sessionCount()).toBe(0);
  });

  it("still signs in with a genuine emailed magic link, stored under magic-link: (control)", async () => {
    const auth = createAuth(ENV, mailer);
    const asked = await auth.handler(post("/sign-in/magic-link", { email: VICTIM, callbackURL: "/dashboard" }));
    expect(asked.status).toBe(200);
    expect(sent).toHaveLength(1);

    // 1.7 namespace: the token row is `magic-link:<hashed token>`, never the raw token.
    const token = new URL(sent[0]!).searchParams.get("token")!;
    const ids = verificationIdentifiers();
    expect(ids).toHaveLength(1);
    expect(ids[0]!.startsWith("magic-link:")).toBe(true);
    expect(ids[0]).not.toBe(`magic-link:${token}`);

    const res = await auth.handler(new Request(sent[0]!));
    expect(setsSessionCookie(res)).toBe(true);
    expect(sessionCount()).toBe(1);
  });
});
