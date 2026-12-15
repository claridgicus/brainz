import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs module, no type declarations
import { agentBrowserChrome } from "./cdp.mjs";

/** A fake ~/.agent-browser/browsers with these version dirs; those in `withBin` get a chrome binary. */
function browsers(versions: string[], withBin: string[] = versions): string {
  const dir = mkdtempSync(path.join(tmpdir(), "brainz-ab-"));
  for (const v of versions) {
    mkdirSync(path.join(dir, v));
    if (withBin.includes(v)) writeFileSync(path.join(dir, v, "chrome"), "");
  }
  return dir;
}

describe("agentBrowserChrome", () => {
  it("picks the newest version numerically, not as text", () => {
    const dir = browsers(["chrome-99.0.1", "chrome-131.0.6778.85", "chrome-131.0.6778.9"]);
    expect(agentBrowserChrome(dir)).toBe(path.join(dir, "chrome-131.0.6778.85", "chrome"));
  });

  it("skips a version without a binary and ignores other directories", () => {
    const dir = browsers(["chrome-140.0.1", "chrome-120.0.1", "chromedriver-140.0.1"], ["chrome-120.0.1"]);
    expect(agentBrowserChrome(dir)).toBe(path.join(dir, "chrome-120.0.1", "chrome"));
  });

  it("returns null when nothing is cached", () => {
    expect(agentBrowserChrome(browsers([]))).toBeNull();
    expect(agentBrowserChrome(path.join(tmpdir(), "brainz-no-such-dir"))).toBeNull();
  });
});
