import { describe, expect, it } from "vitest";
import {
  PREF_NAMES,
  PREF_VALUE_MAX_BYTES,
  parsePrefKey,
  prefKey,
  prefResponseSchema,
  prefsResponseSchema,
  prefValueBytes,
  validatePref,
} from "../src/index.js";

describe("parsePrefKey", () => {
  it("accepts account names bare and vault names under vault:<id>:", () => {
    expect(parsePrefKey("theme")).toEqual({ name: "theme", vaultId: null });
    expect(parsePrefKey("board.groupBy")).toEqual({ name: "board.groupBy", vaultId: null });
    expect(parsePrefKey("vault:3f2a-b1:graph.typeFilters")).toEqual({
      name: "graph.typeFilters",
      vaultId: "3f2a-b1",
    });
    // The public viewer's per-view id carries one colon.
    expect(parsePrefKey("vault:public:AbC_12:graph.anchors")).toEqual({
      name: "graph.anchors",
      vaultId: "public:AbC_12",
    });
  });

  it("refuses unknown names and names in the wrong scope", () => {
    expect(parsePrefKey("graph.nope")).toBeNull();
    expect(parsePrefKey("__proto__")).toBeNull();
    expect(parsePrefKey("graph.typeFilters")).toBeNull(); // vault pref without a vault
    expect(parsePrefKey("vault:v1:theme")).toBeNull(); // account pref under a vault
    expect(parsePrefKey("vault::graph.anchors")).toBeNull();
    expect(parsePrefKey("vault:a b:graph.anchors")).toBeNull();
    expect(parsePrefKey(`vault:${"a".repeat(300)}:graph.anchors`)).toBeNull();
  });

  it("round-trips prefKey for every registered name", () => {
    for (const name of PREF_NAMES) {
      const vault = parsePrefKey(prefKey(name, "v1"));
      const account = parsePrefKey(prefKey(name));
      expect(vault ?? account).toEqual({ name, vaultId: vault ? "v1" : null });
    }
  });
});

describe("validatePref", () => {
  it("checks the value against the name's schema", () => {
    expect(validatePref("theme", "dark")).toMatchObject({ ok: true, value: "dark" });
    expect(validatePref("theme", "system")).toMatchObject({ ok: false });
    expect(validatePref("vault:v1:graph.filterMode", "manual")).toMatchObject({ ok: true });
    expect(validatePref("vault:v1:graph.anchors", { a: { x: 1, y: 2 } })).toMatchObject({ ok: true });
    expect(validatePref("vault:v1:graph.anchors", { a: { x: "1", y: 2 } })).toMatchObject({ ok: false });
    expect(validatePref("vault:v1:board.epicCollapsed", ["e1", "e2"])).toMatchObject({ ok: true });
    for (const name of ["graph.showOrphans", "graph.showDone", "board.showDone", "features.showDone"]) {
      expect(validatePref(`vault:v1:${name}`, true)).toMatchObject({ ok: true });
      expect(validatePref(`vault:v1:${name}`, "yes")).toMatchObject({ ok: false });
    }
    expect(validatePref("nope", 1)).toEqual({ ok: false, error: 'unknown preference "nope"' });
  });

  it("graph.layoutKind is an account pref: radial, force or gource", () => {
    expect(parsePrefKey("graph.layoutKind")).toEqual({ name: "graph.layoutKind", vaultId: null });
    expect(parsePrefKey("vault:v1:graph.layoutKind")).toBeNull(); // not per vault
    expect(validatePref("graph.layoutKind", "force")).toMatchObject({ ok: true, value: "force" });
    expect(validatePref("graph.layoutKind", "radial")).toMatchObject({ ok: true, value: "radial" });
    expect(validatePref("graph.layoutKind", "gource")).toMatchObject({ ok: true, value: "gource" });
    expect(validatePref("graph.layoutKind", "tree")).toMatchObject({ ok: false });
    expect(validatePref("graph.layoutKind", null)).toMatchObject({ ok: false });
  });

  it("refuses values over the size cap", () => {
    const anchors: Record<string, { x: number; y: number }> = {};
    for (let i = 0; prefValueBytes(anchors) <= PREF_VALUE_MAX_BYTES; i++) {
      anchors[`node-${i}`] = { x: 1234.5, y: -987.25 };
    }
    const r = validatePref("vault:v1:graph.anchors", anchors);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/over 8192 bytes/);
  });

  it("lets graph.typeFilters hold many and long custom types, bounded only by the byte cap", () => {
    const many = Array.from({ length: 200 }, (_, i) => `t${i}`);
    expect(validatePref("vault:v1:graph.typeFilters", many).ok).toBe(true);
    expect(validatePref("vault:v1:graph.typeFilters", ["x".repeat(100)]).ok).toBe(true);
    expect(validatePref("vault:v1:graph.typeFilters", ["x".repeat(PREF_VALUE_MAX_BYTES)]).ok).toBe(false);
  });

  it("counts UTF-8 bytes, not UTF-16 units", () => {
    expect(prefValueBytes("a")).toBe(3);
    expect(prefValueBytes("é")).toBe(4);
    expect(prefValueBytes("🧠")).toBe(6);
  });
});

describe("prefs wire shapes", () => {
  it("parse the GET and PUT responses", () => {
    expect(prefsResponseSchema.parse({ prefs: { theme: "dark" } })).toEqual({ prefs: { theme: "dark" } });
    expect(
      prefResponseSchema.parse({ key: "theme", value: "dark", updatedAt: "2026-12-13T00:00:00.000Z" }),
    ).toMatchObject({ key: "theme" });
    expect(prefsResponseSchema.safeParse({ prefs: {}, extra: 1 }).success).toBe(false);
  });
});
