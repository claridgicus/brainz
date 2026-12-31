/**
 * Decision requests (SPEC.md "Decision requests"): an agent asks, a person
 * answers, and the answer becomes an ordinary active decision.
 *
 * A request is a `decision` concept whose typed `fields` carry the reserved
 * key {@link DECISION_REQUEST_FIELD}. While it has no answer it is *pending*:
 * status `draft`, and decision flow ignores it (it decides nothing yet).
 * Answering writes `answer`, makes the status `active`, and from then on it is
 * a decision like any other. No storage of its own: both stores keep it in the
 * note's `fields`.
 *
 * The stored value carries {@link DECISION_REQUEST_KIND}, and only that marker
 * makes it a request. Only ask_decision and answer_decision write it
 * ({@link requestFields}); every other write keeps the stored value and can't
 * bring the marker ({@link guardRequestFields}), so an edit can't drop a
 * question or forge an answer.
 *
 * Pure and Workers-safe: no clock reads, no fs, no node-only APIs.
 */
import { escapeFences, escapeOpenFences, extractWikiLinks } from "./note.js";
import type { LinkSuggestion } from "./orphans.js";
import { slugify } from "./slugify.js";
import type { TaskFeedEvent } from "./task-feed.js";
import { TypeSchemaError } from "./type-schema.js";

/** The reserved key in a decision's typed `fields`. */
export const DECISION_REQUEST_FIELD = "decisionRequest";

/** The reserved `kind` of a stored request. A value without it is the vault's own, whatever its shape. */
export const DECISION_REQUEST_KIND = "brainz:decision-request";

/** The type decision flow sees for a pending request: neither a decision nor a scope. */
export const PENDING_DECISION_TYPE = "decision_request";

export const DECISION_URGENCIES = ["low", "normal", "high"] as const;
export type DecisionUrgency = (typeof DECISION_URGENCIES)[number];

export const DECISION_REQUEST_STATES = ["pending", "answered"] as const;
export type DecisionRequestState = (typeof DECISION_REQUEST_STATES)[number];

export const DECISION_LIST_DEFAULT_LIMIT = 50;
export const DECISION_LIST_MAX_LIMIT = 200;

export interface DecisionOption {
  id: string;
  label: string;
  detail?: string;
}

/** A report, PR or diff to read before answering. */
export interface DecisionContextLink {
  label: string;
  url: string;
}

export interface DecisionAnswer {
  /** The chosen option's id (absent for a free-text answer). */
  option?: string;
  /** The free-text answer (absent when an option was chosen). */
  text?: string;
  /** A comment on the answer. */
  note?: string;
  /** Who answered: an advisory label, like a transition's `by`. */
  by: string;
  at: string;
}

/** The stored request (`fields.decisionRequest`). */
export interface DecisionRequest {
  question: string;
  options: DecisionOption[];
  /** The option the asker recommends. */
  recommended?: string;
  allowFreeText: boolean;
  /** The asker's own key for the question; without one the question's text is the key. */
  key?: string;
  askedBy: string;
  askedAt: string;
  repo?: string;
  lane?: string;
  /** Task ids waiting on the answer. */
  blocks: string[];
  context: DecisionContextLink[];
  urgency: DecisionUrgency;
  answer?: DecisionAnswer;
}

/** A request as the tools, REST and CLI return it. */
export interface DecisionRequestView extends DecisionRequest {
  id: string;
  title: string;
  state: DecisionRequestState;
}

export interface AskDecisionInput {
  question: string;
  title?: string;
  /** Markdown background, kept in the note's body only. */
  details?: string;
  options?: DecisionOption[];
  recommended?: string;
  allowFreeText?: boolean;
  key?: string;
  askedBy?: string;
  repo?: string;
  lane?: string;
  blocks?: string[];
  /** Other concepts (feature, epic, domain) the decision will govern. */
  governs?: string[];
  context?: DecisionContextLink[];
  urgency?: DecisionUrgency;
}

export interface AnswerDecisionInput {
  id: string;
  option?: string;
  text?: string;
  note?: string;
  by?: string;
}

export interface ListDecisionsInput {
  state?: DecisionRequestState;
  /** ISO time: asked (pending) or answered (answered) after it. */
  since?: string;
  askedBy?: string;
  lane?: string;
  limit?: number;
}

export interface ListDecisionsResult {
  /** How many match before `limit`. */
  total: number;
  decisions: DecisionRequestView[];
}

/**
 * `unlinked`: the orphan guard found nothing to link the request to;
 * `conflict`: another write kept getting in the way, so retry.
 */
export type DecisionRequestErrorCode = "invalid" | "not_found" | "already_answered" | "unlinked" | "conflict";

/** A refused ask or answer: with the standing `decision` when already answered, link `suggestions` when unlinked. */
export class DecisionRequestError extends Error {
  readonly code: DecisionRequestErrorCode;
  readonly decision?: DecisionRequestView;
  readonly suggestions?: LinkSuggestion[];
  constructor(
    code: DecisionRequestErrorCode,
    message: string,
    { decision, suggestions }: { decision?: DecisionRequestView; suggestions?: LinkSuggestion[] } = {},
  ) {
    super(message);
    this.name = "DecisionRequestError";
    this.code = code;
    if (decision) this.decision = decision;
    if (suggestions) this.suggestions = suggestions;
  }
  /** The refusal as the servers report it (contracts `decisionRefusalSchema`). */
  get refusal(): {
    error: string;
    code: DecisionRequestErrorCode;
    decision?: DecisionRequestView;
    suggestions?: LinkSuggestion[];
  } {
    return {
      error: this.message,
      code: this.code,
      ...(this.decision ? { decision: this.decision } : {}),
      ...(this.suggestions ? { suggestions: this.suggestions } : {}),
    };
  }
}

// ----------------------------------------------------------------- reading

function isMap(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown): string | undefined {
  // A hand-edited note's unquoted timestamp reads back as a Date.
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function parseAnswer(v: unknown): DecisionAnswer | undefined {
  if (!isMap(v)) return undefined;
  const at = text(v.at);
  const option = text(v.option);
  const free = text(v.text);
  if (at === undefined || (option === undefined && free === undefined)) return undefined;
  const note = text(v.note);
  return {
    ...(option !== undefined ? { option } : {}),
    ...(free !== undefined ? { text: free } : {}),
    ...(note !== undefined ? { note } : {}),
    by: text(v.by) ?? "unknown",
    at,
  };
}

/** Whether these typed fields carry the reserved marker. */
function isMarked(fields: unknown): boolean {
  const v = isMap(fields) ? fields[DECISION_REQUEST_FIELD] : undefined;
  return isMap(v) && v.kind === DECISION_REQUEST_KIND;
}

/** A request as a concept's typed fields store it: with the reserved marker. For ask_decision and answer_decision only. */
export function requestFields(request: DecisionRequest): Record<typeof DECISION_REQUEST_FIELD, Record<string, unknown>> {
  return { [DECISION_REQUEST_FIELD]: { kind: DECISION_REQUEST_KIND, ...request } };
}

/** The request in a concept's typed fields, or null when there is none (or it is mangled beyond use). */
export function parseDecisionRequest(fields: unknown): DecisionRequest | null {
  const v = isMap(fields) ? fields[DECISION_REQUEST_FIELD] : undefined;
  if (!isMap(v) || !isMarked(fields)) return null;
  if (!Array.isArray(v.options) || !Array.isArray(v.blocks) || typeof v.allowFreeText !== "boolean") return null;
  const question = text(v.question);
  const askedBy = text(v.askedBy);
  const askedAt = text(v.askedAt);
  if (question === undefined || askedBy === undefined || askedAt === undefined) return null;
  const options = v.options.flatMap((o): DecisionOption[] => {
    const id = isMap(o) ? text(o.id) : undefined;
    const label = isMap(o) ? text(o.label) : undefined;
    if (id === undefined || label === undefined) return [];
    const detail = text((o as Record<string, unknown>).detail);
    return [{ id, label, ...(detail !== undefined ? { detail } : {}) }];
  });
  const context = (Array.isArray(v.context) ? v.context : []).flatMap((c): DecisionContextLink[] => {
    const label = isMap(c) ? text(c.label) : undefined;
    const url = isMap(c) ? text(c.url) : undefined;
    return label !== undefined && url !== undefined ? [{ label, url }] : [];
  });
  const recommended = text(v.recommended);
  const key = text(v.key);
  const repo = text(v.repo);
  const lane = text(v.lane);
  const answer = parseAnswer(v.answer);
  return {
    question,
    options,
    ...(recommended !== undefined ? { recommended } : {}),
    allowFreeText: v.allowFreeText,
    ...(key !== undefined ? { key } : {}),
    askedBy,
    askedAt,
    ...(repo !== undefined ? { repo } : {}),
    ...(lane !== undefined ? { lane } : {}),
    blocks: v.blocks.filter((b): b is string => typeof b === "string" && b !== ""),
    context,
    urgency: DECISION_URGENCIES.includes(v.urgency as DecisionUrgency) ? (v.urgency as DecisionUrgency) : "normal",
    ...(answer ? { answer } : {}),
  };
}

/** A concept's request from its type and stored fields (a map, or the JSON column as is). */
export function decisionRequestOf(type: string | undefined, fields: unknown): DecisionRequest | null {
  if (type !== "decision" || !fields) return null;
  if (typeof fields !== "string") return parseDecisionRequest(fields);
  // Most decisions carry no request: skip the parse for them.
  if (!fields.includes(`"${DECISION_REQUEST_FIELD}"`)) return null;
  try {
    return parseDecisionRequest(JSON.parse(fields));
  } catch {
    return null;
  }
}

/** The type decision flow reads: {@link PENDING_DECISION_TYPE} for a pending request, else the concept's own. */
export function decisionFlowType(type: string, fields: unknown): string {
  const request = decisionRequestOf(type, fields);
  return request && !request.answer ? PENDING_DECISION_TYPE : type;
}

export function decisionRequestView(c: { id: string; title: string }, request: DecisionRequest): DecisionRequestView {
  return { id: c.id, title: c.title, state: request.answer ? "answered" : "pending", ...request };
}

/** The view of a stored concept; throws `not_found` when it isn't a decision request. */
export function requireDecisionRequest(
  id: string,
  c: { id: string; title: string; type: string; fields?: unknown } | null,
): DecisionRequestView {
  if (!c) throw new DecisionRequestError("not_found", `no decision request with id "${id}"`);
  const request = decisionRequestOf(c.type, c.fields);
  if (!request) throw new DecisionRequestError("not_found", `concept "${id}" is not a decision request`);
  return decisionRequestView(c, request);
}

// ----------------------------------------------------------------- guarding

function reserved(path: string, message: string): TypeSchemaError {
  return new TypeSchemaError(`${path}: ${message}`, [{ path, keyword: "reserved", message }]);
}

/**
 * The `fields` input of an ordinary write, `from` one type (undefined: a new
 * concept) `to` another, with the stored request kept: absent input stays
 * absent, and null or a map without the key keeps the request. Changing the
 * request, forging one, or retyping a request (which would publish its open
 * question, or lose it for its asker) throws a {@link TypeSchemaError}, and so
 * does the marker on any other concept. A field of that name without the marker
 * is the vault's own and passes through.
 */
export function guardRequestFields(input: unknown, stored: unknown, from: string | undefined, to: string): unknown {
  const path = `fields.${DECISION_REQUEST_FIELD}`;
  const forged = () => reserved(path, "is written by ask_decision and answer_decision only");
  const held = decisionRequestOf(from, stored);
  if (!held) {
    if (isMarked(input === undefined ? stored : input)) throw forged();
    return input;
  }
  if (to !== "decision") throw reserved("type", "a decision request stays a decision");
  if (input === undefined) return undefined;
  if (input !== null && !isMap(input)) return input; // validation reports it
  // Compared as parsed: a caller echoing what it read back changes nothing.
  if (
    input?.[DECISION_REQUEST_FIELD] !== undefined &&
    JSON.stringify(parseDecisionRequest(input)) !== JSON.stringify(held)
  ) {
    throw forged();
  }
  return { ...input, [DECISION_REQUEST_FIELD]: (stored as Record<string, unknown>)[DECISION_REQUEST_FIELD] };
}

/** A concept's typed fields as its type's schema checks them: without the request, which is the store's own. */
export function withoutRequest<T>(type: string, fields: T): T {
  if (!isMap(fields) || !decisionRequestOf(type, fields)) return fields;
  const { [DECISION_REQUEST_FIELD]: _request, ...own } = fields as Record<string, unknown>;
  return own as T;
}

// ------------------------------------------------------------------- asking

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function trimmed(s: string | undefined): string | undefined {
  return s?.trim() || undefined;
}

/** What makes two asks by one asker the same question: the key, else the question's normalized text. */
function questionKey(r: { key?: string; question: string }): string {
  return r.key !== undefined ? `k:${r.key.trim()}` : `q:${r.question.replace(/\s+/g, " ").trim().toLowerCase()}`;
}

/** What tells one ask from another. */
export type DecisionAskIdentity = Pick<DecisionRequest, "askedBy" | "key" | "question">;

/** Whether `stored` is the request an ask with `planned` repeats. */
export function isSameAsk(stored: DecisionAskIdentity, planned: DecisionAskIdentity): boolean {
  return stored.askedBy === planned.askedBy && questionKey(stored) === questionKey(planned);
}

/** Everything ask_decision writes. */
export interface DecisionAskPlan {
  /** Ends in the ask's nonce, so no id is ever used for two requests. */
  id: string;
  title: string;
  body: string;
  request: DecisionRequest;
  relations: Record<string, string[]>;
}

/** http(s) only; `<` and `>` would end the note's markdown link early (contracts askDecisionInputSchema has the same rule). */
const CONTEXT_URL_RE = /^https?:\/\/[^\s<>]+$/i;

const PENDING_SECTION = "## Answer\n\n_Pending._";

function askBody(request: DecisionRequest, details: string | undefined): string {
  const parts = [request.question];
  if (details) parts.push(details);
  if (request.options.length > 0) {
    const lines = request.options.map((o) => {
      const mark = o.id === request.recommended ? ", recommended" : "";
      return `- **${oneLine(o.label, 500)}** (\`${o.id}\`${mark})${o.detail ? `: ${oneLine(o.detail, 4000)}` : ""}`;
    });
    parts.push(`## Options\n\n${lines.join("\n")}`);
  }
  if (request.context.length > 0) {
    const lines = request.context.map((c) => `- [${oneLine(c.label, 500).replace(/[[\]]/g, "")}](<${c.url}>)`);
    parts.push(`## Context\n\n${lines.join("\n")}`);
  }
  parts.push(PENDING_SECTION);
  return `${parts.join("\n\n")}\n`;
}

/**
 * Check an ask and lay out the concept it makes. Throws {@link DecisionRequestError} `invalid`.
 * `nonce` (lowercase alphanumerics) must be fresh and random for every ask: it
 * ends the id, and an answer names its request by id alone, so an answer to a
 * deleted request can never reach a later one.
 */
export function planDecisionAsk(input: AskDecisionInput, askedBy: string, now: string, nonce: string): DecisionAskPlan {
  const invalid = (message: string): never => {
    throw new DecisionRequestError("invalid", message);
  };
  const question = trimmed(input.question) ?? invalid("ask_decision requires a non-empty `question`");
  const options = (input.options ?? []).map((o): DecisionOption => {
    const detail = trimmed(o.detail);
    return {
      id: trimmed(o.id) ?? invalid("every option needs an `id`"),
      label: trimmed(o.label) ?? invalid("every option needs a `label`"),
      ...(detail ? { detail } : {}),
    };
  });
  if (new Set(options.map((o) => o.id)).size !== options.length) invalid("option ids must be unique");
  const allowFreeText = input.allowFreeText ?? true;
  if (options.length === 0 && !allowFreeText) invalid("a request without options must allow free text");
  const recommended = trimmed(input.recommended);
  if (recommended !== undefined && !options.some((o) => o.id === recommended)) {
    invalid(`recommended "${recommended}" is not one of the options`);
  }
  const blocks = [...new Set((input.blocks ?? []).map((b) => b.trim()).filter(Boolean))];
  const governs = [...new Set([...blocks, ...(input.governs ?? []).map((g) => g.trim()).filter(Boolean)])];
  const key = trimmed(input.key);
  const repo = trimmed(input.repo);
  const lane = trimmed(input.lane);
  const request: DecisionRequest = {
    question,
    options,
    ...(recommended !== undefined ? { recommended } : {}),
    allowFreeText,
    ...(key !== undefined ? { key } : {}),
    askedBy: askedBy.trim(),
    askedAt: now,
    ...(repo !== undefined ? { repo } : {}),
    ...(lane !== undefined ? { lane } : {}),
    blocks,
    context: (input.context ?? []).map((c) => {
      const url = c.url.trim();
      if (!CONTEXT_URL_RE.test(url)) invalid(`context url ${JSON.stringify(url)} must be an http(s) URL`);
      return { label: trimmed(c.label) ?? invalid("every context link needs a `label`"), url };
    }),
    urgency: input.urgency ?? "normal",
  };
  const title = oneLine(trimmed(input.title) ?? question, 120);
  const slug = slugify(title).slice(0, 80).replace(/-+$/, "");
  return {
    id: `${slug.startsWith("decision-") ? slug : `decision-${slug || "request"}`}-${nonce}`,
    title,
    body: askBody(request, trimmed(input.details)),
    request,
    relations: governs.length > 0 ? { governs } : {},
  };
}

/** Every id an ask names must exist, and `blocks` must name tasks. Throws `invalid`. */
export function checkAskTargets(plan: DecisionAskPlan, typeOf: (id: string) => string | undefined): void {
  const unknown = (plan.relations.governs ?? []).filter((id) => typeOf(id) === undefined);
  if (unknown.length > 0) {
    throw new DecisionRequestError("invalid", `unknown concept${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
  }
  const notTasks = plan.request.blocks.filter((id) => typeOf(id) !== "task");
  if (notTasks.length > 0) {
    throw new DecisionRequestError("invalid", `\`blocks\` takes task ids; not a task: ${notTasks.join(", ")} (use \`governs\`)`);
  }
}

// ---------------------------------------------------------------- answering

/** What an answer changes on the stored concept. */
export interface DecisionAnswerPlan {
  title: string;
  body: string;
  request: DecisionRequest;
}

/** `contain` makes the answerer's markdown safe to stand above the rest of the note. */
function answerSection(request: DecisionRequest, answer: DecisionAnswer, contain: (text: string) => string): string {
  const option = request.options.find((o) => o.id === answer.option);
  const said = option ? `**${oneLine(option.label, 500)}** (\`${option.id}\`)` : contain(answer.text ?? "");
  const lines = [said, ...(answer.note ? [contain(answer.note)] : []), `Answered by ${oneLine(answer.by, 200)}, ${answer.at.slice(0, 10)}.`];
  return `## Answer\n\n${lines.join("\n\n")}`;
}

/** The body with the answer where the pending section stood (the rest untouched), or at the end when an edit removed that. */
function withSection(body: string, section: string): string {
  const pending = [...body.matchAll(/## Answer(\r?\n)\r?\n_Pending\._/g)].at(-1);
  if (!pending) return body.trim() ? `${body.trimEnd()}\n\n${section}\n` : `${section}\n`;
  const text = section.replace(/\n/g, pending[1]!);
  return body.slice(0, pending.index) + text + body.slice(pending.index + pending[0].length);
}

/**
 * The body with the answer in it. A code fence the answer leaves open is
 * escaped, so it can't swallow what follows. Should a link of the note still be
 * lost (the section itself stands inside a code block), every fence in the answer is.
 */
function answeredBody(body: string, request: DecisionRequest, answer: DecisionAnswer): string {
  const next = withSection(body, answerSection(request, answer, escapeOpenFences));
  const links = new Set(extractWikiLinks(next));
  if (extractWikiLinks(body).every((id) => links.has(id))) return next;
  return withSection(body, answerSection(request, answer, escapeFences));
}

/**
 * Check an answer against the stored request and lay out the decision it
 * makes. Null when the same answer is already recorded (a retry writes
 * nothing); a different one throws `already_answered`.
 */
export function planDecisionAnswer(
  current: { id: string; title: string; body: string; request: DecisionRequest },
  input: AnswerDecisionInput,
  by: string,
  now: string,
): DecisionAnswerPlan | null {
  const { request } = current;
  const optionId = trimmed(input.option);
  const free = trimmed(input.text);
  const note = trimmed(input.note);
  if ((optionId === undefined) === (free === undefined)) {
    throw new DecisionRequestError("invalid", "answer with either `option` or `text` (a comment goes in `note`)");
  }
  if (request.answer) {
    if (request.answer.option === optionId && request.answer.text === free) return null;
    throw new DecisionRequestError(
      "already_answered",
      `"${current.id}" was already answered by ${request.answer.by}; to change it, record a decision that supersedes it`,
      { decision: decisionRequestView(current, request) },
    );
  }
  const option = request.options.find((o) => o.id === optionId);
  if (optionId !== undefined && !option) {
    const known = request.options.map((o) => o.id).join(", ") || "none";
    throw new DecisionRequestError("invalid", `"${optionId}" is not an option of "${current.id}" (options: ${known})`);
  }
  if (free !== undefined && !request.allowFreeText) {
    throw new DecisionRequestError("invalid", `"${current.id}" takes one of its options, not free text`);
  }
  const answer: DecisionAnswer = {
    ...(optionId !== undefined ? { option: optionId } : {}),
    ...(free !== undefined ? { text: free } : {}),
    ...(note !== undefined ? { note } : {}),
    by: by.trim(),
    at: now,
  };
  return {
    // Briefings list a decision by its title alone, so the title says what was decided.
    title: `${current.title} → ${oneLine(option?.label ?? free!, 80)}`,
    body: answeredBody(current.body, request, answer),
    request: { ...request, answer },
  };
}

/**
 * The `decision_answered` feed events of a write that answered a request: one
 * per task it blocks, or one on the request's own id when it blocks none.
 */
export function decisionAnsweredEvents(
  id: string,
  before: DecisionRequest | null,
  after: DecisionRequest | null,
  at: string,
  actor?: string,
): TaskFeedEvent[] {
  if (!before || before.answer || !after?.answer) return [];
  const { option, text: free, note, by } = after.answer;
  return (after.blocks.length > 0 ? after.blocks : [id]).map((task) => ({
    at,
    task,
    kind: "decision_answered" as const,
    concept: id,
    by,
    askedBy: after.askedBy,
    ...(option !== undefined ? { option } : {}),
    ...(free !== undefined ? { text: free } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(actor ? { actor } : {}),
  }));
}

// ------------------------------------------------------------------ listing

/** Date.parse alone also takes "1" (2001) and Feb 31 (Mar 3). Contracts listDecisionsInputSchema has the same rule. */
function isIsoTime(v: string): boolean {
  const day = /^\d{4}-\d{2}-\d{2}(?=T|$)/.exec(v)?.[0];
  if (day === undefined || Number.isNaN(Date.parse(v)) || Number.isNaN(Date.parse(day))) return false;
  return new Date(day).toISOString().startsWith(day);
}

/** The filter with its `since` in the stored form (UTC, so times compare as text) and its limit in range. Throws `invalid`. */
export function normalizeDecisionFilter(filter: ListDecisionsInput): ListDecisionsInput & { limit: number } {
  if (filter.since !== undefined && !isIsoTime(filter.since)) {
    throw new DecisionRequestError("invalid", "`since` must be an ISO date or date-time");
  }
  return {
    ...filter,
    ...(filter.since !== undefined ? { since: new Date(filter.since).toISOString() } : {}),
    limit: Math.min(DECISION_LIST_MAX_LIMIT, Math.max(1, Math.floor(filter.limit ?? DECISION_LIST_DEFAULT_LIMIT))),
  };
}
