import * as path from "node:path";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MCP_TOOLS,
  type McpToolDef,
  type McpToolInput,
  type McpToolName,
} from "@brainz/contracts";
import {
  ONBOARDING_NUDGE,
  SYNC_STALENESS_NUDGE,
  computeCoverage,
  isSyncStale,
  onboardingPlaybook,
  sessionHookPlaybook,
  sessionInstructions,
  syncPlaybook,
  TASK_COMPLETE_REMINDER,
  createTaskResultFields,
  showsDone,
  BurndownInputError,
  UnknownScopeError,
  TaskFieldsError,
  TransitionError,
  WorkflowConfigError,
  DECISION_FLOW_CONTEXT_TASKS,
  fitDecisionsSections,
  withDecisionsSection,
  MergeConflictError,
  gitStoreRequired,
  type Concept,
  type ConceptMeta,
  type DreamLlm,
  type Vault,
  TypeSchemaError,
  DecisionRequestError,
} from "@brainz/core";

/**
 * The task event feed and lanes need a git-backed vault (SPEC.md "Vault
 * format"): what the stdio server (and the CLI) answer on a folder vault.
 */
export const LOCAL_STORE_DESIGN_TASK = "gitmodel-local-store-on-git-commit-pipeline-lockfile-cas-index-by-commit-local-feed";
export function localFeedUnsupported(what: string): string {
  return gitStoreRequired(what);
}

export const SERVER_NAME = "brainz";
export const SERVER_VERSION = "0.1.0";

/**
 * Coverage gate for `onboard {action:"complete"}`: reject completion when more
 * than this fraction of the caller's reported source areas have zero concepts
 * (mirrors apps/cloud's onboard tool).
 */
export const THIN_COVERAGE_UNCOVERED_FRACTION = 0.4;

/**
 * Resolve the vault directory from CLI args / environment:
 * `--vault <dir>` (or `--vault=<dir>`), else `BRAINZ_VAULT`, else cwd.
 */
export function resolveVaultDir(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--vault") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--vault requires a directory argument");
      }
      return path.resolve(value);
    }
    if (arg.startsWith("--vault=")) {
      const value = arg.slice("--vault=".length);
      if (!value) throw new Error("--vault requires a directory argument");
      return path.resolve(value);
    }
  }
  if (env.BRAINZ_VAULT) return path.resolve(env.BRAINZ_VAULT);
  return process.cwd();
}

type TextContent = { type: "text"; text: string };
type ToolResult = { content: TextContent[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: `Error: ${message}` }] };
}

/**
 * A refused create_task (SPEC.md "create_task guard"): an isError result whose
 * text is the error line followed by the conflict object as JSON.
 */
function conflict(c: { error: string } & Record<string, unknown>): ToolResult {
  return { isError: true, content: [{ type: "text", text: `Error: ${c.error}\n${JSON.stringify(c, null, 2)}` }] };
}

/** Run a tool handler; any thrown error becomes an isError result instead of crossing the MCP boundary. */
async function guarded(fn: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    // Typed refusals carry their details as JSON after the error line
    // (SPEC.md "Task workflows"): field errors, or a refused transition.
    if (err instanceof TaskFieldsError || err instanceof WorkflowConfigError) {
      return conflict({ error: err.message, fieldErrors: err.fieldErrors });
    }
    if (err instanceof TransitionError) {
      return conflict({ error: err.message, from: err.from, to: err.to, allowed: err.allowed });
    }
    // A type schema refused the write (SPEC.md "Typed concept schemas"): the
    // error line plus the refusal ({error, fieldErrors, type, schema…}) as JSON.
    if (err instanceof TypeSchemaError) return conflict(err.refusal);
    if (err instanceof DecisionRequestError) return conflict(err.refusal);
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** Compact meta for tool output: drop absolute filePath noise, keep what an agent needs. */
function compactMeta(c: ConceptMeta) {
  return {
    id: c.id,
    title: c.title,
    type: c.type,
    status: c.status,
    ...(c.product !== undefined ? { product: c.product } : {}),
    tags: c.tags,
    ...(c.codeAreas !== undefined ? { codeAreas: c.codeAreas } : {}),
    ...(c.taskStatus !== undefined ? { taskStatus: c.taskStatus } : {}),
    ...(c.takenBy !== undefined ? { takenBy: c.takenBy } : {}),
    ...(c.takenAt !== undefined ? { takenAt: c.takenAt } : {}),
    ...(c.doneAt !== undefined ? { doneAt: c.doneAt } : {}),
    ...(c.startDate !== undefined ? { startDate: c.startDate } : {}),
    ...(c.endDate !== undefined ? { endDate: c.endDate } : {}),
    ...(c.estimate !== undefined ? { estimate: c.estimate } : {}),
    ...(c.state !== undefined ? { state: c.state } : {}),
    ...(c.refs !== undefined ? { refs: c.refs } : {}),
    ...(c.lane !== undefined ? { lane: c.lane } : {}),
    ...(c.lastAccessedAt !== undefined ? { lastAccessedAt: c.lastAccessedAt } : {}),
    ...(c.lastAccessedBy !== undefined ? { lastAccessedBy: c.lastAccessedBy } : {}),
  };
}

/** A task as set_lane / clear_lane return it (contracts taskMetaSchema: no body). */
function taskWire(c: Concept) {
  return {
    ...compactMeta(c),
    ...(c.createdAt !== undefined ? { createdAt: c.createdAt } : {}),
    ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
  };
}

/** One handler per registry tool; args arrive already parsed against the contract inputSchema. */
type ToolHandlers = {
  [N in McpToolName]: (args: McpToolInput<N>) => Promise<ToolResult>;
};

/**
 * Build the Brainz MCP server over an already-opened Vault.
 * The caller owns the vault lifecycle (open/close) and the transport.
 *
 * Tool names, descriptions, and input schemas come from `MCP_TOOLS` in
 * `@brainz/contracts` — nothing wire-visible is declared here. Only the
 * handlers (and the resource template) live in this server.
 */
export interface CreateServerOptions {
  /**
   * LLM provider for the dream tool's REM phase. The stdio server ships none
   * yet, so a local `dream run` does light only (REM/deep skipped, diary
   * written); tests and embedders can inject one.
   */
  dreamLlm?: DreamLlm | null;
}

export function createServer(vault: Vault, options: CreateServerOptions = {}): McpServer {
  const dreamLlm = options.dreamLlm ?? null;
  // `instructions` ride the initialize response, so every client that surfaces
  // them starts each session already told to reach for Brainz by default.
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: sessionInstructions() },
  );

  // ------------------------------------------------------------ tool handlers

  /**
   * The one-line nudge to prefix on search/context results, or null for none.
   * Onboarding takes precedence; an onboarded-but-stale vault (last sync older
   * than the threshold) gets the sync nudge instead. The two never stack.
   */
  const nudgeNotice = (): string | null => {
    if (vault.onboardedAt === null) return ONBOARDING_NUDGE;
    // Fall back to onboardedAt when last_synced_at was never set (onboarded
    // before sync shipped) so staleness measures from a real point.
    if (isSyncStale(true, vault.lastSyncedAt ?? vault.onboardedAt)) return SYNC_STALENESS_NUDGE;
    return null;
  };

  /**
   * Who a read is recorded against (SPEC.md "Last accessed"): the caller's
   * `accessedBy`, else the MCP client's name from initialize, else "local".
   */
  const accessor = (accessedBy?: string): string =>
    accessedBy?.trim() || server.server.getClientVersion()?.name?.trim() || "local";

  const handlers: ToolHandlers = {
    search_concepts: async ({ query, mode, product, tags, type, limit, notAccessedSince, includeDone }) =>
      guarded(async () => {
        const hideDone = !showsDone({ includeDone });
        const hits = await vault.search({ query, mode, product, tags, type, limit, notAccessedSince, hideDone });
        const notice = nudgeNotice();
        return ok({
          // Nudge, not a wall: un-onboarded → onboarding nudge; stale → sync nudge.
          ...(notice ? { notice } : {}),
          hits: hits.map((h) => ({
            id: h.concept.id,
            title: h.concept.title,
            type: h.concept.type,
            score: h.score,
            snippet: h.snippet,
          })),
        });
      }),

    get_concept: async ({ id, accessedBy }) =>
      guarded(() => {
        // The rev first, then the note: the shared index only moves forward,
        // so the note is never older than the rev a later baseCommit names.
        const rev = vault.rev;
        const concept = vault.getConcept(id);
        if (!concept) {
          return fail(
            `no concept with id "${id}" — use search_concepts or list_concepts to find valid ids`,
          );
        }
        const neighbors = vault.related(id, { depth: 1 }).map((node) => {
          const edge = node.via[node.via.length - 1];
          return {
            ...compactMeta(node.concept),
            relation: edge?.relation ?? "related_to",
            direction: edge ? (edge.from === id ? "out" : "in") : "out",
          };
        });
        // Tasks: the decisions they inherit (SPEC.md "Decision flow").
        const decisions = concept.type === "task" ? vault.taskDecisions(id) : null;
        const result = ok({
          ...compactMeta(concept),
          ...(concept.createdAt !== undefined ? { createdAt: concept.createdAt } : {}),
          ...(concept.updatedAt !== undefined ? { updatedAt: concept.updatedAt } : {}),
          filePath: concept.filePath,
          body: concept.body,
          ...(rev ? { rev } : {}),
          ...(concept.fields ? { fields: concept.fields } : {}),
          neighbors,
          ...(decisions ?? {}),
        });
        // Recorded after the read, so the result shows the access before this one.
        vault.recordAccess([id], accessor(accessedBy));
        return result;
      }),

    get_related: async ({ id, depth, limit, relations }) =>
      guarded(() => {
        if (!vault.getConcept(id)) {
          return fail(
            `no concept with id "${id}" — use search_concepts or list_concepts to find valid ids`,
          );
        }
        const nodes = vault.related(id, { depth, limit, relations });
        return ok({
          id,
          related: nodes.map((node) => ({
            ...compactMeta(node.concept),
            distance: node.distance,
            via: node.via.map((e) => ({ from: e.from, to: e.to, relation: e.relation })),
          })),
        });
      }),

    get_context: async ({ query, ids, product, depth, tokenBudget, accessedBy, includeDone }) =>
      guarded(async () => {
        if (!query && (!ids || ids.length === 0)) {
          return fail("get_context requires at least one of `query` or `ids`");
        }
        // A task passed by id gets the decisions it inherits (SPEC.md "Decision
        // flow"), counted against the token budget before the briefing is trimmed.
        const taskIds = [...new Set(ids ?? [])]
          .filter((tid) => vault.getConcept(tid)?.type === "task")
          .slice(0, DECISION_FLOW_CONTEXT_TASKS);
        const graph = taskIds.length > 0 ? vault.decisionGraph() : undefined;
        const fit = fitDecisionsSections(
          taskIds.map((tid) => {
            const d = vault.taskDecisions(tid, { graph })!;
            const heading =
              taskIds.length > 1 ? `Decisions for ${vault.getConcept(tid)!.title} (${tid})` : undefined;
            return { flow: { decisions: d.decisions, total: d.decisionsTotal }, ...(heading ? { heading } : {}) };
          }),
          (cid) => vault.getConcept(cid)?.title,
          tokenBudget ?? 4000,
        );
        const bundle = await vault.assembleContext({
          query,
          ids,
          product,
          depth,
          tokenBudget: fit.remaining,
          hideDone: !showsDone({ includeDone }),
        });
        // Every concept the briefing actually returned counts as accessed.
        vault.recordAccess(
          bundle.included.map((c) => c.id),
          accessor(accessedBy),
        );
        // Two-block convention (see GET_CONTEXT_CONTENT_BLOCKS in @brainz/contracts):
        // markdown briefing first, then the JSON footer that matches the outputSchema.
        // Un-onboarded vaults get the onboarding nudge; onboarded-but-stale vaults
        // get the sync nudge (never both) atop the markdown.
        const notice = nudgeNotice();
        const briefing = withDecisionsSection(bundle.markdown, fit.section);
        const markdown = notice && briefing ? `${notice}\n\n${briefing}` : briefing;
        const footer = JSON.stringify({
          included: bundle.included.map((c) => c.id),
          truncated: bundle.truncated || fit.truncated,
          approxTokens: Math.ceil(briefing.length / 4),
        });
        return {
          content: [
            { type: "text", text: markdown },
            { type: "text", text: footer },
          ],
        };
      }),

    upsert_concept: async ({
      id,
      title,
      body,
      type,
      status,
      product,
      tags,
      codeAreas,
      taskStatus,
      takenBy,
      takenAt,
      doneAt,
      startDate,
      endDate,
      estimate,
      state,
      refs,
      relations,
      baseCommit,
      fields,
    }) =>
      guarded(async () => {
        let saved: Awaited<ReturnType<Vault["upsertConcept"]>>;
        try {
          saved = await vault.upsertConcept({
          state,
          refs,
          fields,
          id,
          title,
          body,
          type,
          status,
          product,
          tags,
          codeAreas,
          taskStatus,
          takenBy,
          takenAt,
          doneAt,
          startDate,
          endDate,
          estimate,
          relations,
          baseCommit,
        });
        } catch (err) {
          // A stale baseCommit whose merge overlaps: nothing was written.
          if (err instanceof MergeConflictError) {
            return { isError: true, content: [{ type: "text", text: `Error: ${err.message}\n${JSON.stringify(err.conflict, null, 2)}` }] };
          }
          throw err;
        }
        // A decision linked to nothing (SPEC.md "Decision flow").
        const nudge = await vault.unlinkedDecisionNudge(saved);
        return ok({
          ...compactMeta(saved),
          filePath: saved.filePath,
          ...(saved.rev ? { rev: saved.rev } : {}),
          ...(saved.fields ? { fields: saved.fields } : {}),
          ...(nudge.warning !== undefined
            ? {
                warning: nudge.warning,
                ...(nudge.suggestedLinks
                  ? { suggestedLinks: nudge.suggestedLinks }
                  : { suggestedScopes: nudge.suggestedScopes ?? [] }),
              }
            : {}),
          ...(saved.autoLinked ? { autoLinked: saved.autoLinked } : {}),
        });
      }),

    delete_concept: async ({ id, reparentTo }) =>
      guarded(async () => {
        // Idempotent: deleting a missing id is a no-op success (deleted:false).
        // A delete that would orphan a neighbour is refused unless reparentTo.
        const { deleted, reparented } = await vault.deleteConcept(id, reparentTo ? { reparentTo } : {});
        return ok({ deleted, id, ...(reparented ? { reparented } : {}) });
      }),

    link_concepts: async ({ from, to, relation }) =>
      guarded(async () => {
        await vault.link(from, to, relation);
        return ok({ ok: true, from, to, relation });
      }),

    list_concepts: async ({ product, type, tag, notAccessedSince, taskStatus, includeDone }) =>
      guarded(() => {
        const hideDone = !showsDone({ includeDone, taskStatus });
        const concepts = vault.listConcepts({ product, type, tag, notAccessedSince, taskStatus, hideDone });
        return ok({ count: concepts.length, concepts: concepts.map(compactMeta) });
      }),

    vault_stats: async () =>
      guarded(() => {
        const stats = vault.stats();
        return ok({ ...stats, embeddings: vault.embeddingStatus, lastDreamAt: vault.lastDreamAt });
      }),

    onboard: async ({ action, productName, repoHint, summary, areaList }) =>
      guarded(async () => {
        if (action === "start") {
          // Idempotent start: an already-onboarded vault must NOT get a fresh
          // playbook — re-running the indexing playbook risks blindly
          // duplicating concepts. Return a guard notice pointing at the update
          // paths instead (SPEC-CLOUD.md: "onboarding once per project").
          if (vault.onboardedAt != null) {
            const parsed = new Date(vault.onboardedAt);
            const date = Number.isNaN(parsed.getTime())
              ? vault.onboardedAt
              : parsed.toISOString().slice(0, 10);
            return fail(
              `already onboarded on ${date} — re-running start risks duplicate concepts; ` +
                "use list_concepts/upsert_concept to update, or the task tools",
            );
          }
          // Onboard-start convention (ONBOARD_START_CONTENT in @brainz/contracts):
          // one markdown text block — the playbook itself.
          const playbook = onboardingPlaybook({
            productName,
            repoHint,
            onboarded: false,
          });
          return { content: [{ type: "text", text: playbook }] };
        }
        if (action === "complete") {
          if (!summary?.trim()) {
            return fail('onboard {action: "complete"} requires a non-empty `summary`');
          }
          // Guard against the "onboarded but empty" dead state, and surface
          // quality signals on success (mirrors apps/cloud's onboard tool).
          const stats = vault.stats();
          if (stats.concepts === 0) {
            return fail(
              "cannot complete onboarding: the vault has no concepts — index the product first",
            );
          }
          const concepts = vault.listConcepts();
          const conceptsLackingCodeAreas = concepts.filter(
            (c) => !c.codeAreas || c.codeAreas.length === 0,
          ).length;
          // Coverage gate: refuse to seal a thin graph when the caller reported
          // its source areas; warn (don't block) when it can't be judged.
          let coverage: ReturnType<typeof computeCoverage> | undefined;
          let coverageNote: string | undefined;
          if (areaList && areaList.length > 0) {
            coverage = computeCoverage(concepts, areaList);
            const uncoveredFraction = coverage.uncovered.length / (areaList.length || 1);
            if (uncoveredFraction > THIN_COVERAGE_UNCOVERED_FRACTION) {
              return fail(
                "onboarding looks incomplete — these areas have no concepts yet: " +
                  `${coverage.uncovered.join(", ")} (${coverage.coveragePct}% covered). ` +
                  "Keep indexing each uncovered area, then complete.",
              );
            }
          } else {
            coverageNote =
              "no areaList supplied — coverage was not verified; " +
              "pass the repo's source areas to have completion coverage-gated.";
          }
          const saved = await vault.completeOnboarding(summary);
          return ok({
            ok: true,
            onboarded: true,
            summaryConceptId: saved.id,
            conceptCount: stats.concepts,
            conceptsLackingCodeAreas,
            hasDomainConcepts: (stats.byType.domain ?? 0) > 0,
            byType: stats.byType,
            // Report only the wire coverage fields (drop the helper's internal
            // conceptCount — the top-level conceptCount already carries it).
            ...(coverage
              ? {
                  coverage: {
                    covered: coverage.covered,
                    uncovered: coverage.uncovered,
                    coveragePct: coverage.coveragePct,
                  },
                }
              : {}),
            ...(coverageNote ? { coverageNote } : {}),
          });
        }
        // status — counts, plus a coverage report when an areaList is supplied.
        const stats = vault.stats();
        if (areaList && areaList.length > 0) {
          const { covered, uncovered, coveragePct } = computeCoverage(
            vault.listConcepts(),
            areaList,
          );
          return ok({
            onboarded: stats.onboarded,
            conceptCount: stats.concepts,
            byType: stats.byType,
            coverage: { covered, uncovered, coveragePct },
          });
        }
        return ok({
          onboarded: stats.onboarded,
          conceptCount: stats.concepts,
          byType: stats.byType,
        });
      }),

    sync: async ({ action, productName, summary, areaList, changedPaths }) =>
      guarded(async () => {
        if (action === "start") {
          // Drift playbook (diff since last sync → update stale → index new),
          // scoped to change — NOT the full onboard playbook.
          const playbook = syncPlaybook({
            productName,
            onboarded: vault.onboardedAt !== null,
            lastSyncedAt: vault.lastSyncedAt ?? vault.onboardedAt,
            areaList,
            concepts: vault.listConcepts(),
            changedPaths,
          });
          return { content: [{ type: "text", text: playbook }] };
        }
        if (action === "complete") {
          if (!summary?.trim()) {
            return fail('sync {action: "complete"} requires a non-empty `summary`');
          }
          const stats = vault.stats();
          if (stats.concepts === 0) {
            return fail(
              "cannot complete sync: the vault has no concepts — onboard the product first",
            );
          }
          const concepts = vault.listConcepts();
          const conceptsLackingCodeAreas = concepts.filter(
            (c) => !c.codeAreas || c.codeAreas.length === 0,
          ).length;
          // Coverage-gate the seal exactly like onboard complete.
          let coverage: ReturnType<typeof computeCoverage> | undefined;
          let coverageNote: string | undefined;
          if (areaList && areaList.length > 0) {
            coverage = computeCoverage(concepts, areaList);
            const uncoveredFraction = coverage.uncovered.length / (areaList.length || 1);
            if (uncoveredFraction > THIN_COVERAGE_UNCOVERED_FRACTION) {
              return fail(
                "sync looks incomplete — these areas have no concepts yet: " +
                  `${coverage.uncovered.join(", ")} (${coverage.coveragePct}% covered). ` +
                  "Keep indexing each uncovered area, then complete.",
              );
            }
          } else {
            coverageNote =
              "no areaList supplied — coverage was not verified; " +
              "pass the repo's source areas to have completion coverage-gated.";
          }
          // Append to the running sync log + stamp the new drift baseline.
          const saved = await vault.completeSync(summary);
          return ok({
            ok: true,
            lastSyncedAt: vault.lastSyncedAt ?? new Date().toISOString(),
            summaryConceptId: saved.id,
            conceptCount: stats.concepts,
            conceptsLackingCodeAreas,
            byType: stats.byType,
            ...(coverage
              ? {
                  coverage: {
                    covered: coverage.covered,
                    uncovered: coverage.uncovered,
                    coveragePct: coverage.coveragePct,
                  },
                }
              : {}),
            ...(coverageNote ? { coverageNote } : {}),
          });
        }
        // status — onboarded state, last sync, staleness, counts, + coverage.
        const stats = vault.stats();
        const baseline = vault.lastSyncedAt ?? vault.onboardedAt;
        const stale = isSyncStale(stats.onboarded, baseline);
        if (areaList && areaList.length > 0) {
          const { covered, uncovered, coveragePct } = computeCoverage(
            vault.listConcepts(),
            areaList,
          );
          return ok({
            onboarded: stats.onboarded,
            lastSyncedAt: baseline,
            stale,
            conceptCount: stats.concepts,
            byType: stats.byType,
            coverage: { covered, uncovered, coveragePct },
          });
        }
        return ok({
          onboarded: stats.onboarded,
          lastSyncedAt: baseline,
          stale,
          conceptCount: stats.concepts,
          byType: stats.byType,
        });
      }),

    // Session-hook convention (SESSION_HOOK_CONTENT in @brainz/contracts): ONE
    // markdown text block — the playbook the calling agent applies to its own
    // harness. Stateless: Brainz can't write to the caller's repo.
    session_hook: async ({ client, serverName }) =>
      guarded(async () => ({
        content: [{ type: "text", text: sessionHookPlaybook({ client, serverName }) }],
      })),

    dream: async ({ action, id, limit, proposals, ...settings }) =>
      guarded(async () => {
        const status = async () => {
          const [lastEntry] = await vault.dreamDiary(1);
          return {
            ...vault.dreamConfig(),
            settings: vault.dreamSettings(),
            lastDreamAt: vault.lastDreamAt,
            // Local vaults have no scheduler: dreams run on demand only.
            nextDreamAt: null,
            inFlight: null,
            llm: dreamLlm?.name ?? null,
            ...(lastEntry ? { lastEntry } : {}),
          };
        };
        if (action === "run") return ok(await vault.dream({ llm: dreamLlm, trigger: "manual" }));
        if (action === "diary") {
          const entries = await vault.dreamDiary(limit ?? 10);
          return ok({ count: entries.length, entries });
        }
        if (action === "revert") {
          if (!id) return fail('dream {action: "revert"} requires the dream `id`');
          return ok(await vault.revertDream(id));
        }
        if (action === "apply") {
          if (!id) return fail('dream {action: "apply"} requires the dream `id`');
          return ok(await vault.applyDream(id, proposals));
        }
        if (action === "configure") await vault.configureDreaming(settings);
        return ok(await status());
      }),

    list_tasks: async ({ taskStatus, state, domain, includeDone }) =>
      guarded(() => {
        const edges = vault.edges();
        const domainOf = (id: string): string[] =>
          edges.filter((e) => e.from === id && e.relation === "part_of").map((e) => e.to);
        const tasks = vault
          .listConcepts({ type: "task" })
          .filter((m) => {
            const status = m.taskStatus ?? "open";
            if (taskStatus && status !== taskStatus) return false;
            // No status or state asked: open and taken only, unless includeDone (SPEC.md "Done tasks are hidden").
            if (!taskStatus && !state && status === "done" && includeDone !== true) return false;
            if (state && m.state !== state) return false;
            if (domain && !domainOf(m.id).includes(domain)) return false;
            return true;
          })
          .sort(
            (a, b) =>
              (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id),
          );
        // Decision flow counts (SPEC.md "Decision flow"), present when non-zero.
        const graph = vault.decisionGraph();
        return ok({
          count: tasks.length,
          workflow: vault.taskWorkflow(),
          tasks: tasks.map((t) => {
            const d = vault.taskDecisions(t.id, { graph });
            if (!d || d.decisionsTotal === 0) return compactMeta(t);
            return {
              ...compactMeta(t),
              decisionCount: d.decisionsTotal,
              ...(d.decisionsSince.length > 0 ? { newDecisionCount: d.decisionsSince.length } : {}),
            };
          }),
        });
      }),

    burndown: async ({ scope, from, to, bucket, unit, staleAfterHours, metrics }) =>
      guarded(() => {
        try {
          return ok(vault.burndown({ scope, from, to, bucket, unit, staleAfterHours, metrics }));
        } catch (err) {
          if (err instanceof UnknownScopeError || err instanceof BurndownInputError) {
            return fail(err.message);
          }
          throw err;
        }
      }),

    // The task event feed and lanes: git-backed vaults (SPEC.md "Task event
    // feed"); a folder vault answers isError with how to migrate.
    task_events: async ({ since, limit, tags, epic }) =>
      guarded(async () => {
        if (!vault.isGit) return fail(localFeedUnsupported("task_events"));
        try {
          return ok(await vault.taskFeed({ since, limit, tags, epic }));
        } catch (err) {
          if (err instanceof UnknownScopeError) return fail(err.message);
          throw err;
        }
      }),
    set_lane: async ({ id, lane, state }) =>
      guarded(async () => {
        if (!vault.isGit) return fail(localFeedUnsupported("set_lane"));
        return ok({ task: taskWire(await vault.setLane({ id, lane, state })) });
      }),
    clear_lane: async ({ id }) =>
      guarded(async () => {
        if (!vault.isGit) return fail(localFeedUnsupported("clear_lane"));
        return ok({ task: taskWire(await vault.clearLane(id)) });
      }),

    transition_task: async ({ id, to, note, by }) =>
      guarded(async () => {
        const { task, from, to: entered } = await vault.transitionTask({ id, to, note, by: accessor(by) });
        return ok({
          task: {
            ...compactMeta(task),
            ...(task.createdAt !== undefined ? { createdAt: task.createdAt } : {}),
            ...(task.updatedAt !== undefined ? { updatedAt: task.updatedAt } : {}),
          },
          from,
          to: entered,
        });
      }),

    take_task: async ({ id, takenBy }) =>
      guarded(async () => {
        // The claim is checked and written by core: in a git vault as one
        // commit against the head, so two processes can't both take a task.
        const { task: saved, priorMark } = await vault.takeTask({ id, takenBy });

        // Briefing: the task + its part_of domain + realizes / governed_by targets.
        const seedIds = [saved.id];
        const edges = vault.edges();
        for (const rel of ["part_of", "realizes", "governed_by"]) {
          for (const e of edges) if (e.from === saved.id && e.relation === rel) seedIds.push(e.to);
        }
        // The Decisions section counts against the briefing's 4000-token budget.
        const decisions = vault.taskDecisions(saved.id, { markOverride: { mark: priorMark } })!;
        const fit = fitDecisionsSections(
          [{ flow: { decisions: decisions.decisions, total: decisions.decisionsTotal } }],
          (cid) => vault.getConcept(cid)?.title,
          4000,
        );
        const bundle = await vault.assembleContext({ ids: seedIds, depth: 1, tokenBudget: fit.remaining });
        const markdown = withDecisionsSection(bundle.markdown, fit.section);
        // The claimed task and its briefing count as accessed by the claimer
        // (recorded after `saved` was read, like get_concept).
        vault.recordAccess(
          [saved.id, ...bundle.included.map((c) => c.id)],
          takenBy?.trim() || "an agent",
        );
        return ok({
          task: {
            ...compactMeta(saved),
            ...(saved.createdAt !== undefined ? { createdAt: saved.createdAt } : {}),
            ...(saved.updatedAt !== undefined ? { updatedAt: saved.updatedAt } : {}),
          },
          body: vault.getConcept(saved.id)?.body ?? "",
          context: {
            markdown,
            included: bundle.included.map((c) => c.id),
            truncated: bundle.truncated || fit.truncated,
            approxTokens: Math.ceil(markdown.length / 4),
          },
          ...decisions,
        });
      }),

    complete_task: async ({ id, outcome }) =>
      guarded(async () => {
        const saved = await vault.completeTask(id, outcome);
        return ok({
          task: {
            ...compactMeta(saved),
            ...(saved.createdAt !== undefined ? { createdAt: saved.createdAt } : {}),
            ...(saved.updatedAt !== undefined ? { updatedAt: saved.updatedAt } : {}),
          },
          reminder: TASK_COMPLETE_REMINDER,
          ...vault.outcomeDecisionNudge(saved.id, outcome),
        });
      }),

    ack_decisions: async ({ taskId, by }) => guarded(() => ok(vault.ackDecisions(taskId, accessor(by)))),

    // Decision requests (SPEC.md "Decision requests").
    ask_decision: async (args) =>
      guarded(async () => ok(await vault.askDecision({ ...args, askedBy: accessor(args.askedBy) }))),
    get_decision: async ({ id }) => guarded(() => ok(vault.getDecision(id))),
    list_decisions: async (args) => guarded(() => ok(vault.listDecisions(args))),
    answer_decision: async (args) =>
      guarded(async () => ok(await vault.answerDecision({ ...args, by: accessor(args.by) }))),

    create_task: async (args) =>
      guarded(async () => {
        const outcome = await vault.createTask(args);
        if (!outcome.ok) {
          if ("conflict" in outcome) return conflict(outcome.conflict);
          if ("fields" in outcome) return conflict(outcome.fields);
          return fail(outcome.invalid);
        }
        const saved = outcome.task;
        return ok({
          ...compactMeta(saved),
          ...(saved.createdAt !== undefined ? { createdAt: saved.createdAt } : {}),
          ...(saved.updatedAt !== undefined ? { updatedAt: saved.updatedAt } : {}),
          filePath: saved.filePath,
          ...(saved.fields ? { fields: saved.fields } : {}),
          ...createTaskResultFields(outcome),
        });
      }),
  };

  // ------------------------------------------------- registrations (from contracts)

  for (const tool of MCP_TOOLS as readonly McpToolDef[]) {
    // The handlers map ties each tool name to its contract input type; at this
    // generic iteration site TS cannot correlate the union members, so widen once.
    const handler = handlers[tool.name] as (args: Record<string, unknown>) => Promise<ToolResult>;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema.shape,
        annotations: { title: tool.title, ...tool.annotations },
      },
      async (args: Record<string, unknown>) => {
        // A git vault: see what other processes committed before every call.
        try {
          await vault.refresh();
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
        return handler(args);
      },
    );
  }

  // ------------------------------------------------------------ resources

  server.registerResource(
    "concept",
    new ResourceTemplate("brainz://concept/{id}", {
      list: async () => ({
        resources: vault.listConcepts().map((c) => ({
          uri: `brainz://concept/${c.id}`,
          name: c.title,
          description: `${c.type} — ${c.id}`,
          mimeType: "text/markdown",
        })),
      }),
    }),
    {
      title: "Vault concept",
      description: "Markdown source of a concept note in the Brainz vault.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const id = String(variables.id ?? "");
      const concept = vault.getConcept(id);
      if (!concept) throw new Error(`no concept with id "${id}"`);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: `# ${concept.title}\n\n${concept.body}`,
          },
        ],
      };
    },
  );

  return server;
}
