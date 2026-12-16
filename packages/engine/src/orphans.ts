/**
 * The orphan guard (SPEC.md "Orphan guard"): the brain should have no
 * unconnected nodes. This module holds what every surface shares:
 *
 * - {@link checkOrphanWrite}: THE invariant (decision-no-orphan-nodes): no
 *   write may increase the number of orphans. Both stores run every
 *   create / upsert / delete through it; dreaming checks its plan with it.
 * - {@link findOrphans}: which concepts have no edge to or from another
 *   existing concept (relations and wiki-links).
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
import { asStringArray, extractWikiLinks } from "./note.js";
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

/**
 * Whether a concept is exempt from the orphan rules: vault bookkeeping only
 * (the onboarding summary). Done tasks are NOT exempt: they are hidden by
 * default but still count as linked nodes, and as orphans when unlinked.
 */
export function isOrphanExempt(c: { id: string; type?: string; taskStatus?: TaskStatus }): boolean {
  return ORPHAN_EXEMPT_IDS.includes(c.id);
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

// ------------------------------------------------------- the write invariant

/**
 * What the invariant reads of the store as it is NOW (before the write).
 * Hosts back it with their edge table; reads are synchronous so a host can
 * check and write in one section with no other writer in between.
 */
export interface OrphanGuardView {
  /** Whether a concept with this id exists. */
  exists(id: string): boolean;
  /** Every stored edge touching `id`, in either direction (pending targets included). */
  edgesOf(id: string): readonly { from: string; to: string }[];
  /** How many concepts the vault holds (orphan-exempt ids not counted). */
  conceptCount(): number;
}

/** A write the invariant judges. */
export type OrphanGuardWrite =
  /** Create or replace `id`, whose outgoing link targets afterwards are `targets` (relations + wiki-links). */
  | { kind: "upsert"; id: string; targets: readonly string[] }
  /** Delete `id`; `reparentTo` links each neighbour that would be left with no edge to that concept. */
  | { kind: "delete"; id: string; reparentTo?: string };

export type OrphanGuardResult =
  | {
      ok: true;
      /** upsert of an existing orphan that is still one: allowed (so it can be fixed), but warn. */
      stillOrphan?: true;
      /** delete with reparentTo: the neighbours to link to it (`related_to`) in the same write. */
      reparent?: string[];
    }
  /** A NEW concept with no edge to an existing concept (not the vault's first). */
  | { ok: false; conflict: "unlinked"; id: string }
  /** Existing concepts the write would leave with no edge (either end of a removed edge, or a deleted concept's neighbours). */
  | { ok: false; conflict: "orphans"; orphaned: string[]; error: string }
  | { ok: false; conflict: "invalid"; error: string };

/** The other end of an edge as seen from `id` (null for a self-edge). */
function otherEnd(e: { from: string; to: string }, id: string): string | null {
  if (e.from === id && e.to === id) return null;
  return e.from === id ? e.to : e.to === id ? e.from : null;
}

/**
 * The orphan invariant (SPEC.md "Orphan guard"; decision-no-orphan-nodes):
 * **no write may increase the number of orphans.**
 *
 * - A new concept must link to (or be linked from) an existing concept,
 *   except the first concept of an empty vault → else `unlinked`.
 * - An upsert may not take the last edge from any existing concept: the
 *   concept itself, or a former target that only it linked to → `orphans`.
 *   An existing orphan that stays one is allowed (`stillOrphan`, warn).
 * - A delete may not leave a neighbour with no edge → `orphans`, unless
 *   `reparentTo` names an existing concept; the host then links each of
 *   them `related_to` it in the same write (`reparent`).
 *
 * Done tasks count like any concept. Orphan-exempt ids (bookkeeping) are
 * never judged and never protected. Links to pending ids don't count.
 */
export function checkOrphanWrite(view: OrphanGuardView, write: OrphanGuardWrite): OrphanGuardResult {
  const exempt = (id: string) => ORPHAN_EXEMPT_IDS.includes(id);
  /** Whether `id` keeps an edge to another existing concept, ignoring edges `drop` rejects. */
  const keepsEdge = (id: string, drop: (e: { from: string; to: string }) => boolean): boolean =>
    view.edgesOf(id).some((e) => {
      if (drop(e)) return false;
      const other = otherEnd(e, id);
      return other !== null && view.exists(other);
    });

  if (write.kind === "upsert") {
    const x = write.id;
    // An exempt concept (the onboarding summary) is never judged an orphan
    // itself, but the targets it stops linking to are still protected below.
    const exemptX = exempt(x);
    const isNew = !view.exists(x);
    const targets = new Set(write.targets.filter((t) => t !== x));
    // x afterwards: its new outgoing targets, or an inbound edge from another concept.
    const xLinked =
      [...targets].some((t) => view.exists(t)) ||
      keepsEdge(x, (e) => e.from === x); // inbound edges survive; x's own outgoing are replaced
    const orphaned: string[] = [];
    if (exemptX) {
      // not judged
    } else if (isNew) {
      if (!xLinked && view.conceptCount() > 0) return { ok: false, conflict: "unlinked", id: x };
    } else if (!xLinked) {
      if (keepsEdge(x, () => false)) orphaned.push(x);
    }
    // Former targets x no longer links to: each must keep another edge.
    const former = new Set(view.edgesOf(x).filter((e) => e.from === x && e.to !== x).map((e) => e.to));
    for (const t of [...former].sort()) {
      if (targets.has(t) || !view.exists(t) || exempt(t)) continue;
      if (!keepsEdge(t, (e) => e.from === x && e.to === t)) orphaned.push(t);
    }
    if (orphaned.length > 0) return orphansConflict(orphaned, `editing "${x}"`);
    return !exemptX && !isNew && !xLinked ? { ok: true, stillOrphan: true } : { ok: true };
  }

  // delete
  const x = write.id;
  if (!view.exists(x)) return { ok: true };
  const neighbours = new Set<string>();
  for (const e of view.edgesOf(x)) {
    const other = otherEnd(e, x);
    if (other !== null && view.exists(other) && !exempt(other)) neighbours.add(other);
  }
  const orphaned = [...neighbours]
    .filter((n) => !keepsEdge(n, (e) => e.from === x || e.to === x))
    .sort();
  // Deleting down to one concept (or none) is the empty-vault exemption in reverse.
  if (orphaned.length === 0 || view.conceptCount() - 1 <= 1) return { ok: true };
  if (write.reparentTo === undefined) return orphansConflict(orphaned, `deleting "${x}"`, true);
  const to = write.reparentTo;
  if (to === x || !view.exists(to)) {
    return { ok: false, conflict: "invalid", error: `reparentTo must name another existing concept (got ${JSON.stringify(to)})` };
  }
  if (orphaned.includes(to)) {
    return {
      ok: false,
      conflict: "invalid",
      error: `reparentTo ${JSON.stringify(to)} would itself be left with no edge; pick a concept that stays linked`,
    };
  }
  return { ok: true, reparent: orphaned };
}

function orphansConflict(
  orphaned: string[],
  what: string,
  isDelete = false,
): Extract<OrphanGuardResult, { conflict: "orphans" }> {
  const list = orphaned.map((id) => JSON.stringify(id)).join(", ");
  return {
    ok: false,
    conflict: "orphans",
    orphaned,
    error:
      `${what} would leave ${list} linked to nothing; orphans are not allowed. ` +
      (isDelete
        ? "Link them elsewhere first, or pass reparentTo: <id> to link them to another concept in the same write."
        : "Keep a link to them, or link them elsewhere first."),
  };
}

/** The outgoing link targets of a concept as stored: its relation targets plus body wiki-links. */
export function linkTargetsOf(relations: Record<string, unknown> | undefined, body: string): string[] {
  const out = new Set<string>();
  for (const list of Object.values(normalizeRelations(relations))) for (const t of list) out.add(t);
  for (const t of extractWikiLinks(body)) out.add(t);
  return [...out];
}

/**
 * Relations as stored notes may hold them: each value a list, or a single
 * string (`part_of: auth`), the way parseNote reads frontmatter. Always lists.
 */
export function normalizeRelations(relations: Record<string, unknown> | undefined | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [rel, value] of Object.entries(relations ?? {})) {
    const list = asStringArray(value);
    if (list.length > 0) out[rel] = list;
  }
  return out;
}

/** An in-memory {@link OrphanGuardView} over a concept list and edge list (tests, dream plans, small hosts). */
export function memoryOrphanView(
  ids: Iterable<string>,
  edges: readonly { from: string; to: string }[],
): OrphanGuardView {
  const set = new Set(ids);
  const touching = new Map<string, { from: string; to: string }[]>();
  for (const e of edges) {
    for (const id of new Set([e.from, e.to])) {
      const list = touching.get(id) ?? [];
      list.push(e);
      touching.set(id, list);
    }
  }
  return {
    exists: (id) => set.has(id),
    edgesOf: (id) => touching.get(id) ?? [],
    conceptCount: () => [...set].filter((id) => !ORPHAN_EXEMPT_IDS.includes(id)).length,
  };
}

/** A refused write as the wire carries it (contracts `orphanConflictSchema`). */
export type OrphanConflict =
  | { conflict: "unlinked"; error: string; suggestions: LinkSuggestion[] }
  | { conflict: "orphans"; error: string; orphaned: string[] };

/** The wire conflict for a refused {@link checkOrphanWrite} verdict (`suggestions` for `unlinked`). */
export function orphanConflict(
  r: Exclude<OrphanGuardResult, { ok: true }>,
  suggestions: readonly LinkSuggestion[] = [],
): OrphanConflict | { conflict: "invalid"; error: string } {
  if (r.conflict === "orphans") return { conflict: "orphans", error: r.error, orphaned: r.orphaned };
  if (r.conflict === "invalid") return { conflict: "invalid", error: r.error };
  const list = suggestions.map((s) => `${JSON.stringify(s.id)} (${s.type}, ${s.relation}, score ${s.score})`).join(", ");
  return {
    conflict: "unlinked",
    error:
      `${JSON.stringify(r.id)} would be linked to nothing; orphans are not allowed. ` +
      (suggestions.length > 0 ? `Suggested: ${list}. ` : "Nothing in the vault matched it. ") +
      "Add relations naming an existing concept, or a [[wiki-link]] to one.",
    suggestions: [...suggestions],
  };
}

/** One message for a refusal: the error line, then the conflict as JSON (MCP `isError` text, the 409 body's error). */
export function orphanConflictMessage(
  r: Exclude<OrphanGuardResult, { ok: true }>,
  suggestions: readonly LinkSuggestion[] = [],
): string {
  const c = orphanConflict(r, suggestions);
  return c.conflict === "invalid" ? c.error : `${c.error}\n${JSON.stringify(c)}`;
}
