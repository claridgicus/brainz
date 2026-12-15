/**
 * Regression for GHSA-965c-763c-88jm (better-auth < 1.7.7): an OAuth sign-in
 * `state` value was accepted as a Magic Link token, so anyone could start a
 * GitHub sign-in for any email and finish a magic-link sign-in with the returned
 * state, never proving inbox control (account takeover).
 *
 * Drives the REAL createAuth config (magicLink + GitHub social + drizzle) over
 * the migrated D1 control plane on better-sqlite3: an OAuth state must NOT
 * verify at /magic-link/verify, while a genuine emailed token still does.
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
  BETTER_AUTH_SECRET: "test-secret-0123456789abcdefghijklmnop",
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

beforeEach(() => {
  state.sqlite = fakeD1().db;
  sent = [];
});

describe("OAuth state is not a magic-link token (GHSA-965c-763c-88jm)", () => {
  it("refuses a GitHub OAuth state at /magic-link/verify and creates no session", async () => {
    const auth = createAuth(ENV, mailer);
    const started = await auth.handler(
      post("/sign-in/social", { provider: "github", callbackURL: "/dashboard" }),
    );
    expect(started.status).toBe(200);
    const { url } = (await started.json()) as { url: string };
    const oauthState = new URL(url).searchParams.get("state");
    expect(oauthState).toBeTruthy();

    for (const query of [
      `token=${encodeURIComponent(oauthState!)}&callbackURL=%2Fdashboard`,
      `token=${encodeURIComponent(oauthState!)}`,
    ]) {
      const res = await auth.handler(new Request(`${ORIGIN}/api/auth/magic-link/verify?${query}`));
      expect(setsSessionCookie(res)).toBe(false);
      expect(res.status).not.toBe(200);
    }
    expect(sessionCount()).toBe(0);
    expect(state.sqlite.prepare("SELECT count(*) AS n FROM user").get()).toEqual({ n: 0 });
  });

  it("still signs in with a genuine emailed magic link (control)", async () => {
    const auth = createAuth(ENV, mailer);
    const asked = await auth.handler(
      post("/sign-in/magic-link", { email: "someone@example.com", callbackURL: "/dashboard" }),
    );
    expect(asked.status).toBe(200);
    expect(sent).toHaveLength(1);

    const res = await auth.handler(new Request(sent[0]!));
    expect(setsSessionCookie(res)).toBe(true);
    expect(sessionCount()).toBe(1);
  });
});
