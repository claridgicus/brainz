/**
 * Decision requests as SQL sees them (SPEC-CLOUD.md "Decision requests
 * (cloud)"): conditions over `concept.fields_json`, so a query can filter,
 * count and order requests without handing their fields to JS. They mirror
 * engine `parseDecisionRequest`, which still reads every row that is returned.
 */
import { DECISION_REQUEST_FIELD, DECISION_REQUEST_KIND } from "@brainz/engine";

const path = (key: string): string => `'$.${DECISION_REQUEST_FIELD}.${key}'`;
const typeOf = (key: string): string => `json_type(fields_json, ${path(key)})`;

/** A request's text value; NULL when it is absent, blank or not text. */
const textOf = (key: string): string =>
  `CASE WHEN ${typeOf(key)} = 'text' AND trim(json_extract(fields_json, ${path(key)}), char(9, 10, 11, 12, 13, 32)) <> '' THEN json_extract(fields_json, ${path(key)}) END`;

/** 1 when the concept is a decision request, else 0. CASE keeps the JSON functions off rows without one, and off mangled JSON. */
export const IS_REQUEST = `CASE
  WHEN type <> 'decision' OR coalesce(instr(fields_json, '"${DECISION_REQUEST_FIELD}"'), 0) = 0 THEN 0
  WHEN NOT json_valid(fields_json) THEN 0
  ELSE coalesce(json_extract(fields_json, ${path("kind")}) = '${DECISION_REQUEST_KIND}'
    AND ${typeOf("options")} = 'array' AND ${typeOf("blocks")} = 'array' AND ${typeOf("allowFreeText")} IN ('true', 'false')
    AND ${textOf("question")} IS NOT NULL AND ${textOf("askedBy")} IS NOT NULL AND ${textOf("askedAt")} IS NOT NULL, 0)
END`;

// Everything below is for rows where IS_REQUEST holds.

/** 1 when the request is answered, else 0. */
const IS_ANSWERED = `(${textOf("answer.at")} IS NOT NULL AND coalesce(${textOf("answer.option")}, ${textOf("answer.text")}) IS NOT NULL)`;

/** 1 for a pending request, else 0 (any concept row). */
export const IS_PENDING_REQUEST = `CASE WHEN ${IS_REQUEST} THEN NOT ${IS_ANSWERED} ELSE 0 END`;

/** Every request, with what the lists filter and order by; `fields_json` stays out. */
export const REQUESTS = `(SELECT id,
    ${IS_ANSWERED} AS answered,
    CASE WHEN ${IS_ANSWERED} THEN ${textOf("answer.at")} ELSE ${textOf("askedAt")} END AS at,
    ${textOf("askedBy")} AS asked_by, ${textOf("lane")} AS lane, ${textOf("key")} AS ask_key, ${textOf("question")} AS question
  FROM concept WHERE ${IS_REQUEST})`;

/** Pending requests oldest first, then answered ones newest first. */
export const REQUEST_ORDER = `answered, CASE WHEN answered THEN NULL ELSE at END, CASE WHEN answered THEN at END DESC,
  CASE WHEN answered THEN NULL ELSE id END, id DESC`;

/**
 * Rows of {@link REQUESTS} whose question may be the one bound to `?` (as
 * {@link squashedQuestion} gives it): every one that is, and few others, for
 * engine `isSameAsk` to decide. SQLite folds only ASCII case and spaces, so a
 * stored question with other characters is always a candidate.
 */
export const MAY_BE_SAME_QUESTION = `(lower(${[9, 10, 11, 12, 13, 32].reduce((e, c) => `replace(${e}, char(${c}), '')`, "question")}) = ?
  OR question GLOB '*[^' || char(1) || '-~]*')`;

export const squashedQuestion = (question: string): string => question.replace(/\s+/g, "").toLowerCase();
