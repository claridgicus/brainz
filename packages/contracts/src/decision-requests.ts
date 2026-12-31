/**
 * Decision request wire shapes (SPEC.md "Decision requests"): the
 * `ask_decision` / `get_decision` / `list_decisions` / `answer_decision`
 * tools and `/api/vaults/:id/decisions…`. Mirrors
 * engine's `DecisionRequestView` (drift-guarded below).
 */
import { z } from "zod";
import type { AnswerDecisionInput, AskDecisionInput, DecisionRequestView, ListDecisionsInput } from "@brainz/engine";
import { suggestedLinkSchema } from "./decisions.js";

/** What the stdio server and the CLI answer for every decision request command: only cloud vaults have them so far. */
export const localDecisionsUnsupported = (what: string): string =>
  `${what} is not supported on local vaults yet: decision requests need a cloud vault (see SPEC.md "Decision requests")`;

export const DECISION_URGENCY_NAMES = ["low", "normal", "high"] as const;
export const DECISION_REQUEST_STATE_NAMES = ["pending", "answered"] as const;

const label = (max: number) => z.string().trim().min(1).max(max);
const httpUrl = z
  .string()
  .max(1000)
  .url()
  // `<` and `>` would end the note's markdown link early.
  .regex(/^https?:\/\/[^\s<>]+$/i, "must be an http(s) URL");

const optionInput = z.object({
  id: label(60).describe("Short id the answer names, unique in this request, e.g. \"split\"."),
  label: label(200),
  detail: z.string().max(1000).optional().describe("What choosing it means."),
});
const contextInput = z.object({ label: label(200), url: httpUrl });

/** `ask_decision` MCP tool input. */
export const askDecisionInputSchema = z.object({
  question: label(4000).describe("The question to decide."),
  title: label(200).optional().describe("Short title for the note (default: the start of the question)."),
  details: z
    .string()
    .max(20000)
    .optional()
    .describe("Markdown background for whoever answers. [[wiki-links]] become graph edges."),
  options: z.array(optionInput).max(12).optional().describe("The choices, if there are set ones."),
  recommended: z.string().optional().describe("Id of the option you recommend."),
  allowFreeText: z
    .boolean()
    .optional()
    .describe("Whether the answer may be free text instead of an option (default true)."),
  key: label(200)
    .optional()
    .describe(
      "Your stable key for this question. Asking again with the same askedBy and key returns the existing request. Without a key, the question's text is the key.",
    ),
  askedBy: label(120)
    .optional()
    .describe("Label of who is asking, e.g. your agent name. Defaults to the connection's identity."),
  repo: label(200).optional().describe("Repository the question is about."),
  lane: label(200).optional().describe("Lane or branch that asked."),
  blocks: z.array(label(300)).max(50).optional().describe("Ids of the tasks waiting on the answer."),
  governs: z
    .array(label(300))
    .max(50)
    .optional()
    .describe("Ids of other concepts (a feature, epic or domain) the decision will apply to."),
  context: z.array(contextInput).max(10).optional().describe("Links to read before answering: a report, PR or diff."),
  urgency: z.enum(DECISION_URGENCY_NAMES).optional().describe("Default \"normal\"."),
});

export const decisionRequestSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    state: z.enum(DECISION_REQUEST_STATE_NAMES),
    question: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string(), detail: z.string().optional() }).strict()),
    recommended: z.string().optional(),
    allowFreeText: z.boolean(),
    key: z.string().optional(),
    askedBy: z.string(),
    askedAt: z.string(),
    repo: z.string().optional(),
    lane: z.string().optional(),
    /** Task ids waiting on the answer. */
    blocks: z.array(z.string()),
    context: z.array(z.object({ label: z.string(), url: z.string() }).strict()),
    urgency: z.enum(DECISION_URGENCY_NAMES),
    /** Present once answered: the chosen `option`'s id, or the free `text`. */
    answer: z
      .object({
        option: z.string().optional(),
        text: z.string().optional(),
        note: z.string().optional(),
        /** Who answered (an advisory label). */
        by: z.string(),
        at: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DecisionRequestWire = z.infer<typeof decisionRequestSchema>;

/** ask_decision, and POST .../decisions. */
export const askDecisionOutputSchema = z
  .object({
    decision: decisionRequestSchema,
    /** True when this asker had already asked it: nothing was written. */
    existing: z.boolean(),
    /** The link the orphan guard added when the ask named none. */
    autoLinked: z.object({ id: z.string(), relation: z.string() }).strict().optional(),
  })
  .strict();
export type AskDecisionOutput = z.infer<typeof askDecisionOutputSchema>;

/** `get_decision` MCP tool input. */
export const getDecisionInputSchema = z.object({ id: z.string().describe("Id of the decision request.") });

/** get_decision and GET .../decisions/:id. */
export const getDecisionOutputSchema = z
  .object({
    decision: decisionRequestSchema,
    /** The note's markdown: question, background, options and the answer. */
    body: z.string(),
  })
  .strict();
export type GetDecisionOutput = z.infer<typeof getDecisionOutputSchema>;

const listLimit = z.number().int().min(1).max(200);
/** Date.parse alone also takes "1" (2001) and Feb 31 (Mar 3). */
const isIsoTime = (v: string): boolean => {
  const day = /^\d{4}-\d{2}-\d{2}(?=T|$)/.exec(v)?.[0];
  if (day === undefined || Number.isNaN(Date.parse(v)) || Number.isNaN(Date.parse(day))) return false;
  return new Date(day).toISOString().startsWith(day);
};
const isoTime = z.string().refine(isIsoTime, "must be an ISO date or date-time");

/** `list_decisions` MCP tool input. */
export const listDecisionsInputSchema = z.object({
  state: z.enum(DECISION_REQUEST_STATE_NAMES).optional().describe("Only pending or only answered requests (default both)."),
  since: isoTime
    .optional()
    .describe("ISO time: only requests asked (pending) or answered (answered) after it."),
  askedBy: z.string().optional().describe("Only requests by this asker."),
  lane: z.string().optional().describe("Only requests from this lane."),
  limit: listLimit.optional().describe("Most requests to return (1-200, default 50)."),
});

/** GET .../decisions query. */
export const listDecisionsQuerySchema = listDecisionsInputSchema.extend({
  limit: z.coerce.number().pipe(listLimit).optional(),
});

/** list_decisions, and GET .../decisions. */
export const listDecisionsOutputSchema = z
  .object({
    /** How many match before `limit`. */
    total: z.number().int(),
    /** Pending oldest first, then answered newest first. */
    decisions: z.array(decisionRequestSchema),
  })
  .strict();
export type ListDecisionsOutput = z.infer<typeof listDecisionsOutputSchema>;

const answerFields = {
  option: z.string().min(1).optional().describe("Id of the chosen option. Give this or `text`, not both."),
  text: z.string().min(1).max(4000).optional().describe("A free-text answer, if the request allows one."),
  note: z.string().max(2000).optional().describe("A comment on the answer."),
  by: label(120)
    .optional()
    .describe("Label of who is answering. Defaults to the connection's identity."),
};

/** `answer_decision` MCP tool input. */
export const answerDecisionInputSchema = z.object({
  id: z.string().describe("Id of the decision request."),
  ...answerFields,
});

/** POST .../decisions/:id/answer body. */
export const answerDecisionBodySchema = z.object(answerFields).strict();

/** answer_decision, and POST .../decisions/:id/answer. */
export const answerDecisionOutputSchema = z.object({ decision: decisionRequestSchema }).strict();
export type AnswerDecisionOutput = z.infer<typeof answerDecisionOutputSchema>;

/**
 * A refused ask or answer: the MCP `isError` text is `Error: <error>`
 * followed by this object as JSON; REST answers 400 / 404 / 409 with it.
 * `already_answered` carries the standing decision, `unlinked` (the orphan
 * guard) the links it suggests; `conflict` means try again.
 */
export const decisionRefusalSchema = z
  .object({
    error: z.string(),
    code: z.enum(["invalid", "not_found", "already_answered", "unlinked", "conflict"]),
    decision: decisionRequestSchema.optional(),
    suggestions: z.array(suggestedLinkSchema).optional(),
  })
  .strict();

// Compile-time drift guards against the engine types.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type _ViewInSync = Expect<MutuallyAssignable<DecisionRequestWire, DecisionRequestView>>;
type _AskInSync = Expect<MutuallyAssignable<z.output<typeof askDecisionInputSchema>, AskDecisionInput>>;
type _AnswerInSync = Expect<MutuallyAssignable<z.output<typeof answerDecisionInputSchema>, AnswerDecisionInput>>;
type _ListInSync = Expect<MutuallyAssignable<z.output<typeof listDecisionsInputSchema>, ListDecisionsInput>>;
