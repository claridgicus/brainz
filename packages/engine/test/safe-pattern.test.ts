import { describe, expect, it } from "vitest";
import {
  MAX_PATTERN_PROGRAM,
  MAX_PATTERN_STEPS,
  SafePatternError,
  compileSafePattern,
  findSchemaViolations,
  normalizeTypeSchema,
  storedPatternErrors,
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
  // One class atom reached by several threads at a non-ASCII position (the per-position atom cache).
  ["^(?:\\p{L}|\\p{L}\\d)+$", ["éé1é", "é1é1", "1é", "éé11"]],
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

  it("counts the final match state against the state cap", () => {
    // n class states + the literal + match.
    expect(compileSafePattern(`\\p{L}{${MAX_PATTERN_PROGRAM - 2}}x`).states).toBe(MAX_PATTERN_PROGRAM);
    expect(() => compileSafePattern(`\\p{L}{${MAX_PATTERN_PROGRAM - 1}}x`)).toThrow(/too complex.*maxLength/);
    expect(() => compileSafePattern("^.{1,5000}$")).toThrow(/capped at 1000.*maxLength/);
  });

  it("stops a run that spends its step budget, within one input position", () => {
    const re = compileSafePattern(`[a-z]{${MAX_PATTERN_PROGRAM - 2}}!`);
    const input = "a".repeat(32_000);
    const run = re.measure(input, MAX_PATTERN_STEPS);
    expect(run.exhausted).toBe(true);
    expect(run.matched).toBe(false);
    expect(run.steps).toBeGreaterThan(MAX_PATTERN_STEPS);
    expect(run.steps).toBeLessThanOrEqual(MAX_PATTERN_STEPS + 2 * re.states);
    // A tiny budget stops at once; a run inside its budget reports the real answer.
    expect(re.measure(input, 0)).toMatchObject({ exhausted: true, matched: false });
    expect(re.measure(`${"a".repeat(MAX_PATTERN_PROGRAM)}!`, MAX_PATTERN_STEPS)).toMatchObject({ exhausted: false, matched: true });
  });

  it("checks a simple pattern over a 32 KB value well inside the budget", () => {
    const run = compileSafePattern("^[a-z0-9-]+$").measure("a-1".repeat(10_000), MAX_PATTERN_STEPS);
    expect(run).toMatchObject({ exhausted: false, matched: true });
    expect(run.steps).toBeLessThan(MAX_PATTERN_STEPS / 10);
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

  it("fails closed when a write's pattern checks spend the step budget", () => {
    const source = `[a-z]{${MAX_PATTERN_PROGRAM - 2}}!`;
    const schema: TypeSchema = {
      version: 1,
      fields: { type: "object", properties: { code: { type: "string", pattern: source } } },
    };
    const errors = validateConceptFields(schema, { code: "a".repeat(30_000) }, "");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ path: "fields.code", keyword: "pattern" });
    expect(errors[0]!.message).toMatch(/too long to check .*maxLength/);
    // The same pattern over a short value is checked normally.
    expect(validateConceptFields(schema, { code: `${"a".repeat(MAX_PATTERN_PROGRAM)}!` }, "")).toEqual([]);
  });

  it("shares one step budget across every pattern check of a write", () => {
    const source = "[a-z]{100}!";
    const value = "a".repeat(16_000);
    const one = compileSafePattern(source).measure(value);
    // Each check fits the budget alone; two of them do not.
    expect(one.steps).toBeLessThan(MAX_PATTERN_STEPS);
    expect(2 * one.steps).toBeGreaterThan(MAX_PATTERN_STEPS);
    const prop = { type: "string" as const, pattern: source };
    const single: TypeSchema = { version: 1, fields: { type: "object", properties: { a: prop } } };
    expect(validateConceptFields(single, { a: value }, "").map((e) => e.message)).toEqual([`must match /${source}/`]);
    const pair: TypeSchema = { version: 1, fields: { type: "object", properties: { a: prop, b: prop } } };
    const messages = validateConceptFields(pair, { a: value, b: value }, "").map((e) => e.message);
    expect(messages[0]).toBe(`must match /${source}/`);
    expect(messages[1]).toMatch(/too long to check/);
  });

  it("lists stored patterns the matcher now refuses in the violations report", () => {
    // Saved before the caps: a length limit written as a counted quantifier.
    const schema: TypeSchema = {
      version: 3,
      fields: {
        type: "object",
        properties: {
          summary: { type: "string", pattern: "^.{1,600}$" },
          tags: { type: "array", items: { type: "string", pattern: "(a)\\1" } },
          ok: { type: "string", pattern: "^[a-z]+$" },
        },
      },
    };
    const expected = [
      { path: "fields.properties.summary.pattern", message: /too complex.*maxLength.*every write that sets this field is refused/ },
      { path: "fields.properties.tags.items.pattern", message: /backreferences/ },
    ];
    const check = (errors: { path: string; keyword: string; message: string }[] | undefined) => {
      expect(errors?.map((e) => e.path)).toEqual(expected.map((e) => e.path));
      errors!.forEach((e, i) => {
        expect(e.keyword).toBe("pattern");
        expect(e.message).toMatch(expected[i]!.message);
      });
    };
    check(storedPatternErrors(schema));
    // Read back from storage the schema stays in force (dropping it would let
    // every write through); submitted anew it is refused.
    const stored = { fields: schema.fields };
    expect(normalizeTypeSchema(stored, 3, { stored: true })?.fields).toEqual(schema.fields);
    expect(() => normalizeTypeSchema(stored, 3)).toThrow(/too complex/);
    expect(() => normalizeTypeSchema({ fields: { type: "object", minLength: -1 } }, 1, { stored: true })).toThrow();
    // Listed even when no concept of the type sets the field yet.
    const report = findSchemaViolations(schema, [{ id: "a", title: "A", body: "", fields: { ok: "x" } }]);
    expect(report.count).toBe(0);
    check(report.schemaErrors);
    // A concept that sets the field fails closed, pointing at the schema and maxLength.
    const failing = findSchemaViolations(schema, [{ id: "b", title: "B", body: "", fields: { summary: "hi" } }]);
    expect(failing.count).toBe(1);
    expect(failing.violations[0]!.errors[0]!.message).toMatch(/not supported .*maxLength.*edit the type's schema/);
    // A schema with nothing wrong carries no schemaErrors key.
    expect(findSchemaViolations({ version: 1, fields: { type: "object", properties: { ok: { type: "string", pattern: "^a$" } } } }, [])).toEqual({
      count: 0,
      violations: [],
    });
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
