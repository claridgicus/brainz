import { describe, expect, it } from "vitest";
import type { ConceptTypeEntry } from "@brainz/contracts";
import { PENDING_TYPE_COLOR } from "@brainz/contracts";
import {
  ALL_TYPES,
  colorForRelation,
  colorForType,
  radiusFor,
  paintColor,
  paintForType,
  TYPE_COLORS,
  TYPE_PAINT,
  typeColorsFromRegistry,
} from "./graph-data";

describe("radiusFor", () => {
  it("grows with degree", () => {
    expect(radiusFor(0)).toBe(6);
    expect(radiusFor(4)).toBeGreaterThan(radiusFor(1));
  });
});

describe("type registry colors", () => {
  it("built-in TYPE_COLORS matches the seed colors (defaults reproduce today)", () => {
    expect(TYPE_COLORS.domain).toBe("#60a5fa");
    expect(TYPE_COLORS.concept).toBe("#a78bfa");
    expect(TYPE_COLORS.pending).toBe(PENDING_TYPE_COLOR);
    // ALL_TYPES still includes pending (unchanged palette key order).
    expect(ALL_TYPES).toContain("concept");
    expect(ALL_TYPES).toContain("pending");
  });

  it("typeColorsFromRegistry falls back to built-ins when empty", () => {
    expect(typeColorsFromRegistry([])).toBe(TYPE_PAINT);
    expect(typeColorsFromRegistry(null)).toBe(TYPE_PAINT);
  });

  it("typeColorsFromRegistry uses the registry's colors (incl. custom types)", () => {
    const reg: ConceptTypeEntry[] = [
      { key: "domain", label: "Domain", color: "#111111", weight: 100, order: 0, hidden: false, builtin: true },
      { key: "risk", label: "Risk", color: "#ff0000", weight: 90, order: 1, hidden: false, builtin: false },
    ];
    const colors = typeColorsFromRegistry(reg);
    expect(colors.domain).toBe("#111111"); // recolored built-in
    expect(colors.risk).toBe("#ff0000"); // custom type
    expect(colors.pending).toBe("var(--node-pending)"); // always present
  });

  it("built-ins still on their seeded colour paint through the theme token", () => {
    const reg: ConceptTypeEntry[] = [
      { key: "feature", label: "Feature", color: TYPE_COLORS.feature!.toUpperCase(), weight: 90, order: 0, hidden: false, builtin: true },
    ];
    expect(typeColorsFromRegistry(reg).feature).toBe("var(--node-feature)");
    expect(paintColor("feature", "#123456")).toBe("#123456");
    expect(paintColor("risk", "#ff0000")).toBe("#ff0000");
    expect(TYPE_PAINT.domain).toBe("var(--node-domain)");
  });

  it("colorForType defaults unknown/custom-absent types to the pending gray", () => {
    const colors = typeColorsFromRegistry([]);
    expect(colorForType("domain", colors)).toBe("var(--node-domain)");
    expect(colorForType("totally-unknown", colors)).toBe("var(--node-pending)");
  });
});

describe("type and relation keys that shadow Object.prototype", () => {
  const PROTO_KEYS = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

  it("paintColor passes a custom type's colour through for prototype-named keys", () => {
    for (const key of PROTO_KEYS) expect(paintColor(key, "#123456")).toBe("#123456");
  });

  it("typeColorsFromRegistry stores prototype-named custom types as plain entries", () => {
    const reg: ConceptTypeEntry[] = PROTO_KEYS.map((key, i) => ({
      key,
      label: key,
      color: `#0000${String(10 + i)}`,
      weight: 10,
      order: i,
      hidden: false,
      builtin: false,
    }));
    const colors = typeColorsFromRegistry(reg);
    PROTO_KEYS.forEach((key, i) => expect(colorForType(key, colors)).toBe(`#0000${String(10 + i)}`));
    expect(colorForType("pending", colors)).toBe("var(--node-pending)");
  });

  it("colorForType / paintForType never answer from the prototype", () => {
    for (const key of PROTO_KEYS) {
      expect(colorForType(key, TYPE_PAINT)).toBe("var(--node-pending)");
      expect(paintForType(key)).toBe("var(--node-pending)");
    }
  });

  it("colorForRelation paints canonical relations through theme tokens and hashes the rest", () => {
    expect(colorForRelation("governs")).toBe("var(--rel-governs, #c3a052)");
    expect(colorForRelation("governed_by")).toBe("var(--rel-governs, #c3a052)");
    for (const key of PROTO_KEYS) expect(colorForRelation(key)).toMatch(/^var\(--rel-x[0-3], #[0-9a-f]{6}\)$/);
  });
});

