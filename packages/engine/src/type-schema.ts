/**
 * Typed concept schemas (SPEC.md "Typed concept schemas").
 *
 * A concept type (built-in or custom) may carry an optional schema: a small
 * JSON Schema subset for the concept's typed frontmatter `fields` map, plus a
 * body policy. Writes through upsert_concept / create_task are validated
 * against it and refused with field-level errors; reads return the typed
 * values as `fields: {…}`, separate from the body.
 *
 * Pure and dependency-free so it runs unchanged in Cloudflare Workers.
 *
 * Supported keywords (anything else is refused when the schema is saved):
 *   type (string | number | integer | boolean | array | object | null, or a
 *   list of them), enum, const, description, title, default,
 *   minLength, maxLength, pattern, format (date | date-time | uri | email),
 *   minimum, maximum, exclusiveMinimum, exclusiveMaximum,
 *   items, minItems, maxItems, uniqueItems,
 *   properties, required, additionalProperties (boolean or a schema),
 *   x-enumFrom: a named, per-vault list of allowed strings resolved from the
 *   validation context (`ctx.enums[name]`), for values like workflow states
 *   that live in vault config rather than in the type.
 *   x-brainz-key: true marks a key field (a boolean annotation; it has no
 *   effect on validation — the provenance layer reads it).
 */
import { MAX_PATTERN_STEPS, safePattern } from "./safe-pattern.js";
import type { FieldError } from "./workflow.js";

/** A JSON Schema subset node (see the module doc for the keywords). */
export interface FieldSchema {
  type?: FieldSchemaType | FieldSchemaType[];
  enum?: unknown[];
  const?: unknown;
  description?: string;
  title?: string;
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: FieldFormat;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  items?: FieldSchema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  properties?: Record<string, FieldSchema>;
  required?: string[];
  additionalProperties?: boolean | FieldSchema;
  "x-enumFrom"?: string;
  /**
   * Marks a key field (provenance design: overwriting one becomes a
   * proposal). An annotation only: stored and returned with the schema,
   * never checked against values here.
   */
  "x-brainz-key"?: boolean;
}

export type FieldSchemaType = "string" | "number" | "integer" | "boolean" | "array" | "object" | "null";
export type FieldFormat = "date" | "date-time" | "uri" | "email";

/** What a concept body may hold under a typed schema. */
export type BodyPolicy =
  | { policy: "optional" }
  | { policy: "capped"; maxLength: number }
  | { policy: "forbidden" };

/**
 * A concept type's schema. `fields` is an object schema over the concept's
 * `fields` map. `version` is assigned by the server: 1 on the first schema,
 * +1 on every change (clearing included), so a stored value can say which
 * version it was checked against.
 */
export interface TypeSchema {
  version: number;
  fields: FieldSchema;
  body?: BodyPolicy;
}

/** A type schema as a caller submits it (the server assigns `version`). */
export interface TypeSchemaInput {
  fields: FieldSchema;
  body?: BodyPolicy;
}

/**
 * One field-level validation error (the same shape task workflows use).
 * `path` is a JSON pointer-ish dotted path (`fields.refs[0].url`, `body`).
 */
export type { FieldError } from "./workflow.js";

/** Per-vault inputs a schema can reference (`x-enumFrom`). */
export interface FieldValidationContext {
  enums?: Record<string, readonly string[]>;
}

/** Typed concept values: a plain JSON object. */
export type ConceptFields = Record<string, unknown>;

const TYPES: readonly FieldSchemaType[] = ["string", "number", "integer", "boolean", "array", "object", "null"];
const FORMATS: readonly FieldFormat[] = ["date", "date-time", "uri", "email"];
const KEYWORDS = new Set([
  "type",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "properties",
  "required",
  "additionalProperties",
  "x-enumFrom",
  "x-brainz-key",
]);
/** Nesting cap for schemas and values (keeps a hostile schema/value cheap). */
const MAX_DEPTH = 8;
/** Cap on a serialized type schema (bytes of JSON). */
export const TYPE_SCHEMA_MAX_BYTES = 16_384;
/** Cap on a concept's serialized `fields` map (bytes of JSON). */
export const CONCEPT_FIELDS_MAX_BYTES = 32_768;
/** Cap on a `pattern` source, so a schema can't smuggle a huge regex. */
const MAX_PATTERN_LENGTH = 256;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return path ? `${path}.${key}` : key;
}

// ------------------------------------------------------- schema definitions

/**
 * Check a submitted type schema: shape, supported keywords only, sane bounds,
 * compilable patterns. Returns the errors (empty = valid). `path` in each
 * error points into the submitted schema (`fields.properties.state.enum`).
 */
export function validateTypeSchema(input: unknown, opts: SchemaCheckOptions = {}): FieldError[] {
  const errors: FieldError[] = [];
  if (!isPlainObject(input)) {
    return [{ path: "", keyword: "type", message: "a type schema must be an object {fields, body?}" }];
  }
  for (const key of Object.keys(input)) {
    if (key !== "fields" && key !== "body" && key !== "version") {
      errors.push({ path: key, keyword: "unknown", message: `unknown key "${key}" (expected fields, body)` });
    }
  }
  let size = 0;
  try {
    size = JSON.stringify(input).length;
  } catch {
    errors.push({ path: "", keyword: "type", message: "the schema is not JSON" });
    return errors;
  }
  if (size > TYPE_SCHEMA_MAX_BYTES) {
    errors.push({ path: "", keyword: "maxLength", message: `the schema is ${size} bytes; the cap is ${TYPE_SCHEMA_MAX_BYTES}` });
  }
  const fields = input.fields;
  if (!isPlainObject(fields)) {
    errors.push({ path: "fields", keyword: "type", message: "fields must be an object schema" });
  } else {
    const t = fields.type;
    if (t !== undefined && t !== "object") {
      errors.push({ path: "fields.type", keyword: "type", message: 'fields must have type "object"' });
    }
    checkNode(fields, "fields", 0, errors, opts);
  }
  if (input.body !== undefined) checkBodyPolicy(input.body, errors);
  return errors;
}

function checkBodyPolicy(body: unknown, errors: FieldError[]): void {
  if (!isPlainObject(body)) {
    errors.push({ path: "body", keyword: "type", message: "body must be {policy: optional | capped | forbidden, maxLength?}" });
    return;
  }
  for (const key of Object.keys(body)) {
    if (key !== "policy" && key !== "maxLength") {
      errors.push({ path: `body.${key}`, keyword: "unknown", message: `unknown key "${key}" (expected policy, maxLength)` });
    }
  }
  const policy = body.policy;
  if (policy !== "optional" && policy !== "capped" && policy !== "forbidden") {
    errors.push({ path: "body.policy", keyword: "enum", message: "body.policy must be optional, capped or forbidden" });
    return;
  }
  if (policy === "capped") {
    if (!isNonNegInt(body.maxLength) || body.maxLength < 1) {
      errors.push({ path: "body.maxLength", keyword: "type", message: "a capped body needs maxLength, a positive integer" });
    }
  } else if (body.maxLength !== undefined) {
    errors.push({ path: "body.maxLength", keyword: "unknown", message: `maxLength only applies to policy "capped"` });
  }
}

/** How a schema is checked: a submitted one in full, a stored one leniently. */
export interface SchemaCheckOptions {
  /**
   * A stored schema (read back from config or the registry), not a submitted
   * one: a pattern the matcher refuses is kept rather than invalidating the
   * whole schema. It fails closed when a value is checked against it
   * (`validateConceptFields`), and `storedPatternErrors` reports it; dropping
   * the schema instead would let every write through unchecked.
   */
  stored?: boolean;
}

function checkNode(node: unknown, path: string, depth: number, errors: FieldError[], opts: SchemaCheckOptions): void {
  if (!isPlainObject(node)) {
    errors.push({ path, keyword: "type", message: "a schema must be an object" });
    return;
  }
  if (depth > MAX_DEPTH) {
    errors.push({ path, keyword: "maxDepth", message: `schemas nest at most ${MAX_DEPTH} levels` });
    return;
  }
  for (const key of Object.keys(node)) {
    if (!KEYWORDS.has(key)) {
      errors.push({ path: join(path, key), keyword: "unknown", message: `unsupported keyword "${key}"` });
    }
  }
  const t = node.type;
  if (t !== undefined) {
    const list = Array.isArray(t) ? t : [t];
    if (list.length === 0 || !list.every((x) => TYPES.includes(x as FieldSchemaType))) {
      errors.push({ path: join(path, "type"), keyword: "type", message: `type must be one of ${TYPES.join(", ")} (or a list of them)` });
    }
  }
  if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) {
    errors.push({ path: join(path, "enum"), keyword: "enum", message: "enum must be a non-empty array" });
  }
  for (const k of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (node[k] !== undefined && !isNonNegInt(node[k])) {
      errors.push({ path: join(path, k), keyword: k, message: `${k} must be a non-negative integer` });
    }
  }
  for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
    if (node[k] !== undefined && (typeof node[k] !== "number" || !Number.isFinite(node[k]))) {
      errors.push({ path: join(path, k), keyword: k, message: `${k} must be a number` });
    }
  }
  if (node.uniqueItems !== undefined && typeof node.uniqueItems !== "boolean") {
    errors.push({ path: join(path, "uniqueItems"), keyword: "uniqueItems", message: "uniqueItems must be a boolean" });
  }
  for (const k of ["description", "title"] as const) {
    if (node[k] !== undefined && typeof node[k] !== "string") {
      errors.push({ path: join(path, k), keyword: k, message: `${k} must be a string` });
    }
  }
  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string" || node.pattern.length > MAX_PATTERN_LENGTH) {
      errors.push({ path: join(path, "pattern"), keyword: "pattern", message: `pattern must be a string of at most ${MAX_PATTERN_LENGTH} characters` });
    } else {
      const compiled = safePattern(node.pattern);
      if (compiled instanceof Error && !opts.stored) {
        errors.push({ path: join(path, "pattern"), keyword: "pattern", message: compiled.message });
      }
    }
  }
  if (node.format !== undefined && !FORMATS.includes(node.format as FieldFormat)) {
    errors.push({ path: join(path, "format"), keyword: "format", message: `format must be one of ${FORMATS.join(", ")}` });
  }
  if (node["x-enumFrom"] !== undefined && (typeof node["x-enumFrom"] !== "string" || !node["x-enumFrom"])) {
    errors.push({ path: join(path, "x-enumFrom"), keyword: "x-enumFrom", message: "x-enumFrom must name a vault list" });
  }
  if (node["x-brainz-key"] !== undefined && typeof node["x-brainz-key"] !== "boolean") {
    errors.push({ path: join(path, "x-brainz-key"), keyword: "x-brainz-key", message: "x-brainz-key must be a boolean" });
  }
  if (node.items !== undefined) checkNode(node.items, join(path, "items"), depth + 1, errors, opts);
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) {
      errors.push({ path: join(path, "properties"), keyword: "properties", message: "properties must be an object" });
    } else {
      for (const [k, sub] of Object.entries(node.properties)) {
        checkNode(sub, join(join(path, "properties"), k), depth + 1, errors, opts);
      }
    }
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || !node.required.every((r) => typeof r === "string")) {
      errors.push({ path: join(path, "required"), keyword: "required", message: "required must be an array of property names" });
    }
  }
  const ap = node.additionalProperties;
  if (ap !== undefined && typeof ap !== "boolean") {
    checkNode(ap, join(path, "additionalProperties"), depth + 1, errors, opts);
  }
}

/**
 * Parse a stored/submitted schema into a {@link TypeSchema} with the given
 * version, or throw with the joined errors. `null`/`undefined` → null (the
 * type is schemaless).
 */
export function normalizeTypeSchema(input: unknown, version: number, opts: SchemaCheckOptions = {}): TypeSchema | null {
  if (input === null || input === undefined) return null;
  const errors = validateTypeSchema(input, opts);
  if (errors.length > 0) {
    throw new TypeSchemaError(`invalid type schema: ${formatFieldErrors(errors)}`, errors);
  }
  const s = input as TypeSchemaInput;
  const fields: FieldSchema = { ...s.fields, type: "object" };
  return { version, fields, ...(s.body ? { body: s.body } : {}) };
}

/**
 * A refused write or schema, as the servers report it (contracts
 * `fieldsRefusalSchema`): MCP `isError` text `Error: <error>` + this as JSON,
 * REST 422 with it as the body.
 */
export type FieldsRefusal = {
  error: string;
  fieldErrors: FieldError[];
  /** The concept type whose schema refused the write (absent for an invalid schema). */
  type?: string;
  schemaVersion?: number;
  /** The schema the write must satisfy. */
  schema?: TypeSchema;
};

/** Thrown for an invalid schema definition or a concept that fails its type's schema. */
export class TypeSchemaError extends Error {
  readonly fieldErrors: FieldError[];
  readonly refusal: FieldsRefusal;
  constructor(message: string, fieldErrors: FieldError[], extra: Omit<FieldsRefusal, "error" | "fieldErrors"> = {}) {
    super(message);
    this.name = "TypeSchemaError";
    this.fieldErrors = fieldErrors;
    this.refusal = { error: message, fieldErrors, ...extra };
  }
}

/**
 * The write-path check: validate a concept's resulting `fields` and body
 * against its type's schema. Returns the refusal, or null when the write may
 * go ahead. `fields` is the resolved map (see {@link resolveFieldsInput}).
 */
export function conceptWriteRefusal(
  type: string,
  schema: TypeSchema | null | undefined,
  fields: unknown,
  body: string,
  ctx: FieldValidationContext = {},
): FieldsRefusal | null {
  const fieldErrors = validateConceptFields(schema, fields, body, ctx);
  if (fieldErrors.length === 0) return null;
  const error = schema
    ? `the ${JSON.stringify(type)} schema (v${schema.version}) refused this write: ${formatFieldErrors(fieldErrors)}`
    : `invalid fields: ${formatFieldErrors(fieldErrors)}`;
  return {
    error,
    fieldErrors,
    type,
    ...(schema ? { schemaVersion: schema.version, schema } : {}),
  };
}

/** {@link conceptWriteRefusal} that throws a {@link TypeSchemaError}; returns the fields to store. */
export function assertConceptWrite(
  type: string,
  schema: TypeSchema | null | undefined,
  fields: unknown,
  body: string,
  ctx: FieldValidationContext = {},
): ConceptFields {
  const refusal = conceptWriteRefusal(type, schema, fields, body, ctx);
  if (refusal) {
    const { error, fieldErrors, ...extra } = refusal;
    throw new TypeSchemaError(error, fieldErrors, extra);
  }
  return fields as ConceptFields;
}

// ---------------------------------------------------------------- values

/**
 * Validate a concept's typed `fields` and body against its type's schema.
 * A null schema accepts any JSON-object `fields` (schemaless types still store
 * typed values; they just aren't checked). Returns the errors (empty = valid).
 */
export function validateConceptFields(
  schema: TypeSchema | null | undefined,
  fields: unknown,
  body: string,
  ctx: FieldValidationContext = {},
): FieldError[] {
  const errors: FieldError[] = [];
  const given = fields ?? {};
  if (!isPlainObject(given)) {
    return [{ path: "fields", keyword: "type", message: "fields must be an object" }];
  }
  // The store's own request data (decision-request.ts guards it), not a field of the type.
  const { decisionRequest: _request, ...value } = given;
  let size = 0;
  try {
    size = JSON.stringify(value).length;
  } catch {
    return [{ path: "fields", keyword: "type", message: "fields must be JSON" }];
  }
  if (size > CONCEPT_FIELDS_MAX_BYTES) {
    // Refuse before checking values: the cap is what bounds the work of
    // per-value checks such as `pattern`.
    return [{ path: "fields", keyword: "maxLength", message: `fields is ${size} bytes; the cap is ${CONCEPT_FIELDS_MAX_BYTES}` }];
  }
  if (!schema) {
    checkJsonValue(value, "fields", 0, errors);
    return errors;
  }
  // One pattern step budget for the whole write, shared by every field.
  const budget: PatternBudget = { left: MAX_PATTERN_STEPS };
  checkValue(schema.fields, value, "fields", 0, ctx, errors, budget);
  const policy = schema.body;
  if (policy) {
    const text = body.trim();
    if (policy.policy === "forbidden" && text.length > 0) {
      errors.push({ path: "body", keyword: "body", message: "this type forbids a body; put the content in fields" });
    } else if (policy.policy === "capped" && text.length > policy.maxLength) {
      errors.push({
        path: "body",
        keyword: "maxLength",
        message: `the body is ${text.length} characters; this type caps it at ${policy.maxLength}`,
      });
    }
  }
  return errors;
}

/** Values in a schemaless map must still be plain JSON (no Dates, no functions), nested at most MAX_DEPTH. */
function checkJsonValue(v: unknown, path: string, depth: number, errors: FieldError[]): void {
  if (depth > MAX_DEPTH) {
    errors.push({ path, keyword: "maxDepth", message: `values nest at most ${MAX_DEPTH} levels` });
    return;
  }
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) errors.push({ path, keyword: "type", message: "numbers must be finite" });
    return;
  }
  if (Array.isArray(v)) {
    v.forEach((x, i) => checkJsonValue(x, join(path, i), depth + 1, errors));
    return;
  }
  if (isPlainObject(v)) {
    for (const [k, x] of Object.entries(v)) checkJsonValue(x, join(path, k), depth + 1, errors);
    return;
  }
  errors.push({ path, keyword: "type", message: "values must be JSON (string, number, boolean, null, array, object)" });
}

function typeOf(v: unknown): FieldSchemaType | "other" {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  if (typeof v === "string" || typeof v === "boolean") return typeof v as FieldSchemaType;
  if (isPlainObject(v)) return "object";
  return "other";
}

function typeMatches(want: FieldSchemaType, v: unknown): boolean {
  const got = typeOf(v);
  if (want === "number") return got === "number" || got === "integer";
  return got === want;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return (
    ka.length === kb.length &&
    ka.every((k) => Object.hasOwn(b as object, k) && jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

function checkFormat(format: FieldFormat, v: string): boolean {
  switch (format) {
    case "date": {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
      const d = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }
    case "date-time":
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v));
    case "uri":
      try {
        const u = new URL(v);
        return u.protocol.length > 1;
      } catch {
        return false;
      }
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  }
}

function describe(v: unknown): string {
  const t = typeOf(v);
  return t === "other" ? typeof v : t;
}

/** Matcher steps a write has left for its `pattern` checks (see `MAX_PATTERN_STEPS`). */
interface PatternBudget {
  left: number;
}

/** A stored pattern the matcher refuses: what is wrong, and what to do instead. */
function unsupportedPatternMessage(pattern: string, why: string): string {
  return `the type's schema pattern /${pattern}/ is not supported (${why}); edit the type's schema`;
}

function checkValue(
  schema: FieldSchema,
  v: unknown,
  path: string,
  depth: number,
  ctx: FieldValidationContext,
  errors: FieldError[],
  budget: PatternBudget,
): void {
  if (depth > MAX_DEPTH) {
    errors.push({ path, keyword: "maxDepth", message: `values nest at most ${MAX_DEPTH} levels` });
    return;
  }
  if (schema.type !== undefined) {
    const list = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!list.some((t) => typeMatches(t, v))) {
      errors.push({ path, keyword: "type", message: `expected ${list.join(" or ")}, got ${describe(v)}` });
      return;
    }
  } else {
    checkJsonValue(v, path, depth, errors);
  }
  if (schema.const !== undefined && !jsonEqual(schema.const, v)) {
    errors.push({ path, keyword: "const", message: `must be ${JSON.stringify(schema.const)}` });
  }
  if (schema.enum !== undefined && !schema.enum.some((e) => jsonEqual(e, v))) {
    errors.push({ path, keyword: "enum", message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}` });
  }
  const from = schema["x-enumFrom"];
  if (from !== undefined) {
    const allowed = ctx.enums?.[from];
    if (!allowed) {
      errors.push({ path, keyword: "x-enumFrom", message: `this vault has no "${from}" list to check against` });
    } else if (typeof v !== "string" || !allowed.includes(v)) {
      errors.push({ path, keyword: "x-enumFrom", message: `must be one of the vault's ${from}: ${allowed.join(", ")}` });
    }
  }
  if (typeof v === "string") {
    const len = [...v].length;
    if (schema.minLength !== undefined && len < schema.minLength) {
      errors.push({ path, keyword: "minLength", message: `must be at least ${schema.minLength} characters` });
    }
    if (schema.maxLength !== undefined && len > schema.maxLength) {
      errors.push({ path, keyword: "maxLength", message: `must be at most ${schema.maxLength} characters` });
    }
    if (schema.pattern !== undefined) {
      // Never RegExp.test: a stored pattern is untrusted and backtracking
      // regexes can take exponential time (ReDoS). safePattern runs in
      // time linear in the value (see safe-pattern.ts), and the write's step
      // budget caps the total.
      const compiled = safePattern(schema.pattern);
      if (compiled instanceof Error) {
        // A stored pattern from before safe matching (a lookaround, a
        // backreference, a program over a cap) fails closed, and says the
        // schema is what to fix.
        errors.push({ path, keyword: "pattern", message: unsupportedPatternMessage(schema.pattern, compiled.message) });
      } else {
        const run = compiled.measure(v, budget.left);
        budget.left = Math.max(0, budget.left - run.steps);
        if (run.exhausted) {
          // Too much work to finish: the answer is unknown, so fail closed.
          errors.push({
            path,
            keyword: "pattern",
            message: `too long to check against /${schema.pattern}/ (the checks of one write are capped at ${MAX_PATTERN_STEPS} matcher steps); shorten the value, or give the field a maxLength`,
          });
        } else if (!run.matched) errors.push({ path, keyword: "pattern", message: `must match /${schema.pattern}/` });
      }
    }
    if (schema.format !== undefined && !checkFormat(schema.format, v)) {
      errors.push({ path, keyword: "format", message: `must be a valid ${schema.format}` });
    }
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) errors.push({ path, keyword: "type", message: "numbers must be finite" });
    if (schema.minimum !== undefined && v < schema.minimum) {
      errors.push({ path, keyword: "minimum", message: `must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && v > schema.maximum) {
      errors.push({ path, keyword: "maximum", message: `must be <= ${schema.maximum}` });
    }
    if (schema.exclusiveMinimum !== undefined && v <= schema.exclusiveMinimum) {
      errors.push({ path, keyword: "exclusiveMinimum", message: `must be > ${schema.exclusiveMinimum}` });
    }
    if (schema.exclusiveMaximum !== undefined && v >= schema.exclusiveMaximum) {
      errors.push({ path, keyword: "exclusiveMaximum", message: `must be < ${schema.exclusiveMaximum}` });
    }
  }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) {
      errors.push({ path, keyword: "minItems", message: `must have at least ${schema.minItems} items` });
    }
    if (schema.maxItems !== undefined && v.length > schema.maxItems) {
      errors.push({ path, keyword: "maxItems", message: `must have at most ${schema.maxItems} items` });
    }
    if (schema.uniqueItems && v.some((x, i) => v.findIndex((y) => jsonEqual(x, y)) !== i)) {
      errors.push({ path, keyword: "uniqueItems", message: "items must be unique" });
    }
    if (schema.items) {
      const items = schema.items;
      v.forEach((x, i) => checkValue(items, x, join(path, i), depth + 1, ctx, errors, budget));
    }
  }
  if (isPlainObject(v)) {
    const props = schema.properties ?? {};
    for (const r of schema.required ?? []) {
      if (!Object.hasOwn(v, r) || v[r] === undefined) {
        errors.push({ path: join(path, r), keyword: "required", message: "is required" });
      }
    }
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      const sub = Object.hasOwn(props, k) ? props[k] : undefined;
      if (sub) {
        checkValue(sub, x, join(path, k), depth + 1, ctx, errors, budget);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: join(path, k), keyword: "additionalProperties", message: "is not a field of this type" });
      } else if (isPlainObject(schema.additionalProperties)) {
        checkValue(schema.additionalProperties, x, join(path, k), depth + 1, ctx, errors, budget);
      } else {
        checkJsonValue(x, join(path, k), depth + 1, errors);
      }
    }
  }
}

/** One line per error, for a refusal message: `fields.state: must be one of …; body: …`. */
export function formatFieldErrors(errors: readonly FieldError[]): string {
  return errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join("; ");
}

/**
 * Normalize a `fields` input for storage: undefined keeps the stored map,
 * null clears it, an object replaces it (keys with undefined values dropped).
 * A non-object is returned as-is so validation reports it.
 */
export function resolveFieldsInput(input: unknown, stored: ConceptFields | undefined): unknown {
  if (input === undefined) return stored ?? {};
  if (input === null) return {};
  if (!isPlainObject(input)) return input;
  const out: ConceptFields = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * The patterns in a stored schema that the matcher refuses: saved before a
 * check or cap existed, they fail every write that sets their field. Paths
 * point into the schema (`fields.properties.code.pattern`), as at save time.
 */
export function storedPatternErrors(schema: TypeSchema | null | undefined): FieldError[] {
  const errors: FieldError[] = [];
  const walk = (raw: unknown, path: string, depth: number): void => {
    if (!isPlainObject(raw) || depth > MAX_DEPTH) return;
    const node = raw as FieldSchema;
    if (typeof node.pattern === "string") {
      const compiled = safePattern(node.pattern);
      if (compiled instanceof Error) {
        errors.push({
          path: join(path, "pattern"),
          keyword: "pattern",
          message: `${unsupportedPatternMessage(node.pattern, compiled.message)}: every write that sets this field is refused until then`,
        });
      }
    }
    if (isPlainObject(node.properties)) {
      for (const [k, sub] of Object.entries(node.properties)) walk(sub, join(join(path, "properties"), k), depth + 1);
    }
    walk(node.items, join(path, "items"), depth + 1);
    walk(node.additionalProperties, join(path, "additionalProperties"), depth + 1);
  };
  if (schema) walk(schema.fields, "fields", 0);
  return errors;
}

/** A concept that fails its type's (current) schema, for the "existing violations" report. */
export interface SchemaViolation {
  id: string;
  title: string;
  errors: FieldError[];
}

/**
 * Check existing concepts of a type against its (new) schema. Violations are
 * reported, never "fixed": the concepts stay readable and keep their values;
 * their next upsert has to satisfy the schema. `schemaErrors` lists problems
 * of the stored schema itself (`storedPatternErrors`), present only when there
 * are some.
 */
export function findSchemaViolations(
  schema: TypeSchema | null,
  concepts: Iterable<{ id: string; title: string; fields?: ConceptFields; body: string }>,
  ctx: FieldValidationContext = {},
  limit = 200,
): { count: number; violations: SchemaViolation[]; schemaErrors?: FieldError[] } {
  let count = 0;
  const violations: SchemaViolation[] = [];
  if (!schema) return { count, violations };
  const schemaErrors = storedPatternErrors(schema);
  for (const c of concepts) {
    const errors = validateConceptFields(schema, c.fields ?? {}, c.body, ctx);
    if (errors.length === 0) continue;
    count++;
    if (violations.length < limit) violations.push({ id: c.id, title: c.title, errors });
  }
  return { count, violations, ...(schemaErrors.length > 0 ? { schemaErrors } : {}) };
}
