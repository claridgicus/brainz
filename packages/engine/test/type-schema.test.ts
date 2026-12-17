import { describe, expect, it } from "vitest";
import {
  TypeSchemaError,
  canonicalNote,
  findSchemaViolations,
  formatFieldErrors,
  normalizeTypeSchema,
  parseFields,
  parseNote,
  resolveFieldsInput,
  validateConceptFields,
  validateTypeSchema,
} from "../src/index.js";
import type { TypeSchema } from "../src/index.js";

const ticket: TypeSchema = {
  version: 1,
  fields: {
    type: "object",
    properties: {
      severity: { type: "string", enum: ["low", "high"] },
      count: { type: "integer", minimum: 0 },
      due: { type: "string", format: "date" },
      state: { type: "string", "x-enumFrom": "taskStates" },
      refs: {
        type: "array",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["pr", "url"] },
            url: { type: "string", format: "uri" },
          },
          required: ["kind", "url"],
          additionalProperties: false,
        },
      },
    },
    required: ["severity"],
    additionalProperties: false,
  },
  body: { policy: "capped", maxLength: 20 },
};

describe("validateTypeSchema", () => {
  it("accepts the supported subset", () => {
    expect(validateTypeSchema({ fields: ticket.fields, body: ticket.body })).toEqual([]);
  });

  it("refuses unsupported keywords, bad bounds and bad patterns with paths", () => {
    const errors = validateTypeSchema({
      fields: {
        type: "object",
        properties: {
          a: { type: "string", oneOf: [] },
          b: { type: "strng" },
          c: { type: "string", pattern: "(" },
          d: { type: "array", minItems: -1 },
        },
      },
      body: { policy: "capped" },
      extra: 1,
    });
    const paths = errors.map((e) => e.path);
    expect(paths).toContain("fields.properties.a.oneOf");
    expect(paths).toContain("fields.properties.b.type");
    expect(paths).toContain("fields.properties.c.pattern");
    expect(paths).toContain("fields.properties.d.minItems");
    expect(paths).toContain("body.maxLength");
    expect(paths).toContain("extra");
  });

  it("accepts x-brainz-key as a boolean annotation, keeps it, and ignores it when validating", () => {
    const input = {
      fields: { type: "object", properties: { sku: { type: "string", "x-brainz-key": true } } },
    };
    expect(validateTypeSchema(input)).toEqual([]);
    expect(normalizeTypeSchema(input, 1)?.fields.properties?.sku).toEqual({ type: "string", "x-brainz-key": true });
    expect(
      validateTypeSchema({ fields: { type: "object", properties: { sku: { "x-brainz-key": "yes" } } } })[0],
    ).toMatchObject({ path: "fields.properties.sku.x-brainz-key", keyword: "x-brainz-key" });
    const schema = normalizeTypeSchema(input, 1)!;
    expect(validateConceptFields(schema, { sku: "A-1" }, "")).toEqual([]);
    expect(validateConceptFields(schema, {}, "")).toEqual([]);
  });

  it("requires fields to be an object schema", () => {
    expect(validateTypeSchema({ fields: { type: "string" } })[0]?.path).toBe("fields.type");
    expect(validateTypeSchema(null)[0]?.keyword).toBe("type");
  });

  it("normalizeTypeSchema stamps the version and throws a TypeSchemaError on errors", () => {
    expect(normalizeTypeSchema({ fields: {} }, 3)).toEqual({ version: 3, fields: { type: "object" } });
    expect(normalizeTypeSchema(null, 3)).toBeNull();
    expect(() => normalizeTypeSchema({ fields: { type: "object", nope: 1 } }, 1)).toThrow(TypeSchemaError);
  });
});

describe("validateConceptFields", () => {
  const ctx = { enums: { taskStates: ["new", "triaged", "done"] } };

  it("passes a valid concept", () => {
    expect(
      validateConceptFields(
        ticket,
        {
          severity: "high",
          count: 2,
          due: "2026-12-31",
          state: "triaged",
          refs: [{ kind: "pr", url: "https://github.com/o/r/pull/1" }],
        },
        "short",
        ctx,
      ),
    ).toEqual([]);
  });

  it("reports field-level errors with paths", () => {
    const errors = validateConceptFields(
      ticket,
      {
        count: 1.5,
        due: "2026-02-30",
        state: "bogus",
        refs: [{ kind: "pr", url: "not a url", extra: true }],
        other: 1,
      },
      "this body is far too long for the cap",
      ctx,
    );
    const byPath = Object.fromEntries(errors.map((e) => [e.path, e.keyword]));
    expect(byPath).toMatchObject({
      "fields.severity": "required",
      "fields.count": "type",
      "fields.due": "format",
      "fields.state": "x-enumFrom",
      "fields.refs[0].url": "format",
      "fields.refs[0].extra": "additionalProperties",
      "fields.other": "additionalProperties",
      body: "maxLength",
    });
    expect(formatFieldErrors(errors)).toContain("fields.severity: is required");
  });

  it("refuses an x-enumFrom whose list the vault does not have", () => {
    const errors = validateConceptFields(ticket, { severity: "low", state: "new" }, "", {});
    expect(errors).toEqual([expect.objectContaining({ path: "fields.state", keyword: "x-enumFrom" })]);
  });

  it("applies the body policy", () => {
    const forbidden: TypeSchema = { version: 1, fields: { type: "object" }, body: { policy: "forbidden" } };
    expect(validateConceptFields(forbidden, {}, "  \n")).toEqual([]);
    expect(validateConceptFields(forbidden, {}, "text")[0]?.path).toBe("body");
  });

  it("accepts any JSON map without a schema but refuses non-objects", () => {
    expect(validateConceptFields(null, { a: [1, { b: null }] }, "")).toEqual([]);
    expect(validateConceptFields(null, [1], "")[0]?.path).toBe("fields");
    expect(validateConceptFields(null, { a: Number.NaN }, "")[0]?.path).toBe("fields.a");
  });
});

describe("fields in notes", () => {
  it("round-trips a fields map through canonicalNote and parseNote", () => {
    const md = canonicalNote(
      { id: "t", title: "T", type: "task", fields: { due: "2026-01-02", n: 3, refs: [{ url: "https://x.y" }] } },
      "body",
    );
    const parsed = parseNote(md, { fallbackId: "t" });
    expect(parsed.fields).toEqual({ due: "2026-01-02", n: 3, refs: [{ url: "https://x.y" }] });
    expect(md.indexOf("fields:")).toBeGreaterThan(md.indexOf("type: task"));
  });

  it("turns hand-written YAML dates back into strings", () => {
    const parsed = parseNote("---\nfields:\n  due: 2026-01-02\n  at: 2026-01-02T03:04:05Z\n---\nx", {
      fallbackId: "t",
    });
    expect(parsed.fields).toEqual({ due: "2026-01-02", at: "2026-01-02T03:04:05.000Z" });
    expect(parseFields("nope")).toEqual({});
  });

  it("resolveFieldsInput keeps, clears or replaces", () => {
    expect(resolveFieldsInput(undefined, { a: 1 })).toEqual({ a: 1 });
    expect(resolveFieldsInput(null, { a: 1 })).toEqual({});
    expect(resolveFieldsInput({ b: 2, c: undefined }, { a: 1 })).toEqual({ b: 2 });
  });
});

describe("findSchemaViolations", () => {
  it("reports existing concepts that fail a new schema", () => {
    const out = findSchemaViolations(ticket, [
      { id: "ok", title: "OK", fields: { severity: "low" }, body: "" },
      { id: "bad", title: "Bad", body: "" },
    ]);
    expect(out.count).toBe(1);
    expect(out.violations[0]).toMatchObject({ id: "bad", errors: [{ path: "fields.severity" }] });
    expect(findSchemaViolations(null, [{ id: "x", title: "X", body: "" }]).count).toBe(0);
  });
});
