import { describe, expect, it } from "vitest";
import { safeNextPath, VAULT_TABS, vaultTabOf } from "./nav";

describe("safeNextPath", () => {
  it("accepts same-origin relative paths", () => {
    expect(safeNextPath("/v/acme/settings")).toBe("/v/acme/settings");
  });
  it("falls back for missing or absolute/protocol-relative targets", () => {
    expect(safeNextPath(null)).toBe("/dashboard");
    expect(safeNextPath("https://evil.example")).toBe("/dashboard");
    expect(safeNextPath("//evil.example")).toBe("/dashboard");
    expect(safeNextPath("/\\evil.example")).toBe("/dashboard");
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
