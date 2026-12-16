/**
 * The orphan guard (SPEC.md "Orphan guard"): the brain should have no
 * unconnected nodes. This module holds what every surface shares:
 *
 * - {@link findOrphans}: which concepts have no edge to or from another
 *   existing concept (relations and wiki-links). Done tasks are exempt
 *   (they're hidden by default and need no home).
 * - {@link scoreLink} / {@link rankLinkSuggestions}: how well a candidate
 *   concept fits as a link target for a subject, with the relation the link
 *   would use (`part_of` a domain or epic, `realizes` a feature or story,
 *   `governed_by` a spec; `related_to` anything else).
 * - {@link pickAutoLink}: the one suggestion clear enough to link without
 *   asking (high score AND well ahead of the next one).
 * - {@link planOrphanAttach}: the batch version the dream "attach orphans"
 *   phase and the one-off backfill (`brainz orphans --attach`) run.
 *
 * Pure TypeScript: no fs/sqlite/node-only APIs (Workers-compatible).
 */
import { extractWikiLinks } from "./note.js";
import type { TaskStatus } from "./types.js";

// ----------------------------------------------------------------- settings

/** Auto-link and suggestion thresholds (also part of the per-vault task-guard settings). */
export interface LinkSuggestSettings {
  /** Auto-link the top suggestion when its score is at/above this… */
  autoLinkThreshold: number;
  /** …and it leads the runner-up by at least this much. */
  autoLinkMargin: number;
}

export const DEFAULT_LINK_SUGGEST_SETTINGS: LinkSuggestSettings = {
  autoLinkThreshold: 0.75,
  autoLinkMargin: 0.15,
};

/** Suggestions scoring below this are not worth showing. */
export const MIN_SUGGESTION_SCORE = 0.15;
/** How many suggestions a refusal or nudge reports. */
export const MAX_SUGGESTIONS = 5;

/** Most orphan ids listed by vault_stats / validate (the count is always exact). */
export const ORPHAN_LIST_LIMIT = 200;

/** Concepts never counted as orphans (vault bookkeeping, not product knowledge). */
export const ORPHAN_EXEMPT_IDS: readonly string[] = ["product-onboarding-summary"];

// -------------------------------------------------------------- relations

/** Types a task may be linked to, in the order the guard prefers them. */
export const TASK_LINK_TARGET_TYPES = ["domain", "epic", "feature", "story", "spec"] as const;

export type SuggestedRelation = "part_of" | "realizes" | "governed_by" | "related_to";

/** The relation a link from `subjectType` to a `targetType` concept uses. */
export function proposedRelation(subjectType: string, targetType: string): SuggestedRelation {
  if (targetType === "domain" || targetType === "epic") return "part_of";
  if (subjectType === "task") {
    if (targetType === "feature" || targetType === "story") return "realizes";
    if (targetType === "spec") return "governed_by";
  }
  return "related_to";
}

/** Whether `target` may be suggested as a link for a concept of `subjectType`. */
export function isLinkTargetType(subjectType: string, targetType: string): boolean {
  if (subjectType === "task") return (TASK_LINK_TARGET_TYPES as readonly string[]).includes(targetType);
  // Anything but a task: a task is work, not a home for knowledge.
  return targetType !== "task";
}

// ---------------------------------------------------------------- scoring

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "into", "its",
  "has", "have", "not", "but", "you", "your", "can", "all", "any", "our", "out", "use",
  "when", "then", "also", "via", "per", "how", "what", "who", "why", "one", "two", "each",
  "they", "them", "their", "there", "here", "which", "will", "would", "should", "could",
  "does", "done", "make", "new", "add", "fix", "update", "spec", "feature", "domain",
  "epic", "story", "concept", "decision",
]);

export function linkTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length >= 3 && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return (2 * inter) / (a.size + b.size);
}

/** Share of `part`'s tokens found in `whole` (0 when `part` is empty). */
function containment(part: Set<string>, whole: Set<string>): number {
  if (part.size === 0) return 0;
  let inter = 0;
  for (const t of part) if (whole.has(t)) inter++;
  return inter / part.size;
}

/** How much of a body joins the title in scoring. */
export const LINK_BODY_HEAD = 600;

export interface LinkSubject {
  id?: string;
  title: string;
  type: string;
  body: string;
}

export interface LinkCandidate {
  id: string;
  title: string;
  type: string;
  body: string;
}

/**
 * Lexical fit of `candidate` as a link target for `subject`, in 0..1:
 * 0.7 × how much of the candidate's title the subject's title and body head
 * contain + 0.3 × token Dice of both titles plus body heads. A subject that names the candidate's
 * id (a slug of 2+ words, as a whole slug: {@link namesId}) or wiki-links it scores 1.
 */
/**
 * Whether `text` names `id` as a whole slug: the characters on either side
 * may not be slug characters, so `user-auth` is not found in "user-authored"
 * or "super-user-auth".
 */
export function namesId(text: string, id: string): boolean {
  const slugChar = /[a-z0-9-]/;
  for (let at = text.indexOf(id); at >= 0; at = text.indexOf(id, at + 1)) {
    const before = at > 0 ? text[at - 1] : "";
    const after = text[at + id.length] ?? "";
    if (!slugChar.test(before) && !slugChar.test(after)) return true;
  }
  return false;
}

export function scoreLink(subject: LinkSubject, candidate: LinkCandidate): number {
  const head = subject.body.slice(0, LINK_BODY_HEAD);
  const lower = `${subject.title}\n${head}`.toLowerCase();
  if (candidate.id.includes("-") && namesId(lower, candidate.id)) return 1;
  if (extractWikiLinks(subject.body).includes(candidate.id)) return 1;
  const subjectTokens = linkTokens(`${subject.title} ${head}`);
  const titleTokens = linkTokens(candidate.title);
  const contain = containment(titleTokens, subjectTokens);
  const overlap = dice(
    linkTokens(`${subject.title} ${head}`),
    linkTokens(`${candidate.title} ${candidate.body.slice(0, LINK_BODY_HEAD)}`),
  );
  return 0.7 * contain + 0.3 * overlap;
}

export interface LinkSuggestion {
  id: string;
  title: string;
  type: string;
  /** 0..1: the larger of the lexical and (when available) embedding scores. */
  score: number;
  relation: SuggestedRelation;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Rank `candidates` as link targets for `subject`, best first. Candidates of
 * a type the subject can't link to, the subject itself and ids in `exclude`
 * are skipped; `cosines` (id → embedding cosine with the subject) lifts the
 * score when embeddings are available. Only scores ≥ MIN_SUGGESTION_SCORE
 * survive; at most `limit` (default MAX_SUGGESTIONS) are returned.
 */
export function rankLinkSuggestions(
  subject: LinkSubject,
  candidates: readonly LinkCandidate[],
  opts: { cosines?: Map<string, number> | null; exclude?: ReadonlySet<string>; limit?: number } = {},
): LinkSuggestion[] {
  const out: LinkSuggestion[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.id) || c.id === subject.id || opts.exclude?.has(c.id)) continue;
    seen.add(c.id);
    if (!isLinkTargetType(subject.type, c.type)) continue;
    const lexical = scoreLink(subject, c);
    const semantic = opts.cosines?.get(c.id) ?? 0;
    const score = round(Math.max(lexical, semantic));
    if (score < MIN_SUGGESTION_SCORE) continue;
    out.push({ id: c.id, title: c.title, type: c.type, score, relation: proposedRelation(subject.type, c.type) });
  }
  return out
    .sort((x, y) => y.score - x.score || typePriority(x.type) - typePriority(y.type) || x.id.localeCompare(y.id))
    .slice(0, opts.limit ?? MAX_SUGGESTIONS);
}

function typePriority(type: string): number {
  const i = (TASK_LINK_TARGET_TYPES as readonly string[]).indexOf(type);
  return i < 0 ? TASK_LINK_TARGET_TYPES.length : i;
}

/**
 * The suggestion clear enough to link without asking: the top one when it
 * scores ≥ autoLinkThreshold and leads the runner-up by ≥ autoLinkMargin.
 */
export function pickAutoLink(
  suggestions: readonly LinkSuggestion[],
  settings: LinkSuggestSettings = DEFAULT_LINK_SUGGEST_SETTINGS,
): LinkSuggestion | null {
  const [top, next] = suggestions;
  if (!top || top.score < settings.autoLinkThreshold) return null;
  if (next && top.score - next.score < settings.autoLinkMargin) return null;
  return top;
}

/**
 * The upsert_concept nudge for a concept that saved with no edge to any other
 * existing concept: says so and names the likeliest links.
 */
export function orphanWarning(id: string, type: string, suggestions: readonly LinkSuggestion[]): string {
  const hint =
    suggestions.length > 0
      ? ` Likely links: ${suggestions.map((s) => `${s.relation} ${s.id} (${s.type})`).join(", ")}.`
      : "";
  return (
    `${id} is a ${type} linked to nothing in the graph (no relation or wiki-link to an existing concept). ` +
    `Add relations, a [[wiki-link]], or link_concepts so it is found from its neighbours.${hint}`
  );
}

// ---------------------------------------------------------------- orphans

/** What orphan detection reads of a concept. */
export interface OrphanScanConcept {
  id: string;
  type: string;
  taskStatus?: TaskStatus;
  relations: Record<string, string[]>;
  body: string;
}

/** Whether a concept is exempt from the orphan rules (done tasks, vault bookkeeping). */
export function isOrphanExempt(c: { id: string; type: string; taskStatus?: TaskStatus }): boolean {
  return (c.type === "task" && c.taskStatus === "done") || ORPHAN_EXEMPT_IDS.includes(c.id);
}

/**
 * Ids of the concepts with no edge to or from another EXISTING concept
 * (typed relations and body wiki-links; a link to a pending id doesn't
 * count, nor does a self-link). Exempt concepts are never listed. Sorted.
 */
export function findOrphans(concepts: readonly OrphanScanConcept[]): string[] {
  const ids = new Set(concepts.map((c) => c.id));
  const connected = new Set<string>();
  for (const c of concepts) {
    const targets = new Set<string>();
    for (const list of Object.values(c.relations)) for (const t of list) targets.add(t);
    for (const t of extractWikiLinks(c.body)) targets.add(t);
    for (const t of targets) {
      if (t === c.id || !ids.has(t)) continue;
      connected.add(c.id);
      connected.add(t);
    }
  }
  return concepts
    .filter((c) => !connected.has(c.id) && !isOrphanExempt(c))
    .map((c) => c.id)
    .sort();
}

/** Same as {@link findOrphans}, over a host's edge list (from → to pairs) and concept metas. */
export function findOrphansFromEdges(
  concepts: readonly { id: string; type: string; taskStatus?: TaskStatus }[],
  edges: readonly { from: string; to: string }[],
): string[] {
  const ids = new Set(concepts.map((c) => c.id));
  const connected = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to || !ids.has(e.from) || !ids.has(e.to)) continue;
    connected.add(e.from);
    connected.add(e.to);
  }
  return concepts
    .filter((c) => !connected.has(c.id) && !isOrphanExempt(c))
    .map((c) => c.id)
    .sort();
}

// ------------------------------------------------------- batch attach plan

export interface OrphanAttachLink {
  from: string;
  to: string;
  relation: SuggestedRelation;
  score: number;
}

export interface OrphanAttachPlan {
  /** Orphans found (exempt concepts excluded). */
  orphans: string[];
  /** Clear matches: link `from` → `to`. */
  links: OrphanAttachLink[];
  /** Orphans with suggestions but no clear match: a human/agent decides. */
  ambiguous: { id: string; suggestions: LinkSuggestion[] }[];
  /** Orphans nothing in the vault resembles. */
  unmatched: string[];
}

/**
 * Plan attaching every orphan in `concepts`: each orphan's suggestions are
 * ranked against the rest of the vault; a clear match ({@link pickAutoLink})
 * becomes a link, the rest are ambiguous or unmatched. `vector` (when
 * embeddings exist) adds the embedding cosine. Orphans are never suggested as
 * each other's targets (two orphans linked together are still an island).
 */
export function planOrphanAttach(
  concepts: readonly (OrphanScanConcept & { title: string })[],
  opts: {
    settings?: LinkSuggestSettings;
    cosine?: (a: string, b: string) => number | null;
    /** Only plan these orphans (the rest are still counted in `orphans`, never scored). */
    only?: (id: string) => boolean;
  } = {},
): OrphanAttachPlan {
  const orphans = findOrphans(concepts);
  const orphanSet = new Set(orphans);
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const pool = concepts.filter((c) => !orphanSet.has(c.id) && !isOrphanExempt(c));
  const links: OrphanAttachLink[] = [];
  const ambiguous: OrphanAttachPlan["ambiguous"] = [];
  const unmatched: string[] = [];
  for (const id of orphans) {
    if (opts.only && !opts.only(id)) continue;
    const subject = byId.get(id)!;
    let cosines: Map<string, number> | null = null;
    if (opts.cosine) {
      cosines = new Map();
      for (const c of pool) {
        const v = opts.cosine(id, c.id);
        if (v !== null) cosines.set(c.id, v);
      }
    }
    const suggestions = rankLinkSuggestions(subject, pool, { cosines });
    const pick = pickAutoLink(suggestions, opts.settings);
    if (pick) links.push({ from: id, to: pick.id, relation: pick.relation, score: pick.score });
    else if (suggestions.length > 0) ambiguous.push({ id, suggestions });
    else unmatched.push(id);
  }
  return { orphans, links, ambiguous, unmatched };
}

/** What the one-off backfill (`brainz orphans --attach`, REST `POST …/orphans/attach`) reports. */
export interface OrphanAttachReport {
  /** True when nothing was written (a preview). */
  dryRun: boolean;
  /** Orphans found before the run. */
  orphans: number;
  /** Links written (or, on a dry run, that would be). */
  linked: OrphanAttachLink[];
  /** Orphans with suggestions but no clear match: link these by hand. */
  ambiguous: { id: string; title: string; suggestions: LinkSuggestion[] }[];
  /** Orphans nothing in the vault resembles. */
  unmatched: { id: string; title: string }[];
}

/** The report for a plan over `concepts` (titles looked up for the caller). */
export function orphanAttachReport(
  plan: OrphanAttachPlan,
  concepts: readonly { id: string; title: string }[],
  dryRun: boolean,
): OrphanAttachReport {
  const title = new Map(concepts.map((c) => [c.id, c.title]));
  return {
    dryRun,
    orphans: plan.orphans.length,
    linked: plan.links,
    ambiguous: plan.ambiguous.map((a) => ({ id: a.id, title: title.get(a.id) ?? a.id, suggestions: a.suggestions })),
    unmatched: plan.unmatched.map((id) => ({ id, title: title.get(id) ?? id })),
  };
}
