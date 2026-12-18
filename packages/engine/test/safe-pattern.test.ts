import { describe, expect, it } from "vitest";
import {
  MAX_PATTERN_PROGRAM,
  SafePatternError,
  compileSafePattern,
  validateConceptFields,
  validateTypeSchema,
} from "../src/index.js";
import type { TypeSchema } from "../src/index.js";

/** Same answer as the backtracking engine, for inputs it handles quickly. */
const CASES: Array<[string, string[]]> = [
  ["^[a-z0-9-]+$", ["abc-1", "", "ABC", "a b", "x"]],
  ["^\\d{4}-\\d{2}-\\d{2}$", ["2026-12-18", "2026-1-18", "x2026-12-18", "2026-12-188"]],
  ["abc", ["xxabcxx", "ab", "abc", ""]],
  ["^(foo|bar)+baz$", ["foobarbaz", "baz", "foofoobaz", "foob"]],
  ["^a{2,3}$", ["a", "aa", "aaa", "aaaa"]],
  ["^a{2,}$", ["a", "aa", "aaaaaaa"]],
  ["^a{0}b$", ["b", "ab"]],
  ["colou?r", ["color", "colour", "colr"]],
  ["^(?:ab)*?c$", ["c", "ababc", "abac"]],
  ["^(?<year>\\d{4})$", ["2026", "26"]],
  ["\\bcat\\b", ["a cat sat", "concat", "cat", "cats"]],
  ["\\Bcat", ["concat", "cat"]],
  ["^.$", ["x", "\n", "😀", ""]],
  ["^[^\\s]+$", ["abc", "a c", "\t"]],
  ["^\\p{Lu}\\p{Ll}+$", ["Émile", "émile", "E"]],
  ["^\\u{1F600}$", ["😀", "x"]],
  ["^\\u0041\\x42\\cJ$", ["AB\n", "AB"]],
  ["^[\\]\\\\-]+$", ["]\\-", "a"]],
  ["^(|a)b$", ["b", "ab", "aab"]],
  ["^(a*)*$", ["", "aaa", "aab"]],
  ["^(a|b)*c(d|e)?$", ["ababc", "cd", "ce", "cde"]],
  ["\\.$", ["a.", "a"]],
  ["^$", ["", "x"]],
  ["^[]$", ["", "x"]],
  ["^[^]$", ["x", "\n", ""]],
  ["^\\w+@\\w+\\.\\w+$", ["a@b.co", "a@b", "@b.co"]],
  ["^\\uD83D\\uDE00$", ["😀", "x", ""]],
  ["^(?:^)?a(?:\\b)*$", ["a", "b", "aa"]],
  ["^(?:$){2}x", ["x", ""]],
  ["^(?<ñ>a)$", ["a", "b"]],
  ["^(?:){5}a$", ["a", "aa"]],
];

describe("compileSafePattern", () => {
  for (const [source, inputs] of CASES) {
    it(`matches like RegExp for /${source}/u`, () => {
      const re = new RegExp(source, "u");
      const safe = compileSafePattern(source);
      for (const input of inputs) expect(safe.test(input), JSON.stringify(input)).toBe(re.test(input));
    });
  }

  it("runs the classic (a+)+$ payload in linear time", () => {
    // RegExp.test of this takes exponential time (2^40 paths): it would hang.
    const safe = compileSafePattern("^(a+)+$");
    const payload = `${"a".repeat(40)}!`;
    const t0 = performance.now();
    expect(safe.test(payload)).toBe(false);
    expect(safe.test("a".repeat(40))).toBe(true);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("stays fast on other catastrophic shapes over a 32 KB input", () => {
    const input = `${"a".repeat(32_000)}!`;
    for (const source of ["(a|aa)+$", "(a*)*b", "^(\\w+\\s?)*$", "(.*a){20}", "\\d*\\d*\\d*x"]) {
      const re = compileSafePattern(source);
      const t0 = performance.now();
      re.test(input);
      expect(performance.now() - t0, source).toBeLessThan(2_000);
    }
  });

  it("compiles nested zero-width repetitions without hanging", () => {
    // Repeated empty groups collapse to nothing (it matches anything).
    let t0 = performance.now();
    expect(compileSafePattern("((((){1000}){1000}){1000}){1000}").test("x")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
    // Anything else that multiplies compile work hits the step budget.
    t0 = performance.now();
    expect(() => compileSafePattern("(?:(?:(?:a{0}){1000}){1000}){1000}")).toThrow(/too complex/);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it("refuses backreferences and lookarounds", () => {
    for (const source of ["(a)\\1", "(?<x>a)\\k<x>", "a(?=b)", "a(?!b)", "(?<=a)b", "(?<!a)b"]) {
      expect(() => compileSafePattern(source), source).toThrow(SafePatternError);
    }
  });

  it("refuses invalid regexes and oversized programs", () => {
    expect(() => compileSafePattern("(")).toThrow(/not a valid regular expression/);
    expect(() => compileSafePattern("a{2001}")).toThrow(SafePatternError);
    expect(() => compileSafePattern("(\\d{100}){100}")).toThrow(new RegExp(`${MAX_PATTERN_PROGRAM}`));
  });
});

describe("schema patterns", () => {
  it("refuses a backreference or lookaround when the schema is saved", () => {
    const errors = validateTypeSchema({
      fields: {
        type: "object",
        properties: {
          a: { type: "string", pattern: "(a)\\1" },
          b: { type: "string", pattern: "x(?=y)" },
          c: { type: "string", pattern: "^(a+)+$" },
        },
      },
    });
    expect(errors.map((e) => e.path)).toEqual(["fields.properties.a.pattern", "fields.properties.b.pattern"]);
    expect(errors[0]!.message).toMatch(/backreferences/);
    expect(errors[1]!.message).toMatch(/lookarounds/);
  });

  it("checks a (a+)+$ pattern against a hostile value without hanging", () => {
    const schema: TypeSchema = {
      version: 1,
      fields: { type: "object", properties: { code: { type: "string", pattern: "^(a+)+$" } } },
    };
    const t0 = performance.now();
    const errors = validateConceptFields(schema, { code: `${"a".repeat(5_000)}!` }, "");
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(errors).toEqual([{ path: "fields.code", keyword: "pattern", message: "must match /^(a+)+$/" }]);
    expect(validateConceptFields(schema, { code: "aaaa" }, "")).toEqual([]);
  });

  it("fails closed on a stored pattern the matcher refuses", () => {
    const schema: TypeSchema = {
      version: 1,
      fields: { type: "object", properties: { code: { type: "string", pattern: "(a)\\1" } } },
    };
    const errors = validateConceptFields(schema, { code: "aa" }, "");
    expect(errors.map((e) => e.keyword)).toEqual(["pattern"]);
    expect(errors[0]!.message).toMatch(/is not supported .*backreferences.*edit the type's schema/);
  });

  it("refuses an oversized fields map before checking values", () => {
    const schema: TypeSchema = {
      version: 1,
      fields: { type: "object", properties: { code: { type: "string", pattern: "^b$" } } },
    };
    const errors = validateConceptFields(schema, { code: "a".repeat(40_000) }, "");
    expect(errors.map((e) => e.keyword)).toEqual(["maxLength"]);
  });
});
