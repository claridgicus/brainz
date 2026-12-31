/**
 * Remote MCP server over a vault's Durable Object.
 *
 * Tool names/descriptions/schemas come from MCP_TOOLS in @brainz/contracts —
 * the same registry @brainz/mcp-server (stdio) iterates; only the handlers
 * differ (they call the VaultDO instead of a local Vault). Same handler-map
 * pattern, same wire shapes (tests parse responses with the contract
 * outputSchema).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MCP_TOOLS,
  MULTI_VAULT_MCP_TOOLS,
  MULTI_VAULT_ROUTING_ARG,
  PUBLIC_VAULT_READ_TOOL_NAMES,
  withVaultRoutingArg,
  type CloudMcpToolDef,
  type ConnectedVault,
  type ListVaultsOutput,
  type McpToolDef,
  type McpToolInput,
  type McpToolName,
  type OAuthMcpToolDef,
  type VaultRole,
} from "@brainz/contracts";
import type { ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import {
  ONBOARDING_NOTICE,
  ONBOARDING_NUDGE,
  ONBOARDING_SUMMARY_ID,
  SYNC_STALENESS_NOTICE,
  SYNC_STALENESS_NUDGE,
  TASK_COMPLETE_NOTICE,
  computeCoverage,
  createTaskResultFields,
  showsDone,
  isSyncStale,
  onboardingPlaybook,
  serverInstructions,
  sessionHookPlaybook,
  syncPlaybook,
} from "@brainz/engine";
import { redactAccess, syntheticFilePath } from "./do-helpers";
import { VaultDoError, type VaultClient } from "./vault-client";
import type { WireConcept } from "./vault-do";

export const SERVER_NAME = "brainz-cloud";
export const SERVER_VERSION = "0.2.0";

/**
 * Coverage gate for `onboard {action:"complete"}`: reject completion when more
 * than this fraction of the caller's reported source areas have zero concepts.
 * At >40% uncovered the graph is too thin to seal — keep indexing first.
 */
export const THIN_COVERAGE_UNCOVERED_FRACTION = 0.4;

type TextContent = { type: "text"; text: string };
export type ToolResult = { content: TextContent[]; isError?: boolean };

export function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** upsert_concept / PUT concept with `baseCommit` on a cloud vault (contracts 40). */
export const CLOUD_BASE_COMMIT_UNSUPPORTED =
  "baseCommit is not supported on cloud vaults yet (it needs the git-backed store); omit it";

export function fail(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: `Error: ${message}` }] };
}

/** Never throw across the MCP boundary — errors become isError results. */
export async function guarded(fn: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    // A typed refusal from the VaultDO keeps its details as JSON after the
    // error line (SPEC.md "Task workflows"): fieldErrors, or from/to/allowed.
    if (err instanceof VaultDoError && err.details) {
      return {
        isError: true,
        content: [{ type: "text", text: `Error: ${err.message}\n${JSON.stringify({ error: err.message, ...err.details }, null, 2)}` }],
      };
    }
    return fail(err instanceof Error ? err.message : String(err));
  }
}

type ToolHandlers = {
  [N in McpToolName]: (args: McpToolInput<N>) => Promise<ToolResult>;
};

/**
 * What an extra tool's handler gets besides its arguments: a way to send a
 * notification on the call's own response stream (the server is stateless,
 * so there is no standing stream; `create_vault` uses it for
 * `notifications/tools/list_changed`).
 */
export interface ToolCallContext {
  sendNotification(notification: ServerNotification): Promise<void>;
}

/**
 * A cloud-only tool registration: contract def (CLOUD_MCP_TOOLS,
 * OAUTH_MCP_TOOLS or AGENT_KEY_MCP_TOOLS) + handler.
 */
export interface ExtraTool {
  readonly def: CloudMcpToolDef | OAuthMcpToolDef;
  handler(args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolResult>;
}

export interface McpServerHooks {
  /**
   * Called when `onboard {action: "complete"}` succeeds — mirrors the DO's
   * onboarded state into the D1 control plane (vault.onboarded_at). Failures
   * must not fail the tool call; the DO meta is the tool-facing source of truth.
   */
  onOnboarded?: (onboardedAt: Date) => Promise<void>;
  /**
   * Called when a sync point is recorded — at `onboard {complete}` (the initial
   * baseline) and every `sync {complete}` — to mirror last_synced_at into the D1
   * control-plane column. Failures must not fail the tool call; the DO meta is
   * the tool-facing source of truth.
   */
  onSynced?: (lastSyncedAt: Date) => Promise<void>;
  /**
   * Cloud-only tools registered ALONGSIDE the vault tools (e.g. `claim` from
   * CLOUD_MCP_TOOLS, `create_vault` from AGENT_KEY_MCP_TOOLS — account
   * concerns that only exist on Brainz Cloud). The route supplies the wired
   * handlers; the local stdio server never sees these. Handlers must follow
   * the isError convention (use `guarded`).
   */
  extraTools?: readonly ExtraTool[];
  /**
   * Tools that act on the signed-in USER's account rather than this vault
   * (`create_vault` from OAUTH_MCP_TOOLS). Unlike `extraTools` they are
   * registered even with `only`: an OAuth viewer may still create a vault of
   * their own. The public-token server never passes any.
   */
  accountTools?: readonly ExtraTool[];
  /**
   * Restrict the registered vault tools to this allow-list (public vaults):
   * a VIEWER-scoped public-token connection gets ONLY the read tools
   * (PUBLIC_VAULT_READ_TOOL_NAMES). When set, WRITE tools are never registered,
   * so they cannot be invoked at all — the viewer role is enforced by absence,
   * not a runtime check. `extraTools` are also skipped (no claim on the public
   * surface). Omit for the full authenticated (editor-equivalent) surface.
   */
  only?: readonly McpToolName[];
  /**
   * Vault tools to leave unregistered (directory surfaces): OAuth connections
   * pass DIRECTORY_HIDDEN_TOOL_NAMES so `session_hook` is never offered to a
   * hosted chat client. Applied after `only`.
   */
  exclude?: readonly McpToolName[];
  /**
   * How the onboarding/staleness notice on search_concepts and get_context,
   * and the `reminder` on complete_task, read. "directive" (the default, `bz_`
   * keys) names the tool to call; "neutral" (directory surfaces: OAuth and public-vault
   * connections) states the fact only, because directory review rejects
   * results that tell the model to call a tool the user didn't ask for.
   */
  notices?: "directive" | "neutral";
  /**
   * Who this connection's reads are recorded against (SPEC.md "Last
   * accessed"): the bz_ key's name, the OAuth user's name. A call's own
   * `accessedBy` (get_concept / get_context) wins. Omit it (the public-token
   * surface) and reads record no access at all: an anonymous viewer never
   * writes to the vault, not even side metadata.
   */
  accessor?: () => Promise<string>;
  /**
   * The authenticated caller as a stable id (`user:<id>` / `key:<id>`),
   * recorded as a transition's `actor` next to the advisory `by` label
   * (SPEC-CLOUD.md "Task workflows"). Never taken from tool arguments.
   */
  actor?: string;
  /**
   * Strip lastAccessedAt / lastAccessedBy from every result (the public-token
   * surface): anonymous viewers never see who read a concept, or when.
   */
  redactAccess?: boolean;
}

/**
 * The vault-tool handlers over one vault's DO (every MCP_TOOLS entry). Shared
 * by the single-vault server and the multi-vault server, which builds one set
 * per vault a call routes to.
 */
function vaultToolHandlers(vault: VaultClient, hooks: McpServerHooks): ToolHandlers {
  const isOnboarded = async (): Promise<boolean> =>
    (await vault.onboarding()).onboardedAt !== null;

  /** The connection's authenticated caller, sent with every write that can move a task. */
  const actor = hooks.actor ? { actor: hooks.actor } : {};

  /**
   * The one-line nudge to prefix on search/context results, or null for none.
   * Onboarding takes precedence (you can't be stale before onboarding); an
   * onboarded-but-stale vault (last sync older than the threshold) gets the
   * sync nudge instead. A nudge, not a wall — the two never stack. Directory
   * surfaces get the neutral wording (hooks.notices).
   */
  const neutral = hooks.notices === "neutral";

  /**
   * The public surface refuses `notAccessedSince`: answering it would let a
   * link holder binary-search when each concept was last read.
   */
  const NO_ACCESS_FILTER =
    "notAccessedSince is not available on a public vault (access times are not shared publicly)";

  /** The label a read records, or undefined when this surface records none. */
  const accessorFor = async (accessedBy?: string): Promise<string | undefined> => {
    if (!hooks.accessor) return undefined;
    return accessedBy?.trim() || (await hooks.accessor());
  };
  const nudgeNotice = async (): Promise<string | null> => {
    const [{ onboardedAt }, { lastSyncedAt }] = await Promise.all([
      vault.onboarding(),
      vault.syncState(),
    ]);
    if (onboardedAt === null) return neutral ? ONBOARDING_NOTICE : ONBOARDING_NUDGE;
    // Fall back to onboardedAt as the baseline if last_synced_at was never set
    // (a vault onboarded before sync shipped) so staleness is measured from a
    // real point, not treated as "never synced".
    if (isSyncStale(true, lastSyncedAt ?? onboardedAt)) {
      return neutral ? SYNC_STALENESS_NOTICE : SYNC_STALENESS_NUDGE;
    }
    return null;
  };

  const handlers: ToolHandlers = {
    search_concepts: async ({ query, mode, product, tags, type, limit, notAccessedSince, includeDone }) =>
      guarded(async () => {
        if (hooks.redactAccess && notAccessedSince !== undefined) return fail(NO_ACCESS_FILTER);
        const hideDone = !showsDone({ includeDone });
        const [{ hits }, notice] = await Promise.all([
          vault.search({ query, mode, product, tags, type, limit, notAccessedSince, hideDone }),
          nudgeNotice(),
        ]);
        // Nudge, not a wall: un-onboarded → onboarding nudge; stale → sync nudge.
        return ok({ ...(notice ? { notice } : {}), hits });
      }),

    get_concept: async ({ id, accessedBy }) =>
      guarded(async () => {
        const by = await accessorFor(accessedBy);
        const { concept } = await vault.getConcept(id, {
          decisions: true,
          ...(by === undefined ? {} : { accessedBy: by }),
        });
        if (!concept) {
          return fail(
            `no concept with id "${id}" — use search_concepts or list_concepts to find valid ids`,
          );
        }
        const {
          neighbors,
          body,
          createdAt,
          updatedAt,
          decisions,
          decisionsTotal,
          decisionsSince,
          decisionsAckedAt,
          ...meta
        } = concept;
        return ok({
          ...meta,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          filePath: syntheticFilePath(concept.id),
          body,
          neighbors,
          // Tasks: the decisions they inherit (SPEC.md "Decision flow").
          ...(decisions !== undefined ? { decisions, decisionsTotal, decisionsSince } : {}),
          ...(decisionsAckedAt !== undefined ? { decisionsAckedAt } : {}),
        });
      }),

    get_related: async ({ id, depth, limit, relations }) =>
      guarded(async () => {
        try {
          const result = await vault.related({ id, depth, limit, relations });
          return ok(result);
        } catch (err) {
          if (err instanceof VaultDoError && err.status === 404) return fail(err.message);
          throw err;
        }
      }),

    get_context: async ({ query, ids, product, depth, tokenBudget, accessedBy, includeDone }) =>
      guarded(async () => {
        if (!query && (!ids || ids.length === 0)) {
          return fail("get_context requires at least one of `query` or `ids`");
        }
        const by = await accessorFor(accessedBy);
        const [bundle, notice] = await Promise.all([
          vault.context({
            query,
            ids,
            product,
            depth,
            tokenBudget,
            hideDone: !showsDone({ includeDone }),
            ...(by === undefined ? {} : { accessedBy: by }),
          }),
          nudgeNotice(),
        ]);
        // Two-block convention (GET_CONTEXT_CONTENT_BLOCKS in @brainz/contracts):
        // markdown briefing first, then the JSON footer. Un-onboarded vaults get
        // the onboarding nudge; onboarded-but-stale vaults get the sync nudge
        // (never both) atop the markdown.
        const markdown =
          notice && bundle.markdown ? `${notice}\n\n${bundle.markdown}` : bundle.markdown;
        const footer = JSON.stringify({
          included: bundle.included.map((c) => c.id),
          truncated: bundle.truncated,
          approxTokens: bundle.approxTokens,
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
        // Optimistic concurrency needs commits: local git vaults only until the
        // VaultDO stores vaults in git (contracts 40).
        if (baseCommit !== undefined) return fail(CLOUD_BASE_COMMIT_UNSUPPORTED);
        const { concept, warning, suggestedScopes, suggestedLinks, autoLinked } = await vault.upsertConcept({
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
        }, actor);
        return ok({
          id: concept.id,
          title: concept.title,
          type: concept.type,
          status: concept.status,
          ...(concept.product !== undefined ? { product: concept.product } : {}),
          tags: concept.tags,
          ...(concept.codeAreas !== undefined ? { codeAreas: concept.codeAreas } : {}),
          ...(concept.taskStatus !== undefined ? { taskStatus: concept.taskStatus } : {}),
          ...(concept.takenBy !== undefined ? { takenBy: concept.takenBy } : {}),
          ...(concept.takenAt !== undefined ? { takenAt: concept.takenAt } : {}),
          ...(concept.doneAt !== undefined ? { doneAt: concept.doneAt } : {}),
          ...(concept.startDate !== undefined ? { startDate: concept.startDate } : {}),
          ...(concept.endDate !== undefined ? { endDate: concept.endDate } : {}),
          ...(concept.estimate !== undefined ? { estimate: concept.estimate } : {}),
          filePath: syntheticFilePath(concept.id),
          ...(concept.fields !== undefined ? { fields: concept.fields } : {}),
          // A decision linked to nothing (SPEC.md "Decision flow").
          ...(warning !== undefined
            ? { warning, ...(suggestedLinks ? { suggestedLinks } : { suggestedScopes: suggestedScopes ?? [] }) }
            : {}),
          ...(autoLinked ? { autoLinked } : {}),
        });
      }),

    delete_concept: async ({ id, reparentTo }) =>
      guarded(async () => {
        // Idempotent: the DO returns deleted:false for a missing id (no throw),
        // so a repeat/typo delete is a clean no-op success, not an error. A
        // delete that would orphan a neighbour is refused (orphan invariant).
        const { deleted, reparented } = await vault.deleteConcept(id, reparentTo ? { reparentTo } : {});
        return ok({ deleted, id, ...(reparented ? { reparented } : {}) });
      }),

    link_concepts: async ({ from, to, relation }) =>
      guarded(async () => {
        try {
          const result = await vault.link({ from, to, relation });
          return ok(result);
        } catch (err) {
          if (err instanceof VaultDoError && err.status === 404) return fail(err.message);
          throw err;
        }
      }),

    list_concepts: async ({ product, type, tag, notAccessedSince, taskStatus, includeDone }) =>
      guarded(async () => {
        if (hooks.redactAccess && notAccessedSince !== undefined) return fail(NO_ACCESS_FILTER);
        const hideDone = !showsDone({ includeDone, taskStatus });
        const result = await vault.list({ product, type, tag, notAccessedSince, taskStatus, hideDone });
        return ok(result);
      }),

    vault_stats: async () =>
      guarded(async () => {
        const { concepts, edges, products, tags, byType, onboarded, openTasks, orphans, orphanIds, embeddings, lastDreamAt } =
          await vault.stats();
        // keywordIndex is intentionally dropped: vault_stats' contract shape is strict.
        return ok({
          concepts,
          edges,
          products,
          tags,
          byType,
          onboarded,
          openTasks,
          orphans,
          orphanIds,
          embeddings,
          ...(lastDreamAt !== undefined ? { lastDreamAt } : {}),
        });
      }),

    onboard: async ({ action, productName, repoHint, summary, areaList }) =>
      guarded(async () => {
        if (action === "start") {
          const { onboardedAt } = await vault.onboarding();
          // Idempotent start: an already-onboarded vault must NOT get a fresh
          // playbook — re-running the indexing playbook risks blindly
          // duplicating concepts. Return a guard notice pointing at the update
          // paths instead (SPEC-CLOUD.md: "onboarding once per project").
          if (onboardedAt !== null) {
            const parsed = new Date(onboardedAt);
            const date = Number.isNaN(parsed.getTime())
              ? onboardedAt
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
          // Guard against the "onboarded but empty" dead state: completing over
          // an empty graph would permanently silence the nudge with nothing
          // indexed. Refuse, and surface quality signals on success so callers
          // can judge whether the graph is actually worth sealing.
          const [{ concepts: conceptCount, byType }, { concepts }] = await Promise.all([
            vault.stats(),
            vault.list(),
          ]);
          if (conceptCount === 0) {
            return fail(
              "cannot complete onboarding: the vault has no concepts — index the product first",
            );
          }
          const conceptsLackingCodeAreas = concepts.filter(
            (c) => !c.codeAreas || c.codeAreas.length === 0,
          ).length;
          const hasDomainConcepts = (byType.domain ?? 0) > 0;
          // Coverage gate: if the caller reported its source areas, refuse to
          // seal a thin graph (too many areas with zero concepts). Without an
          // areaList we can't judge — warn instead of hard-blocking (empty
          // vault is already guarded above).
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
          const { concept } = await vault.upsertConcept({
            id: ONBOARDING_SUMMARY_ID,
            title: "Product onboarding summary",
            type: "spec",
            body: summary.trim(),
          }, { lifecycle: true });
          const onboardedAt = new Date();
          await vault.setOnboardedAt(onboardedAt.toISOString());
          // Onboarding IS the initial sync point — stamp last_synced_at now so
          // the staleness clock starts here, not from "never synced".
          await vault.setLastSyncedAt(onboardedAt.toISOString());
          // Mirror both into the D1 control plane; never fail the tool call on it.
          await hooks.onOnboarded?.(onboardedAt).catch(() => {});
          await hooks.onSynced?.(onboardedAt).catch(() => {});
          return ok({
            ok: true,
            onboarded: true,
            summaryConceptId: concept.id,
            conceptCount,
            conceptsLackingCodeAreas,
            hasDomainConcepts,
            byType,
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
        const { concepts: conceptCount, byType, onboarded } = await vault.stats();
        if (areaList && areaList.length > 0) {
          const { concepts } = await vault.list();
          const { covered, uncovered, coveragePct } = computeCoverage(concepts, areaList);
          return ok({
            onboarded,
            conceptCount,
            byType,
            coverage: { covered, uncovered, coveragePct },
          });
        }
        return ok({ onboarded, conceptCount, byType });
      }),

    sync: async ({ action, productName, summary, areaList, changedPaths }) =>
      guarded(async () => {
        if (action === "start") {
          // Sync start hands out the DRIFT playbook (diff since last sync →
          // update stale → index new), scoped to change — NOT the full onboard
          // playbook. It embeds a coverage map when an areaList is supplied.
          const [{ onboardedAt }, { lastSyncedAt }, { concepts }] = await Promise.all([
            vault.onboarding(),
            vault.syncState(),
            vault.list(),
          ]);
          const playbook = syncPlaybook({
            productName,
            onboarded: onboardedAt !== null,
            lastSyncedAt: lastSyncedAt ?? onboardedAt,
            areaList,
            concepts,
            changedPaths,
          });
          return { content: [{ type: "text", text: playbook }] };
        }
        if (action === "complete") {
          if (!summary?.trim()) {
            return fail('sync {action: "complete"} requires a non-empty `summary`');
          }
          const [{ concepts: conceptCount, byType }, { concepts }] = await Promise.all([
            vault.stats(),
            vault.list(),
          ]);
          // Guard the same "sealed but empty" dead state as onboard complete.
          if (conceptCount === 0) {
            return fail(
              "cannot complete sync: the vault has no concepts — onboard the product first",
            );
          }
          const conceptsLackingCodeAreas = concepts.filter(
            (c) => !c.codeAreas || c.codeAreas.length === 0,
          ).length;
          // Coverage-gate the seal exactly like onboard complete: with an
          // areaList, refuse if the graph went too thin (drift left gaps).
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
          // Append (never overwrite) this sync note to the running sync log on
          // the product-onboarding-summary concept.
          const lastSyncedAt = new Date();
          const stamp = lastSyncedAt.toISOString();
          const { concept: existing } = await vault.getConcept(ONBOARDING_SUMMARY_ID);
          const prior = existing?.body?.trimEnd();
          const note = `## Sync ${stamp}\n\n${summary.trim()}`;
          const body = prior ? `${prior}\n\n${note}\n` : `${note}\n`;
          const { concept } = await vault.upsertConcept({
            id: ONBOARDING_SUMMARY_ID,
            title: "Product onboarding summary",
            type: "spec",
            body,
          }, { lifecycle: true });
          await vault.setLastSyncedAt(stamp);
          // Mirror into the D1 control plane; never fail the tool call on it.
          await hooks.onSynced?.(lastSyncedAt).catch(() => {});
          return ok({
            ok: true,
            lastSyncedAt: stamp,
            summaryConceptId: concept.id,
            conceptCount,
            conceptsLackingCodeAreas,
            byType,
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
        const [{ concepts: conceptCount, byType, onboarded }, { onboardedAt }, { lastSyncedAt }] =
          await Promise.all([vault.stats(), vault.onboarding(), vault.syncState()]);
        const baseline = lastSyncedAt ?? onboardedAt;
        const stale = isSyncStale(onboarded, baseline);
        let coverage: { covered: string[]; uncovered: string[]; coveragePct: number } | undefined;
        if (areaList && areaList.length > 0) {
          const { concepts } = await vault.list();
          const c = computeCoverage(concepts, areaList);
          coverage = { covered: c.covered, uncovered: c.uncovered, coveragePct: c.coveragePct };
        }
        return ok({
          onboarded,
          lastSyncedAt: baseline,
          stale,
          conceptCount,
          byType,
          ...(coverage ? { coverage } : {}),
        });
      }),

    // Session-hook convention (SESSION_HOOK_CONTENT in @brainz/contracts): ONE
    // markdown text block — the playbook the calling agent applies to its own
    // harness. Stateless: Brainz can't write to the caller's repo.
    session_hook: async ({ client, serverName }) =>
      guarded(async () => ({
        content: [{ type: "text", text: sessionHookPlaybook({ client, serverName }) }],
      })),

    // Dreaming: the VaultDO runs the sweep (alarm-driven nightly, or now via
    // "run"); the tool only routes the action.
    dream: async ({ action, id, limit, proposals, ...settings }) =>
      guarded(async () => {
        if (action === "run") return ok(await vault.dreamRun());
        if (action === "apply") {
          if (!id) return fail('dream {action: "apply"} requires the dream `id`');
          return ok(await vault.dreamApply(id, proposals, actor));
        }
        if (action === "diary") return ok(await vault.dreamDiary(limit ?? 10));
        if (action === "revert") {
          if (!id) return fail('dream {action: "revert"} requires the dream `id`');
          return ok(await vault.dreamRevert(id, actor));
        }
        if (action === "configure") return ok(await vault.dreamConfigure(settings));
        return ok(await vault.dreamStatus());
      }),

    list_tasks: async ({ taskStatus, state, domain, includeDone }) =>
      guarded(async () => {
        const result = await vault.listTasks({ taskStatus, state, domain, includeDone: includeDone === true });
        return ok(result);
      }),

    // Task workflows (SPEC.md "Task workflows"): a refused move keeps its
    // allowed list (guarded passes VaultDoError details through).
    transition_task: async ({ id, to, note, by }) =>
      guarded(async () => {
        const label = by?.trim() || (hooks.accessor ? await hooks.accessor() : undefined);
        const { task, from, to: entered } = await vault.transitionTask({
          id,
          to,
          ...(note !== undefined ? { note } : {}),
          ...(label ? { by: label } : {}),
          ...actor,
        });
        return ok({ task: laneTaskMeta(task), from, to: entered });
      }),

    burndown: async ({ scope, from, to, bucket, unit, staleAfterHours, metrics }) =>
      guarded(async () => {
        try {
          return ok(await vault.burndown({ scope, from, to, bucket, unit, staleAfterHours, metrics }));
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    // Task event feed + lane state (SPEC.md "Task event feed", "Orchestration protocol").
    task_events: async ({ since, limit, tags, epic }) =>
      guarded(async () => {
        try {
          return ok(await vault.taskFeed({ since, limit, tags, epic }));
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    set_lane: async ({ id, lane, state }) =>
      guarded(async () => {
        try {
          const { task } = await vault.setLane({ id, lane, state });
          return ok({ task: laneTaskMeta(task) });
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    clear_lane: async ({ id }) =>
      guarded(async () => {
        try {
          const { task } = await vault.clearLane({ id });
          return ok({ task: laneTaskMeta(task) });
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    take_task: async ({ id, takenBy, requestId }) =>
      guarded(async () => {
        try {
          const result = await vault.takeTask({ id, takenBy, requestId, ...actor });
          return ok(result);
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    ack_decisions: async ({ taskId, by }) =>
      guarded(async () => {
        try {
          const label = (await accessorFor(by)) ?? by;
          return ok(await vault.ackDecisions({ id: taskId, ...(label !== undefined ? { by: label } : {}) }));
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    // Decision requests (SPEC.md "Decision requests"): a refusal keeps its
    // code and standing decision (guarded passes VaultDoError details through).
    ask_decision: async (args) =>
      guarded(async () => {
        const askedBy = args.askedBy ?? (hooks.accessor ? await hooks.accessor() : undefined);
        return ok(await vault.askDecision({ ...args, ...(askedBy ? { askedBy } : {}) }));
      }),

    get_decision: async ({ id }) => guarded(async () => ok(await vault.getDecision({ id }))),

    list_decisions: async (args) => guarded(async () => ok(await vault.listDecisions(args))),

    answer_decision: async (args) =>
      guarded(async () => {
        const by = args.by ?? (hooks.accessor ? await hooks.accessor() : undefined);
        return ok(await vault.answerDecision({ ...args, ...(by ? { by } : {}), ...actor }));
      }),

    complete_task: async ({ id, outcome }) =>
      guarded(async () => {
        try {
          const result = await vault.completeTask({ id, outcome, ...actor });
          // The VaultDO's reminder is the directive one; directory surfaces
          // get the neutral wording (hooks.notices).
          return ok(neutral ? { ...result, reminder: TASK_COMPLETE_NOTICE } : result);
        } catch (err) {
          if (err instanceof VaultDoError) return fail(err.message);
          throw err;
        }
      }),

    create_task: async (args) =>
      guarded(async () => {
        const outcome = await vault.createTask(args, actor);
        if (!outcome.ok) {
          // A refusal names the conflict, then carries it as JSON (SPEC.md "create_task guard").
          if ("conflict" in outcome) {
            return fail(`${outcome.conflict.error}\n${JSON.stringify(outcome.conflict, null, 2)}`);
          }
          if ("fields" in outcome) {
            return fail(`${outcome.fields.error}\n${JSON.stringify(outcome.fields, null, 2)}`);
          }
          return fail(outcome.invalid);
        }
        const concept = outcome.task;
        return ok({
          id: concept.id,
          title: concept.title,
          type: concept.type,
          status: concept.status,
          ...(concept.product !== undefined ? { product: concept.product } : {}),
          tags: concept.tags,
          ...(concept.codeAreas !== undefined ? { codeAreas: concept.codeAreas } : {}),
          ...(concept.taskStatus !== undefined ? { taskStatus: concept.taskStatus } : {}),
          ...(concept.takenBy !== undefined ? { takenBy: concept.takenBy } : {}),
          ...(concept.takenAt !== undefined ? { takenAt: concept.takenAt } : {}),
          ...(concept.doneAt !== undefined ? { doneAt: concept.doneAt } : {}),
          ...(concept.state !== undefined ? { state: concept.state } : {}),
          ...(concept.refs !== undefined ? { refs: concept.refs } : {}),
          ...(concept.createdAt !== undefined ? { createdAt: concept.createdAt } : {}),
          ...(concept.updatedAt !== undefined ? { updatedAt: concept.updatedAt } : {}),
          filePath: syntheticFilePath(concept.id),
          ...(concept.fields !== undefined ? { fields: concept.fields } : {}),
          ...createTaskResultFields(outcome),
        });
      }),
  };

  return handlers;
}

/** A stored task as set_lane / clear_lane return it (contracts taskMetaSchema): the wire concept without its body. */
function laneTaskMeta(concept: WireConcept): Omit<WireConcept, "body"> {
  const { body: _body, ...meta } = concept;
  return meta;
}

/** Build the MCP server for one vault (stateless: one per request). */
export function buildMcpServer(vault: VaultClient, hooks: McpServerHooks = {}): McpServer {
  // `instructions` ride the initialize response. Brainz Cloud sends the
  // NEUTRAL description (serverInstructions), never the directive session
  // primer: directory review rejects server text that steers the model. A
  // viewer-scoped connection gets the read-only variant.
  const server = new McpServer(
    {
      name: hooks.only ? `${SERVER_NAME}-public-read` : SERVER_NAME,
      version: SERVER_VERSION,
    },
    { instructions: serverInstructions({ readOnly: hooks.only !== undefined }) },
  );

  const handlers = vaultToolHandlers(vault, hooks);

  // Public (viewer) connections register ONLY the read allow-list; the write
  // tools never enter the server, so viewer scope is enforced by absence.
  const allow = hooks.only ? new Set<McpToolName>(hooks.only) : null;
  const exclude = new Set<McpToolName>(hooks.exclude ?? []);
  for (const tool of MCP_TOOLS as readonly McpToolDef[]) {
    if (allow && !allow.has(tool.name)) continue;
    if (exclude.has(tool.name)) continue;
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
        const result = await handler(args);
        return hooks.redactAccess ? redactResult(result) : result;
      },
    );
  }

  // Cloud-only extras (e.g. `claim`) — never part of MCP_TOOLS, and never
  // exposed to a viewer-scoped connection. Account tools are the user's own
  // (create_vault), so a viewer gets them too.
  registerExtraTools(server, allow ? [] : (hooks.extraTools ?? []));
  registerExtraTools(server, hooks.accountTools ?? []);

  return server;
}

function registerExtraTools(server: McpServer, extras: readonly ExtraTool[]): void {
  for (const extra of extras) {
    server.registerTool(
      extra.def.name,
      {
        title: extra.def.title,
        description: extra.def.description,
        inputSchema: extra.def.inputSchema.shape,
        annotations: { title: extra.def.title, ...extra.def.annotations },
      },
      async (args: Record<string, unknown>, sdkExtra: ToolCallContext) =>
        extra.handler(args ?? {}, { sendNotification: (n) => sdkExtra.sendNotification(n) }),
    );
  }
}

/**
 * Build the VIEWER-scoped MCP server for a public-vault token (public vaults):
 * the READ tools only (PUBLIC_VAULT_READ_TOOL_NAMES) over the vault's DO. No
 * write tools, no onboard, no task mutations, no claim — they are never
 * registered, so a public token literally cannot invoke them. Stateless: one
 * per request, exactly like buildMcpServer.
 */
export function buildPublicVaultMcpServer(vault: VaultClient): McpServer {
  // Directory surface (public tokens and OAuth viewers), and a viewer can't
  // call onboard/sync anyway: neutral notices.
  return buildMcpServer(vault, {
    only: PUBLIC_VAULT_READ_TOOL_NAMES,
    notices: "neutral",
    redactAccess: true,
  });
}

/** A tool result with the access fields removed from each JSON text block (see redactAccess). */
export function redactResult(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((block) => {
      let data: unknown;
      try {
        data = JSON.parse(block.text);
      } catch {
        return block; // markdown blocks (get_context) carry no access fields
      }
      const { value, changed } = redactAccess(data);
      return changed ? { ...block, text: JSON.stringify(value, null, 2) } : block;
    }),
  };
}

/** One vault a multi-vault connection may route to. */
export interface MultiVaultTarget {
  id: string;
  slug: string;
  name: string;
  /** The user's CURRENT role: a viewer vault accepts the read tools only. */
  role: VaultRole;
}

export interface MultiVaultServerOptions {
  /** The vaults the grant covers right now (never empty), in list order. */
  vaults: readonly MultiVaultTarget[];
  /** True for an "all my vaults" grant (reported by list_vaults). */
  includesFutureVaults: boolean;
  /** The DO client + D1 mirror hooks for a vault, built only when a call routes there. */
  open(vaultId: string): {
    client: VaultClient;
    hooks?: Pick<McpServerHooks, "onOnboarded" | "onSynced" | "accessor">;
  };
  /** Vault tools to leave unregistered (DIRECTORY_HIDDEN_TOOL_NAMES on OAuth). */
  exclude?: readonly McpToolName[];
  /** Account tools registered after the vault tools (`create_vault` on OAuth); no `vault` arg. */
  accountTools?: readonly ExtraTool[];
}

const READ_TOOLS: ReadonlySet<McpToolName> = new Set(PUBLIC_VAULT_READ_TOOL_NAMES);

/**
 * Resolve a `vault` argument against the connected vaults: an exact id first,
 * then a slug (slugs are unique per OWNER, so two connected vaults can share
 * one — then the id is required).
 */
export function resolveVaultArg(
  vaults: readonly MultiVaultTarget[],
  arg: unknown,
): { ok: true; vault: MultiVaultTarget } | { ok: false; message: string } {
  if (typeof arg !== "string" || arg === "") {
    return { ok: false, message: "`vault` is required: name one of the vaults from list_vaults" };
  }
  const byId = vaults.find((v) => v.id === arg);
  if (byId) return { ok: true, vault: byId };
  const bySlug = vaults.filter((v) => v.slug === arg);
  if (bySlug.length === 1) return { ok: true, vault: bySlug[0] };
  if (bySlug.length > 1) {
    return {
      ok: false,
      message: `more than one connected vault has the slug "${arg}"; pass its id instead (see list_vaults)`,
    };
  }
  return {
    ok: false,
    message: `this connection does not cover a vault "${arg}"; list_vaults lists the vaults it covers`,
  };
}

/**
 * Build the MULTI-VAULT MCP server for an OAuth grant covering several vaults
 * (SPEC-CLOUD.md "Multi-vault grants"). Every vault tool gains the REQUIRED
 * `vault` argument and routes to that vault's DO, and `list_vaults` names the
 * vaults. The role is checked per call: a write tool on a viewer vault is an
 * isError result. When every vault is viewer-only, only the read tools are
 * registered (as on a single viewer connection). Stateless: one per request.
 */
export function buildMultiVaultMcpServer(opts: MultiVaultServerOptions): McpServer {
  const readOnly = opts.vaults.every((v) => v.role === "viewer");
  const server = new McpServer(
    { name: readOnly ? `${SERVER_NAME}-multi-vault-read` : `${SERVER_NAME}-multi-vault`, version: SERVER_VERSION },
    { instructions: serverInstructions({ readOnly, multiVault: true }) },
  );

  const listVaults: ListVaultsOutput = {
    vaults: opts.vaults.map(
      (v): ConnectedVault => ({ id: v.id, slug: v.slug, name: v.name, role: v.role, readOnly: v.role === "viewer" }),
    ),
    includesFutureVaults: opts.includesFutureVaults,
  };
  const [listDef] = MULTI_VAULT_MCP_TOOLS;
  server.registerTool(
    listDef.name,
    {
      title: listDef.title,
      description: listDef.description,
      inputSchema: listDef.inputSchema.shape,
      annotations: { title: listDef.title, ...listDef.annotations },
    },
    async () => ok(listVaults),
  );

  // Handlers per vault, built on first use: a request touches one vault.
  const handlerCache = new Map<string, ToolHandlers>();
  const handlersFor = (vaultId: string): ToolHandlers => {
    let h = handlerCache.get(vaultId);
    if (!h) {
      const { client, hooks } = opts.open(vaultId);
      // OAuth-only server, so directory (neutral) notices.
      h = vaultToolHandlers(client, { ...hooks, notices: "neutral" });
      handlerCache.set(vaultId, h);
    }
    return h;
  };

  const exclude = new Set<McpToolName>(opts.exclude ?? []);
  for (const tool of MCP_TOOLS as readonly McpToolDef[]) {
    if (exclude.has(tool.name)) continue;
    if (readOnly && !READ_TOOLS.has(tool.name)) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: withVaultRoutingArg(tool.inputSchema).shape,
        annotations: { title: tool.title, ...tool.annotations },
      },
      async (args: Record<string, unknown>) =>
        guarded(async () => {
          const { [MULTI_VAULT_ROUTING_ARG]: vaultArg, ...rest } = args ?? {};
          const target = resolveVaultArg(opts.vaults, vaultArg);
          if (!target.ok) return fail(target.message);
          if (target.vault.role === "viewer" && !READ_TOOLS.has(tool.name)) {
            return fail(
              `vault "${target.vault.slug}" is read-only for you (viewer); ${tool.name} needs editor access`,
            );
          }
          const handler = handlersFor(target.vault.id)[tool.name] as (
            a: Record<string, unknown>,
          ) => Promise<ToolResult>;
          return handler(rest);
        }),
    );
  }

  registerExtraTools(server, opts.accountTools ?? []);

  return server;
}
