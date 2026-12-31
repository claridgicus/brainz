/** Whole-file writes (SPEC.md "Decision requests", Idempotent): what they keep, and what they refuse to replace. */
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeFileAtomic } from "../src/atomic-write.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "brainz-atomic-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("replaces a file, keeping its mode and the symlink it is reached by", () => {
  const file = path.join(dir, "a.md");
  const link = path.join(dir, "link.md");
  writeFileSync(file, "old");
  chmodSync(file, 0o640);
  symlinkSync(file, link);
  expect(writeFileAtomic(link, "new")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("new");
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readdirSync(dir).sort()).toEqual(["a.md", "link.md"]);
});

it("replaces only the content it was told to, and creates only where nothing is", () => {
  const file = path.join(dir, "a.md");
  expect(writeFileAtomic(file, "x", "expected")).toBe(false);
  expect(writeFileAtomic(file, "one", null)).toBe(true);
  expect(writeFileAtomic(file, "two", null)).toBe(false);
  expect(writeFileAtomic(file, "two", "other")).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("one");
  expect(writeFileAtomic(file, "two", "one")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("two");
  expect(readdirSync(dir)).toEqual(["a.md"]);
});
