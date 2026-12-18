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

  /** The matcher's linear bound: work never exceeds 2 × states × (code points + 1). */
  const bound = (states: number, input: string) => 2 * states * ([...input].length + 1);

  it("runs the classic (a+)+$ payload in linear time", () => {
    // RegExp.test of this takes exponential time (2^40 paths): it would hang.
    const safe = compileSafePattern("^(a+)+$");
    for (const payload of [`${"a".repeat(40)}!`, `${"a".repeat(32_000)}!`]) {
      const { matched, steps } = safe.measure(payload);
      expect(matched).toBe(false);
      expect(steps).toBeLessThanOrEqual(bound(safe.states, payload));
    }
    expect(safe.test("a".repeat(40))).toBe(true);
  });

  it("does linear work on other catastrophic shapes over a 32 KB input", () => {
    const input = `${"a".repeat(32_000)}!`;
    for (const source of ["(a|aa)+$", "(a*)*b", "^(\\w+\\s?)*$", "(.*a){20}", "\\d*\\d*\\d*x"]) {
      const re = compileSafePattern(source);
      expect(re.measure(input).steps, source).toBeLessThanOrEqual(bound(re.states, input));
    }
  });

  it("bounds a near-cap class program against a ~32 KB value", () => {
    // Every position keeps ~1000 live threads, each testing a \p{L} class:
    // the worst case the state cap allows.
    const re = compileSafePattern("\\p{L}{990}x");
    expect(re.states).toBeGreaterThan(MAX_PATTERN_PROGRAM - 20);
    expect(re.states).toBeLessThanOrEqual(MAX_PATTERN_PROGRAM);
    const input = "a".repeat(32_000);
    const { matched, steps } = re.measure(input);
    expect(matched).toBe(false);
    expect(steps).toBeGreaterThan(32_000 * 900); // really is the worst case
    expect(steps).toBeLessThanOrEqual(bound(re.states, input));
    expect(() => compileSafePattern(`\\p{L}{${MAX_PATTERN_PROGRAM}}x`)).toThrow(/too complex/);
  });

  it("answers class tests over many distinct non-ASCII characters like RegExp", () => {
    // Non-ASCII answers are not cached (a cache would grow with hostile input).
    const source = "^\\D*\\p{L}\\D*$";
    const re = new RegExp(source, "u");
    const safe = compileSafePattern(source);
    let input = "";
    for (let cp = 0x4e00; cp < 0x4e00 + 2_000; cp++) input += String.fromCodePoint(cp);
    for (const v of [input, `${input}1`, "1", "1é1", "١٢٣"]) expect(safe.test(v), v.slice(0, 8)).toBe(re.test(v));
  });

  it("compiles nested zero-width repetitions without hanging", () => {
    // Repeated empty groups collapse to nothing (it matches anything).
    const empty = compileSafePattern("((((){1000}){1000}){1000}){1000}");
    expect(empty.states).toBe(1);
    expect(empty.test("x")).toBe(true);
    // Anything else that multiplies compile work hits the compile-step budget.
    expect(() => compileSafePattern("(?:(?:(?:a{0}){1000}){1000}){1000}")).toThrow(/compile steps/);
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
    const errors = validateConceptFields(schema, { code: `${"a".repeat(5_000)}!` }, "");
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
