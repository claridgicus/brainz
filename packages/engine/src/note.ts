import matter from "gray-matter";
import { slugify } from "./slugify.js";
import { normalizeRefs } from "./workflow.js";
import type { ConceptMeta, ConceptStatus, ConceptType, TaskStatus } from "./types.js";

export const CONCEPT_TYPES: readonly ConceptType[] = [
  "concept",
  "domain",
  "feature",
  "story",
  "spec",
  "workflow",
  "task",
  "decision",
  "constraint",
  "pattern",
  "glossary",
  "iteration",
  "milestone",
  "epic",
];

const CONCEPT_STATUSES: readonly ConceptStatus[] = ["active", "draft", "deprecated"];

const TASK_STATUSES: readonly TaskStatus[] = ["open", "taken", "done"];

/** Concept metadata derivable from a note's markdown alone (no file path). */
export type NoteMeta = Omit<ConceptMeta, "filePath">;

export interface ParseNoteOptions {
  /**
   * Id used when frontmatter has no `id` — typically the filename without
   * extension. It is slugified; a frontmatter `id` is used as-is.
   */
  fallbackId: string;
}

export interface ParsedNote {
  meta: NoteMeta;
  /** Markdown body sans frontmatter (leading blank line stripped). */
  body: string;
  /** Wiki-link targets in the body, deduped, in order of first appearance. */
  wikiLinks: string[];
  /** Typed edges declared in frontmatter `relations:` (relation -> target ids). */
  relations: Record<string, string[]>;
  /** Raw frontmatter data (for callers that need unknown-key preservation). */
  frontmatter: Record<string, unknown>;
  /** Typed values from frontmatter `fields:` (SPEC.md "Typed concept schemas"); `{}` when none. */
  fields: Record<string, unknown>;
}

/**
 * Plain-JSON copy of a frontmatter `fields:` map. YAML may hand back Dates
 * for unquoted timestamps: a midnight-UTC Date becomes its `YYYY-MM-DD` day,
 * any other its ISO string, so typed values compare as the strings they were
 * written as. A non-map yields `{}`.
 */
export function parseFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const conv = (v: unknown): unknown => {
    if (v instanceof Date) {
      if (Number.isNaN(v.getTime())) return null;
      const iso = v.toISOString();
      return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
    }
    if (Array.isArray(v)) return v.map(conv);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = conv(x);
      return out;
    }
    return v;
  };
  return conv(value) as Record<string, unknown>;
}

function asIso(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

/**
 * Normalize a calendar-day value to `YYYY-MM-DD`: a YAML date (parsed to a
 * Date) or an ISO date/timestamp string is cut to its UTC day; anything else
 * is dropped (undefined).
 */
export function normalizeDay(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString().slice(0, 10);
  }
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return undefined;
  const d = new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

/** A story-point estimate: a finite number >= 0 (numeric strings accepted), else undefined. */
export function normalizeEstimate(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter((v) => v.length > 0);
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

/** A note whose opening fence names a language other than YAML (`---js`). */
export class FrontmatterLanguageError extends Error {
  constructor(language: string) {
    // Named only when it is a language: the line is the note's own text, which an error never quotes.
    const named = /^(js|javascript|json|coffee|coffeescript|cson|toml)$/i.test(language) ? `, not "${language}"` : "";
    super(`frontmatter must be YAML${named}: open it with a plain "---" line`);
    this.name = "FrontmatterLanguageError";
  }
}

/**
 * The text to hand gray-matter, once its opening fence is known to be YAML
 * (else throws {@link FrontmatterLanguageError}). gray-matter picks its parser
 * from that line, and its `---js` parser `eval`s the block, so no note may
 * reach `matter()` without this: a note is data from whoever wrote the vault
 * and must never run.
 */
function yamlOnly(markdown: string): string {
  const text = markdown.replace(/^\uFEFF/, ""); // gray-matter drops the BOM first
  if (!text.startsWith("---") || text[3] === "-") return markdown; // no frontmatter
  const language = text.slice(3).split(/\r?\n/, 1)[0].trim();
  if (!/^(ya?ml)?$/i.test(language)) throw new FrontmatterLanguageError(language);
  // gray-matter misreads a fence that ends the file (it drops its last character).
  return text.includes("\n") ? markdown : `${markdown}\n`;
}

/**
 * The one way a note is parsed. gray-matter caches a text before parsing it,
 * so broken YAML would throw the first time and then read as a note with no
 * frontmatter; any options object skips that cache. The error for broken YAML
 * says what is wrong and where, and quotes nothing from the note (js-yaml's
 * own carries the source lines): it reaches callers who may not read the file.
 */
function parseMatter(markdown: string) {
  const text = yamlOnly(markdown);
  try {
    return matter(text, {});
  } catch (err) {
    const { reason, mark } = err as { reason?: string; mark?: { line: number; column: number } };
    const at = mark ? ` at line ${mark.line + 1}, column ${mark.column + 1}` : "";
    // Some reasons end in a tag, alias or handle from the text.
    const why = (reason ?? "can't be parsed").replace(/(!<|"|characters:).*/s, "…");
    throw new Error(`broken YAML${at}: ${why}`);
  }
}

/** Whether a note may be parsed at all: false when its opening fence names a language other than YAML. */
export function hasYamlFrontmatter(markdown: string): boolean {
  try {
    yamlOnly(markdown);
    return true;
  } catch {
    return false;
  }
}

/** Parse a markdown note (frontmatter + body) into meta, body, wiki-links and typed relations. */
export function parseNote(markdown: string, opts: ParseNoteOptions): ParsedNote {
  const { data, content } = parseMatter(markdown);
  const fm = data as Record<string, unknown>;

  const rawId = typeof fm.id === "string" ? fm.id.trim() : "";
  const id = rawId || slugify(opts.fallbackId);

  const rawTitle = typeof fm.title === "string" ? fm.title.trim() : "";
  const title = rawTitle || id;

  const type: ConceptType = CONCEPT_TYPES.includes(fm.type as ConceptType)
    ? (fm.type as ConceptType)
    : "concept";
  const status: ConceptStatus = CONCEPT_STATUSES.includes(fm.status as ConceptStatus)
    ? (fm.status as ConceptStatus)
    : "active";

  const product =
    typeof fm.product === "string" && fm.product.trim() ? fm.product.trim() : undefined;

  const relations: Record<string, string[]> = {};
  if (fm.relations && typeof fm.relations === "object" && !Array.isArray(fm.relations)) {
    for (const [key, value] of Object.entries(fm.relations as Record<string, unknown>)) {
      const targets = asStringArray(value);
      if (targets.length > 0) relations[key] = targets;
    }
  }

  const body = content.replace(/^\r?\n/, "");

  const codeAreas = asStringArray(fm.code_areas);

  const taskStatus: TaskStatus | undefined = TASK_STATUSES.includes(fm.task_status as TaskStatus)
    ? (fm.task_status as TaskStatus)
    : undefined;
  const takenBy =
    typeof fm.taken_by === "string" && fm.taken_by.trim() ? fm.taken_by.trim() : undefined;
  const takenAt = asIso(fm.taken_at);
  const doneAt = asIso(fm.done_at);
  const startDate = normalizeDay(fm.start_date);
  const endDate = normalizeDay(fm.end_date);
  const estimate = normalizeEstimate(fm.estimate);
  // Workflow state (raw: hosts read it through effectiveTaskState) and refs.
  const state = typeof fm.state === "string" && fm.state.trim() ? fm.state.trim() : undefined;
  const refs = normalizeRefs(fm.refs);

  const meta: NoteMeta = {
    id,
    title,
    type,
    status,
    product,
    tags: asStringArray(fm.tags),
    ...(codeAreas.length > 0 ? { codeAreas } : {}),
    ...(taskStatus !== undefined ? { taskStatus } : {}),
    ...(takenBy !== undefined ? { takenBy } : {}),
    ...(takenAt !== undefined ? { takenAt } : {}),
    ...(doneAt !== undefined ? { doneAt } : {}),
    ...(startDate !== undefined ? { startDate } : {}),
    ...(endDate !== undefined ? { endDate } : {}),
    ...(estimate !== undefined ? { estimate } : {}),
    ...(type === "task" && state !== undefined ? { state } : {}),
    ...(type === "task" && refs !== undefined ? { refs } : {}),
    createdAt: asIso(fm.createdAt),
    updatedAt: asIso(fm.updatedAt),
  };

  return {
    meta,
    body,
    wikiLinks: extractWikiLinks(body),
    relations,
    frontmatter: fm,
    fields: parseFields(fm.fields),
  };
}

/**
 * Split a note into its frontmatter map (shallow copy) and raw content
 * (leading newline preserved) — for read-modify-write flows that must keep
 * unknown frontmatter keys and byte-identical bodies.
 *
 * Throws on frontmatter that isn't YAML (`---js`) or is broken, every time
 * (which `strict`, still accepted, once had to ask for).
 */
export function readFrontmatter(markdown: string, _opts?: { strict?: boolean }): {
  frontmatter: Record<string, unknown>;
  content: string;
} {
  const parsed = parseMatter(markdown);
  return { frontmatter: { ...(parsed.data as Record<string, unknown>) }, content: parsed.content };
}

/**
 * Serialize a note back to markdown: YAML frontmatter (unknown keys pass
 * through untouched) followed by the body.
 */
export function serializeNote(frontmatter: Record<string, unknown>, body: string): string {
  // Pass the body as a file object, never as a string: `matter.stringify`
  // re-parses a string argument as a whole note, so a body that itself starts
  // with `---` used to be eaten as a second frontmatter block.
  return matter.stringify({ content: body, data: {} } as unknown as string, frontmatter);
}

/**
 * Frontmatter keys in their canonical order. Keys not listed here follow,
 * sorted alphabetically.
 */
export const CANONICAL_KEY_ORDER: readonly string[] = [
  "id",
  "title",
  "type",
  "status",
  "product",
  "tags",
  "code_areas",
  "task_status",
  "state",
  "taken_by",
  "taken_at",
  "done_at",
  "start_date",
  "end_date",
  "estimate",
  "createdAt",
  "updatedAt",
  "relations",
  "lane",
  "refs",
  "fields",
];

const DAY_KEYS = new Set(["start_date", "end_date"]);

function canonicalValue(value: unknown): unknown {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.filter((v) => v !== undefined).map(canonicalValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalValue(v);
    }
    return out;
  }
  return value;
}

/** Frontmatter with canonical key order and values (see {@link canonicalNote}). */
export function canonicalFrontmatter(frontmatter: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(frontmatter).filter((k) => frontmatter[k] !== undefined);
  const known = CANONICAL_KEY_ORDER.filter((k) => keys.includes(k));
  const rest = keys.filter((k) => !CANONICAL_KEY_ORDER.includes(k)).sort();
  const out: Record<string, unknown> = {};
  for (const key of [...known, ...rest]) {
    const raw = frontmatter[key];
    out[key] =
      DAY_KEYS.has(key) && raw instanceof Date && !Number.isNaN(raw.getTime())
        ? raw.toISOString().slice(0, 10)
        : canonicalValue(raw);
  }
  return out;
}

/**
 * Serialize a note canonically, so the same node gives the same bytes (and
 * so the same git blob sha) wherever it is written: frontmatter keys in
 * {@link CANONICAL_KEY_ORDER} then the rest alphabetically, nested map keys
 * sorted, Dates as ISO strings (`start_date`/`end_date` as `YYYY-MM-DD`),
 * `undefined` dropped, LF line endings, one blank line between frontmatter
 * and body, leading blank lines of the body dropped and exactly one trailing
 * newline. `parseNote` of the output returns the body unchanged apart from
 * that whitespace normalization.
 */
export function canonicalNote(frontmatter: Record<string, unknown>, body: string): string {
  const text = body
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/\s+$/, "");
  const data = canonicalFrontmatter(frontmatter);
  if (Object.keys(data).length === 0) return text ? `${text}\n` : "";
  // `---\n<yaml>\n---\n` (serializeNote pads an empty body with a newline).
  const head = serializeNote(data, "").replace(/\n+$/, "\n");
  return text ? `${head}\n${text}\n` : head;
}

/**
 * Extract wiki-link targets ([[id]] and [[id|label]]) from a markdown body,
 * ignoring links inside fenced code blocks and inline code spans.
 * Returns unique ids in order of first appearance.
 */
export function extractWikiLinks(body: string): string[] {
  const cleaned = stripCode(body);
  const ids: string[] = [];
  const seen = new Set<string>();
  const re = /\[\[([^[\]|]+)(?:\|[^[\]]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const target = m[1].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      ids.push(target);
    }
  }
  return ids;
}

/** A line that opens or closes a fenced code block, as {@link extractWikiLinks} reads it. */
const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})/;

/** `text` with a line that starts a fence made literal: every fence character escaped. */
function literalFence(line: string): string {
  return line.replace(/`{3,}|~{3,}/, (run) => run.replace(/./g, "\\$&"));
}

/** `text` with every code fence in it made literal, so inserting it can't open or close a block of the note around it. */
export function escapeFences(text: string): string {
  return text.replace(/[^\r\n]+/g, (line) => (FENCE_LINE.test(line) ? literalFence(line) : line));
}

/** The line of a fence still open at the end, or -1. `strict` pairs fences as CommonMark renders them, else as {@link stripCode} does. */
function openFence(lines: readonly string[], strict: boolean): number {
  let open = -1;
  let mark = "";
  lines.forEach((line, i) => {
    const run = FENCE_LINE.exec(line)?.[1];
    if (run === undefined || (strict && !/^ {0,3}[`~]/.test(line))) return;
    const rest = line.trimStart().slice(run.length);
    if (open < 0) {
      if (strict && run[0] === "`" && rest.includes("`")) return; // inline code, not a fence
      open = i;
      mark = run;
    } else if (run[0] === mark[0] && (!strict || (run.length >= mark.length && rest.trim() === ""))) {
      open = -1;
    }
  });
  return open;
}

/**
 * `text` with each code fence it never closes made literal, so markdown that
 * follows it is not swallowed by the block. Closed blocks stay as they are.
 */
export function escapeOpenFences(text: string): string {
  const parts = text.split(/(\r\n?|\n)/); // lines at even indexes, their endings between
  const lines = parts.filter((_, i) => i % 2 === 0);
  for (;;) {
    const strict = openFence(lines, true);
    const open = strict >= 0 ? strict : openFence(lines, false);
    if (open < 0) break;
    lines[open] = literalFence(lines[open]!);
  }
  return parts.map((part, i) => (i % 2 === 0 ? lines[i / 2] : part)).join("");
}

/** Blank out fenced code blocks and inline code spans so links inside them are ignored. */
function stripCode(body: string): string {
  const lines = body.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  for (const line of lines) {
    const fence = line.match(FENCE_LINE);
    if (fence) {
      const char = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
      out.push("");
      continue;
    }
    if (inFence) {
      out.push("");
      continue;
    }
    // Remove inline code spans (single or multi-backtick delimited).
    out.push(line.replace(/(`+)[^`]*\1/g, " "));
  }
  return out.join("\n");
}
