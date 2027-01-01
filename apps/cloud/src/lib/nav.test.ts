import { describe, expect, it } from "vitest";
import { authCallbackURL, safeNextPath, VAULT_TABS, vaultTabOf } from "./nav";

describe("safeNextPath", () => {
  it("accepts same-origin relative paths", () => {
    expect(safeNextPath("/v/acme/settings")).toBe("/v/acme/settings");
  });
  it("falls back for missing or absolute/protocol-relative targets", () => {
    expect(safeNextPath(null)).toBe("/dashboard");
    expect(safeNextPath("https://evil.example")).toBe("/dashboard");
    expect(safeNextPath("//evil.example")).toBe("/dashboard");
    expect(safeNextPath("/\\evil.example")).toBe("/dashboard");
    // URL parsers drop these, leaving "//evil.example".
    for (const c of ["\t", "\n", "\r"]) expect(safeNextPath(`/${c}/evil.example`)).toBe("/dashboard");
  });
});

describe("authCallbackURL", () => {
  // Better Auth's rule for relative callbackURLs (better-auth/dist/auth/trusted-origins.mjs).
  const RELATIVE_OK = /^\/(?!\/|\\|%2f|%5c)[\w\-.\+/@]*(?:\?[\w\-.\+/=&%@]*)?$/;
  const ORIGIN = "https://brainz.brownmatter.ai";
  const consent =
    "/oauth/authorize?response_type=code&client_id=abc&redirect_uri=https://claude.ai/api/mcp/auth_callback&state=s";

  it("makes the OAuth consent bounce absolute on our origin (its relative form is rejected)", () => {
    expect(RELATIVE_OK.test(consent)).toBe(false);
    const url = new URL(authCallbackURL(consent, ORIGIN));
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe("https://claude.ai/api/mcp/auth_callback");
  });
  it("defaults to the dashboard", () => {
    expect(authCallbackURL(null, ORIGIN)).toBe(`${ORIGIN}/dashboard`);
  });
  it("never leaves our origin", () => {
    for (const evil of ["https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example"]) {
      expect(new URL(authCallbackURL(evil, ORIGIN)).origin).toBe(ORIGIN);
    }
  });
});

describe("vault tabs", () => {
  it("orders the workspace views with Features next to Board and Burndown, Settings last", () => {
    expect(VAULT_TABS.map((t) => t.label)).toEqual(["Graph", "Board", "Features", "Burndown", "Settings"]);
  });
  it("finds the current view from the pathname", () => {
    expect(vaultTabOf("/v/acme", "acme")).toBe("graph");
    expect(vaultTabOf("/v/acme/", "acme")).toBe("graph");
    expect(vaultTabOf("/v/acme/board", "acme")).toBe("board");
    expect(vaultTabOf("/v/acme/settings", "acme")).toBe("settings");
    expect(vaultTabOf("/v/acme-two/board", "acme")).toBeNull();
    expect(vaultTabOf("/dashboard", "acme")).toBeNull();
  });
});
