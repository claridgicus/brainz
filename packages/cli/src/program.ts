import type {
  CliContextJson,
  CliReindexJson,
  CliRelatedJson,
  CliSearchJson,
  CliShowJson,
  CliShowNeighbor,
  CliTransitionJson,
  CliWorkflowJson,
  DreamSettingsPatchWire,
} from "@brainz/contracts";
import {
  answerDecisionInputSchema,
  askDecisionInputSchema,
  BURNDOWN_METRIC_NAMES,
  burndownInputSchema,
  dreamSettingsPatchSchema,
  listDecisionsInputSchema,
} from "@brainz/contracts";
import type { BurndownResult, Concept, ConceptType, DecisionRequestView, SessionHookClient } from "@brainz/core";
import {
  claudeCodeSessionHook,
  createTaskResultFields,
  isSyncStale,
  onboardingPlaybook,
  SESSION_HOOK_CLIENTS,
  SESSION_PRIMER_PATH,
  sessionHookPlaybook,
  sessionInstructions,
  slugify,
  syncPlaybook,
  BurndownInputError,
  DecisionRequestError,
  UnknownScopeError,
  TaskFieldsError,
  TransitionError,
  WorkflowConfigError,
  Vault,
  gitStoreRequired,
  migrateVault,
} from "@brainz/core";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import pc from "picocolors";
import type { z } from "zod";
import { CliError } from "./errors.js";
import { resolvePackageBin, runBin } from "./spawn.js";
import { validateVault } from "./validate.js";

const CLI_VERSION = "0.1.0";
const CONCEPT_TYPES = [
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
const DEFAULT_WEB_PORT = 4680;

/** I/O seams so tests can drive the CLI in-process. Writers receive raw text. */
export interface CliIO {
  out(text: string): void;
  err(text: string): void;
  readStdin(): Promise<string>;
}

/** Mutable per-invocation state threaded through command actions. */
export interface Ctx extends CliIO {
  exitCode: number;
}

// --------------------------------------------------------------------- utils

async function readProcessStdin(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

function parsePositiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError("expected a positive integer");
  return n;
}

function parseList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function num(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) throw new InvalidArgumentError("expected a number");
  return n;
}

interface DreamCliOptions {
  limit: number;
  proposals?: string;
  enable?: boolean;
  disable?: boolean;
  cadence?: number;
  runHour?: string;
  mode?: string;
  phases?: string;
  minMerge?: number;
  minPromote?: number;
  minLink?: number;
  minContradiction?: number;
  minAttach?: number;
  maxMerges?: number;
  maxPromotions?: number;
  maxLinks?: number;
  maxContradictions?: number;
  maxAttach?: number;
  maxTouchFraction?: number;
  minTouchAllowance?: number;
  llmProvider?: string;
  llmModel?: string;
}

const DREAM_PHASES = ["merges", "promotions", "links", "contradictions", "attach"] as const;

/** `--proposals 0,2` → [0, 2]; `none` → []; omitted → undefined (all). */
function parseProposalList(value: string | undefined): number[] | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === "none") return [];
  return parseList(value).map((v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new CliError(`--proposals: "${v}" is not a proposal number`);
    return n;
  });
}

/** `brainz dream configure` flags → a settings patch, validated by the wire schema (same bounds as MCP/REST). */
function dreamPatchFromOptions(o: DreamCliOptions): DreamSettingsPatchWire {
  if (o.enable && o.disable) throw new CliError("pass --enable or --disable, not both");
  const pick = <T extends object>(obj: T): T | undefined =>
    Object.values(obj).some((v) => v !== undefined) ? obj : undefined;
  let phases: Record<string, boolean> | undefined;
  if (o.phases !== undefined) {
    const on = o.phases.trim() === "none" ? [] : parseList(o.phases);
    const unknown = on.filter((p) => !(DREAM_PHASES as readonly string[]).includes(p));
    if (unknown.length > 0) {
      throw new CliError(`--phases: unknown phase ${unknown.join(", ")} — use ${DREAM_PHASES.join(", ")}`);
    }
    phases = Object.fromEntries(DREAM_PHASES.map((p) => [p, on.includes(p)]));
  }
  const raw = {
    enabled: o.enable ? true : o.disable ? false : undefined,
    cadenceHours: o.cadence,
    runHourUtc: o.runHour === undefined ? undefined : o.runHour.trim() === "none" ? null : Number(o.runHour),
    mode: o.mode,
    phases,
    thresholds: pick({
      merge: o.minMerge,
      promote: o.minPromote,
      link: o.minLink,
      contradiction: o.minContradiction,
      attach: o.minAttach,
    }),
    caps: pick({
      maxMerges: o.maxMerges,
      maxPromotions: o.maxPromotions,
      maxLinks: o.maxLinks,
      maxContradictions: o.maxContradictions,
      maxAttach: o.maxAttach,
    }),
    lossRail: pick({ maxTouchFraction: o.maxTouchFraction, minTouchAllowance: o.minTouchAllowance }),
    llm: pick({
      provider: o.llmProvider,
      model: o.llmModel === undefined ? undefined : o.llmModel.trim() === "none" ? null : o.llmModel,
    }),
  };
  const parsed = dreamSettingsPatchSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CliError(`dream configure: ${issue?.path.join(".") || "settings"} — ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

function flattenSnippet(text: string, maxLen = 72): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= maxLen ? flat : `${flat.slice(0, maxLen)}…`;
}

function pad(text: string, width: number): string {
  return text.padEnd(width);
}

interface Globals {
  vaultDir: string;
  json: boolean;
}

function getGlobals(cmd: Command): Globals {
  const opts = cmd.optsWithGlobals<{ vault?: string; json?: boolean }>();
  return { vaultDir: path.resolve(opts.vault ?? process.cwd()), json: Boolean(opts.json) };
}

/** Allow `--vault`/`--json` both before and after the subcommand name. */
function withGlobals(cmd: Command): Command {
  return cmd
    .option("--vault <dir>", "vault directory (default: current directory)")
    .option("--json", "emit machine-readable JSON on stdout");
}

function requireVault(dir: string): void {
  if (
    fs.existsSync(path.join(dir, "brainz.config.json")) ||
    fs.existsSync(path.join(dir, "concepts"))
  ) {
    return;
  }
  throw new CliError(`not a brainz vault: ${dir} (run \`brainz init\` to create one)`);
}

async function withVault<T>(dir: string, fn: (vault: Vault) => Promise<T>): Promise<T> {
  requireVault(dir);
  const vault = await Vault.open(dir);
  try {
    return await fn(vault);
  } finally {
    vault.close();
  }
}

/**
 * Install the Claude Code session-start hook under `dir`: write the primer
 * file and merge the hook entry into `.claude/settings.json`, preserving every
 * existing key/hook. Idempotent — returns whether settings had to change.
 */
async function installClaudeCodeHook(
  dir: string,
  serverName?: string,
): Promise<{ primerPath: string; settingsPath: string; settingsChanged: boolean }> {
  const primerPath = path.join(dir, SESSION_PRIMER_PATH);
  const settingsPath = path.join(dir, ".claude", "settings.json");

  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fsp.readFile(settingsPath, "utf8"));
    } catch {
      throw new CliError(`${settingsPath} is not valid JSON — fix it, then re-run`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new CliError(`${settingsPath} must contain a JSON object`);
    }
    settings = parsed as Record<string, unknown>;
  }
  const entry = claudeCodeSessionHook().hooks.SessionStart[0];
  const command = entry.hooks[0].command;
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new CliError(`${settingsPath}: "hooks" must be an object`);
  }
  const existing = hooks.SessionStart ?? [];
  if (!Array.isArray(existing)) {
    throw new CliError(`${settingsPath}: "hooks.SessionStart" must be an array`);
  }
  const present = existing.some((group: { hooks?: { command?: string }[] } | null) =>
    Array.isArray(group?.hooks) && group.hooks.some((h) => h?.command === command),
  );
  // Settings validated — only now touch the repo, so a refusal leaves no half-install.
  await fsp.mkdir(path.dirname(primerPath), { recursive: true });
  await fsp.writeFile(primerPath, `${sessionInstructions({ serverName })}\n`, "utf8");
  if (!present) {
    settings.hooks = { ...hooks, SessionStart: [...existing, entry] };
    await fsp.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  }
  return { primerPath, settingsPath, settingsChanged: !present };
}

function printJson(ctx: Ctx, value: unknown): void {
  ctx.out(`${JSON.stringify(value, null, 2)}\n`);
}

/** Neighbor row for `show` — the contract's shape; `title: null` → pending concept. */
type NeighborInfo = CliShowNeighbor;

function neighborsOf(vault: Vault, id: string): NeighborInfo[] {
  const neighbors: NeighborInfo[] = [];
  for (const edge of vault.edges()) {
    if (edge.from === id) {
      neighbors.push({
        direction: "out",
        relation: edge.relation,
        id: edge.to,
        title: vault.getConcept(edge.to)?.title ?? null,
      });
    } else if (edge.to === id) {
      neighbors.push({
        direction: "in",
        relation: edge.relation,
        id: edge.from,
        title: vault.getConcept(edge.from)?.title ?? null,
      });
    }
  }
  return neighbors;
}

/** Current typed relations of a concept (so `add --part-of` keeps the others). */
function relationsOf(vault: Vault, id: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of vault.edges()) {
    if (e.from !== id || e.relation === "references") continue;
    (out[e.relation] ??= []).push(e.to);
  }
  return out;
}

function parseDay(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new InvalidArgumentError("expected a day as YYYY-MM-DD");
  }
  return value;
}

/** `--fields '<json object>'`: typed concept values (SPEC.md "Typed concept schemas"). */
function parseFieldsJson(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new InvalidArgumentError("expected a JSON object, e.g. '{\"severity\": \"high\"}'");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidArgumentError("expected a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parseEstimate(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new InvalidArgumentError("expected a number >= 0");
  return n;
}

function fmtDay(isoTs: string | null): string {
  return isoTs ? isoTs.slice(0, 10) : "—";
}

function fmtHours(h: number | null): string {
  if (h === null) return "—";
  return h >= 48 ? `${(h / 24).toFixed(1)}d` : `${h.toFixed(1)}h`;
}

/** Human summary of a burndown result. */
export function renderBurndown(r: BurndownResult): string {
  const unit = r.window.unit === "points" ? "pts" : "tasks";
  const lines: string[] = [];
  const dates =
    r.scope.startDate || r.scope.endDate
      ? ` (${r.scope.startDate ?? "…"} → ${r.scope.endDate ?? "…"})`
      : "";
  lines.push(
    `${pc.bold(r.scope.title)}${r.scope.type ? pc.dim(` [${r.scope.type}]`) : ""}${pc.dim(dates)}`,
  );
  lines.push(
    `  ${r.totals.open} ${unit} remaining · ${r.totals.done} done · ${r.totals.taken} in progress · ${r.totals.scope} in scope` +
      (r.window.unit === "points" && r.totals.unestimated > 0
        ? pc.dim(` · ${r.totals.unestimated} unestimated`)
        : ""),
  );
  if (r.velocity) {
    lines.push(
      `  velocity: ${r.velocity.average ?? "—"} ${unit}/${r.velocity.by === "iteration" ? "iteration" : "week"}` +
        pc.dim(` over ${r.velocity.periods.length} period(s)`),
    );
  }
  if (r.projection) {
    const p = r.projection;
    const range =
      p.optimistic || p.pessimistic ? ` (range ${fmtDay(p.optimistic)} – ${fmtDay(p.pessimistic)})` : "";
    const track = p.onTrack === null ? "" : p.onTrack ? pc.green(" · on track") : pc.red(" · behind");
    lines.push(
      `  projected: ${fmtDay(p.likely)}${range}${track}${p.reason ? pc.dim(` — ${p.reason}`) : ""}`,
    );
  }
  if (r.scopeChanges && r.scopeChanges.length > 0) {
    const added = r.scopeChanges.filter((c) => c.change === "added").length;
    lines.push(`  scope changes: +${added} / -${r.scopeChanges.length - added}`);
  }
  if (r.stale && r.stale.length > 0) {
    lines.push(pc.yellow(`  stale claims (${r.stale.length}):`));
    for (const s of r.stale) {
      lines.push(`    ${pc.cyan(s.id)}  ${s.takenBy ?? "unassigned"}  ${fmtHours(s.ageHours)}`);
    }
  }
  if (r.agents && r.agents.length > 0) {
    const w = Math.max(5, ...r.agents.map((a) => a.agent.length));
    lines.push(pc.dim(`  ${pad("AGENT", w)}  HELD  DONE  LEAD    CYCLE   STALE`));
    for (const a of r.agents) {
      lines.push(
        `  ${pad(a.agent, w)}  ${pad(String(a.held), 4)}  ${pad(String(a.done), 4)}  ${pad(fmtHours(a.medianLeadHours), 6)}  ${pad(fmtHours(a.medianCycleHours), 6)}  ${a.stale}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

const SAMPLE_NOTE = `---
id: welcome
title: Welcome to Brainz
type: concept
tags: [meta]
status: active
---

This vault stores product knowledge as small, linked markdown concepts —
domains, features, stories, specs, workflows, decisions, constraints,
patterns, and glossary entries.

- Index an existing product with \`brainz onboard\` (prints the playbook an
  agent follows to map the codebase into concepts).
- Make agents use this vault by default with \`brainz hook --install\` (run in
  the code repo; adds a Claude Code session-start hook).
- Add concepts with \`brainz add "Title" --body "..."\` or by dropping \`.md\`
  files into \`concepts/\`.
- Link concepts with inline wiki-links (\`[[some-id]]\`) or typed
  \`relations:\` in frontmatter; \`code_areas:\` points at where the knowledge
  lives in the codebase.
- Retrieve knowledge with \`brainz search <query>\` or assemble an
  agent-ready bundle with \`brainz context --query <q>\`.
`;

// ------------------------------------------------------------------- program

export function buildProgram(ctx: Ctx): Command {
  const program = new Command();
  program
    .name("brainz")
    .description("Product knowledge vault for agent orchestration")
    .version(CLI_VERSION)
    .option("--vault <dir>", "vault directory", process.cwd())
    .option("--json", "emit machine-readable JSON on stdout", false)
    .exitOverride()
    .configureOutput({
      writeOut: (str) => ctx.out(str),
      writeErr: (str) => ctx.err(str),
    });

  // ---- init ----------------------------------------------------------------
  withGlobals(
    program
      .command("init [dir]")
      .description("scaffold a new vault (config, concepts/, sample note)"),
  )
    .option("--git", "put the new vault on git (its own repository; see `brainz migrate`)")
    .option("--standalone", "with --git, inside another git repository: give the vault its own repository")
    .action(async (dirArg: string | undefined, opts: { git?: boolean; standalone?: boolean }, cmd: Command) => {
    const g = getGlobals(cmd);
    const dir = dirArg ? path.resolve(dirArg) : g.vaultDir;
    const created: string[] = [];
    const skipped: string[] = [];

    await fsp.mkdir(path.join(dir, "concepts"), { recursive: true });
    const writeIfMissing = async (relPath: string, content: string): Promise<void> => {
      const full = path.join(dir, relPath);
      if (fs.existsSync(full)) {
        skipped.push(relPath);
        return;
      }
      await fsp.writeFile(full, content);
      created.push(relPath);
    };

    const config = { name: path.basename(dir), embedding: { provider: "cloudflare" } };
    await writeIfMissing("brainz.config.json", `${JSON.stringify(config, null, 2)}\n`);
    await writeIfMissing(path.join("concepts", "welcome.md"), SAMPLE_NOTE);
    await writeIfMissing(".gitignore", ".brainz/\n");
    let git: { commit: string | null; branch: string } | undefined;
    if (opts.git) {
      try {
        const r = await migrateVault(dir, { standalone: opts.standalone });
        git = { commit: r.commit, branch: r.branch };
      } catch (err) {
        throw new CliError(err instanceof Error ? err.message : String(err));
      }
    }

    if (g.json) {
      printJson(ctx, { dir, created, skipped, ...(git ? { git } : {}) });
      return;
    }
    ctx.out(`Initialized brainz vault in ${pc.bold(dir)}\n`);
    for (const f of created) ctx.out(`  ${pc.green("created")}  ${f}\n`);
    for (const f of skipped) ctx.out(`  ${pc.dim("skipped")}  ${f} (already exists)\n`);
    if (git) ctx.out(`  ${pc.green("git")}      branch ${git.branch}, commit ${git.commit?.slice(0, 12)}\n`);
    const inPlace = dir === process.cwd();
    const vaultFlag = inPlace ? "" : ` --vault ${dirArg ?? dir}`;
    ctx.out(
      [
        "",
        "Next steps:",
        ...(inPlace ? [] : [`  cd ${dirArg ?? dir}`]),
        `  brainz add "My First Concept" --body "..."${vaultFlag}`,
        `  brainz search welcome${vaultFlag}`,
        `  brainz context --query welcome${vaultFlag}`,
        `  brainz mcp${vaultFlag}    # expose the vault to agents over MCP`,
        "",
        "Semantic search uses Cloudflare Workers AI by default — set CLOUDFLARE_ACCOUNT_ID",
        "and CLOUDFLARE_API_TOKEN to enable it (without them, search is keyword-only).",
        "",
      ].join("\n"),
    );
  });

  // ---- add -----------------------------------------------------------------
  withGlobals(program.command("add <title>").description("create (or update) a concept note"))
    .addOption(new Option("--type <type>", "concept type").choices(CONCEPT_TYPES))
    .option("--product <product>", "product grouping key")
    .option("--tags <tags>", "comma-separated tags", parseList)
    .option(
      "--code-areas <paths>",
      "comma-separated codebase paths/globs this knowledge lives in",
      parseList,
    )
    .option("--body <markdown>", "note body (markdown)")
    .addOption(new Option("--stdin", "read note body from stdin").conflicts("body"))
    .option("--start <day>", "start day YYYY-MM-DD (iterations/milestones)", parseDay)
    .option("--end <day>", "end / target day YYYY-MM-DD (iterations/milestones)", parseDay)
    .option("--estimate <points>", "story points (tasks)", parseEstimate)
    .option("--part-of <ids>", "comma-separated part_of targets (e.g. an iteration)", parseList)
    .option("--allow-orphan", "admin / migration only: write even if it leaves a concept linked to nothing (logged)")
    .option("--fields <json>", "typed values as a JSON object (replaces the stored map)", parseFieldsJson)
    .action(
      async (
        title: string,
        opts: {
          fields?: Record<string, unknown>;
          type?: ConceptType;
          product?: string;
          tags?: string[];
          codeAreas?: string[];
          body?: string;
          stdin?: boolean;
          start?: string;
          end?: string;
          estimate?: number;
          partOf?: string[];
          allowOrphan?: boolean;
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        await withVault(g.vaultDir, async (vault) => {
          const body = opts.stdin ? await ctx.readStdin() : (opts.body ?? "");
          const existed = vault.getConcept(slugify(title)) !== null;
          const { autoLinked, rev: _rev, ...saved } = await vault.upsertConcept({
            title,
            body,
            type: opts.type,
            product: opts.product,
            tags: opts.tags,
            codeAreas: opts.codeAreas,
            startDate: opts.start,
            endDate: opts.end,
            estimate: opts.estimate,
            ...(opts.fields !== undefined ? { fields: opts.fields } : {}),
            ...(opts.partOf
              ? {
                  relations: {
                    ...relationsOf(vault, slugify(title)),
                    part_of: opts.partOf,
                  },
                }
              : {}),
          }, { allowOrphan: opts.allowOrphan === true });
          if (g.json) {
            // cliAddJsonSchema: the saved Concept, plus the auto-link when one was made.
            printJson(ctx, { ...(saved as Concept), ...(autoLinked ? { autoLinked } : {}) });
            return;
          }
          const relPath = path.relative(process.cwd(), saved.filePath);
          const linked = autoLinked ? ` (auto-linked ${autoLinked.relation} ${autoLinked.id})` : "";
          ctx.out(
            `${pc.green("✓")} ${existed ? "updated" : "created"} ${pc.cyan(saved.id)} → ${relPath}${linked}\n`,
          );
        });
      },
    );

  // ---- create-task ---------------------------------------------------------
  withGlobals(
    program
      .command("create-task <title>")
      .description("file a task (never overwrites; a similar task is refused with candidates)"),
  )
    .option("--body <markdown>", "task body (markdown)")
    .addOption(new Option("--stdin", "read the body from stdin").conflicts("body"))
    .option("--domain <id>", "domain concept the task is part_of")
    .option("--epic <id>", "epic concept the task is part_of")
    .option("--realizes <ids>", "comma-separated stories/features it realizes", parseList)
    .option("--governed-by <ids>", "comma-separated specs that govern it", parseList)
    .option("--tags <tags>", "comma-separated tags", parseList)
    .option("--code-areas <paths>", "comma-separated paths/globs where the work lands", parseList)
    .option("--duplicate-of <id>", "fold this report into an existing task instead")
    .option("--reopen", "with --duplicate-of: reopen that task if it is done")
    .option("--force", "create anyway: unique id, related_to the conflicting tasks")
    .option("--allow-orphan", "admin / migration only: create it even when it links to no existing concept (logged)")
    .option("--state <state>", "initial workflow state (an open state of the vault's workflow)")
    .option("--fields <json>", "typed values as a JSON object (checked against the task schema)", parseFieldsJson)
    .action(
      async (
        title: string,
        opts: {
          body?: string;
          stdin?: boolean;
          domain?: string;
          epic?: string;
          realizes?: string[];
          governedBy?: string[];
          tags?: string[];
          codeAreas?: string[];
          duplicateOf?: string;
          reopen?: boolean;
          force?: boolean;
          allowOrphan?: boolean;
          state?: string;
          fields?: Record<string, unknown>;
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        await withVault(g.vaultDir, async (vault) => {
          const body = opts.stdin ? await ctx.readStdin() : (opts.body ?? "");
          const outcome = await vault.createTask({
            ...(opts.fields !== undefined ? { fields: opts.fields } : {}),
            title,
            body,
            domain: opts.domain,
            epic: opts.epic,
            realizes: opts.realizes,
            governedBy: opts.governedBy,
            tags: opts.tags,
            codeAreas: opts.codeAreas,
            duplicateOf: opts.duplicateOf,
            reopen: opts.reopen,
            force: opts.force,
            ...(opts.state !== undefined ? { state: opts.state } : {}),
          }, { allowOrphan: opts.allowOrphan === true });
          if (!outcome.ok) {
            if ("fields" in outcome) {
              ctx.exitCode = 1;
              if (g.json) printJson(ctx, outcome.fields);
              else ctx.err(`${pc.red("✗")} ${outcome.fields.error}\n`);
              return;
            }
            if (!("conflict" in outcome)) throw new CliError(outcome.invalid);
            const c = outcome.conflict;
            ctx.exitCode = 1;
            if (g.json) {
              printJson(ctx, c);
              return;
            }
            ctx.err(`${pc.red("✗")} ${c.error}\n`);
            const rows =
              c.conflict === "exists"
                ? [`${c.existing.id}  ${c.existing.title}  (${c.existing.taskStatus ?? c.existing.type})`]
                : c.conflict === "similar"
                  ? c.candidates.map((x) => `${x.id}  ${x.title}  (${x.taskStatus ?? "open"}, ${x.score})`)
                  : c.suggestions.map((x) => `${x.id}  ${x.title}  (${x.type} → ${x.relation}, ${x.score})`);
            for (const r of rows) ctx.err(`  ${pc.cyan(r)}\n`);
            ctx.err(
              pc.dim(
                c.conflict === "unlinked"
                  ? "link it with --domain/--epic/--realizes/--governed-by naming an existing concept (or a [[wiki-link]] in the body)\n"
                  : "resolve with --duplicate-of <id> [--reopen] or --force\n",
              ),
            );
            return;
          }
          const result = {
            ...outcome.task,
            ...createTaskResultFields(outcome),
          };
          if (g.json) {
            printJson(ctx, result);
            return;
          }
          const verb =
            outcome.resolution === "merged"
              ? `merged into${outcome.reopened ? " (reopened)" : ""}`
              : outcome.resolution === "forced"
                ? `created (forced, related_to ${outcome.relatedTo?.join(", ")})`
                : outcome.unlinked
                  ? "created (unlinked: --allow-orphan)"
                  : "created";
          const linked = outcome.autoLinked ? ` (auto-linked ${outcome.autoLinked.relation} ${outcome.autoLinked.id})` : "";
          ctx.out(`${pc.green("✓")} ${verb} ${pc.cyan(outcome.task.id)}${linked}\n`);
        });
      },
    );

  // ---- search --------------------------------------------------------------
  withGlobals(program.command("search <query>").description("search concepts"))
    .addOption(
      new Option("--mode <mode>", "search mode").choices(["hybrid", "keyword", "semantic"]),
    )
    .option("--product <product>", "filter by product")
    .option("--limit <n>", "max results", parsePositiveInt, 10)
    .option("--include-done", "include done tasks (hidden by default)")
    .action(
      async (
        query: string,
        opts: { mode?: "hybrid" | "keyword" | "semantic"; product?: string; limit: number; includeDone?: boolean },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        await withVault(g.vaultDir, async (vault) => {
          const hits = await vault.search({
            query,
            mode: opts.mode,
            product: opts.product,
            limit: opts.limit,
            hideDone: opts.includeDone !== true,
          });
          if (g.json) {
            printJson(ctx, hits satisfies CliSearchJson);
            return;
          }
          if ((opts.mode ?? "hybrid") !== "keyword" && vault.embeddingStatus === "unavailable") {
            ctx.err(pc.dim("note: embeddings unavailable — results are keyword-only\n"));
          }
          if (hits.length === 0) {
            ctx.out("No results.\n");
            return;
          }
          const idW = Math.max(2, ...hits.map((h) => h.concept.id.length));
          const typeW = Math.max(4, ...hits.map((h) => h.concept.type.length));
          const scoreW = 6;
          ctx.out(
            pc.dim(`${pad("ID", idW)}  ${pad("TYPE", typeW)}  ${pad("SCORE", scoreW)}  SNIPPET\n`),
          );
          for (const hit of hits) {
            ctx.out(
              `${pc.cyan(pad(hit.concept.id, idW))}  ${pc.magenta(pad(hit.concept.type, typeW))}  ` +
                `${pad(hit.score.toFixed(3), scoreW)}  ${flattenSnippet(hit.snippet)}\n`,
            );
          }
        });
      },
    );

  // ---- show ----------------------------------------------------------------
  withGlobals(
    program.command("show <id>").description("show a concept: metadata, body, and neighbors"),
  ).action(async (id: string, _opts, cmd: Command) => {
    const g = getGlobals(cmd);
    await withVault(g.vaultDir, async (vault) => {
      const concept = vault.getConcept(id);
      if (!concept) throw new CliError(`unknown concept: ${id}`);
      const neighbors = neighborsOf(vault, id);
      if (g.json) {
        printJson(ctx, { ...concept, neighbors } satisfies CliShowJson);
        return;
      }
      ctx.out(`${pc.bold(concept.title)}  ${pc.dim(`(${concept.id})`)}\n`);
      const metaBits = [
        `type: ${concept.type}`,
        `status: ${concept.status}`,
        ...(concept.product ? [`product: ${concept.product}`] : []),
      ];
      ctx.out(`${pc.dim(metaBits.join("   "))}\n`);
      if (concept.tags.length > 0) ctx.out(`${pc.dim(`tags: ${concept.tags.join(", ")}`)}\n`);
      if (concept.codeAreas && concept.codeAreas.length > 0) {
        ctx.out(`${pc.dim(`code areas: ${concept.codeAreas.join(", ")}`)}\n`);
      }
      ctx.out(`${pc.dim(`file: ${concept.filePath}`)}\n`);
      ctx.out(`\n${concept.body.trim()}\n`);
      if (neighbors.length > 0) {
        ctx.out(`\n${pc.bold("neighbors:")}\n`);
        const relW = Math.max(...neighbors.map((n) => n.relation.length));
        const idW = Math.max(...neighbors.map((n) => n.id.length));
        for (const n of neighbors) {
          const arrow = n.direction === "out" ? "→" : "←";
          const title = n.title ?? pc.yellow("(pending)");
          ctx.out(`  ${arrow} ${pad(n.relation, relW)}  ${pc.cyan(pad(n.id, idW))}  ${title}\n`);
        }
      }
    });
  });

  // ---- related ---------------------------------------------------------------
  withGlobals(program.command("related <id>").description("list graph neighbors of a concept"))
    .option("--depth <n>", "traversal depth (1-3)", parsePositiveInt, 1)
    .action(async (id: string, opts: { depth: number }, cmd: Command) => {
      const g = getGlobals(cmd);
      await withVault(g.vaultDir, async (vault) => {
        if (!vault.getConcept(id)) throw new CliError(`unknown concept: ${id}`);
        const nodes = vault.related(id, { depth: opts.depth });
        if (g.json) {
          printJson(ctx, nodes satisfies CliRelatedJson);
          return;
        }
        if (nodes.length === 0) {
          ctx.out("No related concepts.\n");
          return;
        }
        const idW = Math.max(2, ...nodes.map((n) => n.concept.id.length));
        ctx.out(pc.dim(`${pad("DIST", 4)}  ${pad("ID", idW)}  VIA\n`));
        for (const node of nodes) {
          const via = node.via.map((e) => `${e.from} —${e.relation}→ ${e.to}`).join(", ");
          ctx.out(
            `${pad(String(node.distance), 4)}  ${pc.cyan(pad(node.concept.id, idW))}  ${pc.dim(via)}\n`,
          );
        }
      });
    });

  // ---- burndown --------------------------------------------------------------
  withGlobals(
    program
      .command("burndown [scope]")
      .description(
        "task burndown for a scope (iteration, milestone, any concept, tag:<tag>, or the whole vault)",
      ),
  )
    .option("--from <date>", "window start (YYYY-MM-DD or ISO)")
    .option("--to <date>", "window end (YYYY-MM-DD or ISO)")
    .addOption(new Option("--bucket <bucket>", "series granularity").choices(["day", "week"]))
    .addOption(new Option("--unit <unit>", "count tasks or sum points").choices(["tasks", "points"]))
    .option("--stale-hours <n>", "claims held longer than this are stale", parsePositiveInt)
    .option("--metrics <list>", `comma-separated: ${BURNDOWN_METRIC_NAMES.join(",")}`, parseList)
    .action(
      async (
        scope: string | undefined,
        opts: {
          from?: string;
          to?: string;
          bucket?: "day" | "week";
          unit?: "tasks" | "points";
          staleHours?: number;
          metrics?: string[];
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        const parsed = burndownInputSchema.safeParse({
          scope,
          from: opts.from,
          to: opts.to,
          bucket: opts.bucket,
          unit: opts.unit,
          staleAfterHours: opts.staleHours,
          metrics: opts.metrics,
        });
        if (!parsed.success) {
          throw new CliError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        }
        await withVault(g.vaultDir, async (vault) => {
          let r: BurndownResult;
          try {
            r = vault.burndown(parsed.data);
          } catch (err) {
            if (err instanceof UnknownScopeError || err instanceof BurndownInputError) {
              throw new CliError(err.message);
            }
            throw err;
          }
          if (g.json) {
            printJson(ctx, r);
            return;
          }
          ctx.out(renderBurndown(r));
        });
      },
    );

  // ---- task-events -----------------------------------------------------------
  // The task event feed (SPEC.md "Task event feed"): git-backed vaults; a
  // folder vault exits 1 with how to migrate (same wording as the stdio server).
  withGlobals(
    program
      .command("task-events")
      .description("task event feed since a cursor (git-backed vaults: see `brainz migrate`)"),
  )
    .option("--since <cursor>", 'cursor from a previous call, or "now" for the head')
    .option("--limit <n>", "most events (1-500, default 100)", parsePositiveInt)
    .option("--tags <tags>", "only tasks carrying any of these tags (comma-separated)")
    .option("--epic <id>", "only tasks inside this epic (or any container)")
    .action(async (opts: { since?: string; limit?: number; tags?: string; epic?: string }, cmd: Command) => {
      const g = getGlobals(cmd);
      await withVault(g.vaultDir, async (vault) => {
        if (!vault.isGit) throw new CliError(gitStoreRequired("task-events"));
        let r;
        try {
          r = await vault.taskFeed({
            since: opts.since,
            limit: opts.limit,
            tags: opts.tags ? opts.tags.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
            epic: opts.epic,
          });
        } catch (err) {
          if (err instanceof UnknownScopeError) throw new CliError(err.message);
          throw err;
        }
        if (g.json) {
          printJson(ctx, r);
          return;
        }
        if (r.reset) ctx.out(`${pc.yellow("reset")}: the cursor is unknown here; reconcile, then continue from the cursor below\n`);
        for (const e of r.events) {
          const answered = e.kind === "decision_answered" && `${e.concept}: ${e.option ?? e.text}`;
          const extra = [e.by && `by ${e.by}`, e.scope, answered || (e.concept && `${e.change} ${e.concept}`), e.fields?.join(",")]
            .filter(Boolean)
            .join(" ");
          ctx.out(`${e.at}  ${e.kind.padEnd(13)} ${e.task}${extra ? `  ${pc.dim(extra)}` : ""}\n`);
        }
        ctx.out(`cursor ${r.cursor}${r.hasMore ? " (more: call again)" : ""}\n`);
      });
    });

  // ---- decision --------------------------------------------------------------
  // Decision requests (SPEC.md "Decision requests").
  const decision = program.command("decision").description("ask for, list, read and answer decision requests");
  /** Input checked by the tool's contract schema, so the CLI refuses what the servers refuse. */
  const checked = <S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> => {
    const r = schema.safeParse(input);
    if (r.success) return r.data;
    const issue = r.error.issues[0];
    throw new CliError(`${issue?.path.join(".") || "input"}: ${issue?.message ?? "invalid"}`);
  };
  const refusing = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DecisionRequestError) throw new CliError(err.message);
      throw err;
    }
  };
  const list = (v: string): string[] => v.split(",").map((s) => s.trim()).filter(Boolean);
  /** Repeatable `<left>=<right>`; split at the first `=`. */
  const pair = (flag: string) => (v: string, prev: [string, string][] = []): [string, string][] => {
    const at = v.indexOf("=");
    if (at < 1) throw new InvalidArgumentError(`${flag} takes <left>=<right>`);
    return [...prev, [v.slice(0, at), v.slice(at + 1)]];
  };
  const describeDecision = (d: DecisionRequestView): string => {
    const said = d.answer && (d.options.find((o) => o.id === d.answer!.option)?.label ?? d.answer.text);
    const state = d.answer ? pc.green(`answered by ${d.answer.by}: ${said}`) : pc.yellow("pending");
    return `${pc.cyan(d.id)}  ${state}  ${pc.dim(`asked by ${d.askedBy}, ${d.askedAt}`)}\n  ${d.question.replace(/\s+/g, " ")}\n`;
  };

  withGlobals(decision.command("ask <question>").description("file a decision request; prints its id at once"))
    .option("--title <title>", "short title (default: the start of the question)")
    .option("--details <markdown>", "background for whoever answers")
    .option("--option <id=label>", "a choice (repeatable)", pair("--option"))
    .option("--recommended <id>", "the option you recommend")
    .option("--no-free-text", "accept one of the options only")
    .option("--key <key>", "stable key: the same asker and key return the existing request")
    .option("--asked-by <label>", "who is asking (default: local)")
    .option("--repo <repo>", "repository it is about")
    .option("--lane <lane>", "lane that asked")
    .option("--blocks <ids>", "task ids waiting on the answer (comma-separated)", list)
    .option("--governs <ids>", "other concepts it will apply to (comma-separated)", list)
    .option("--context <label=url>", "a link to read first (repeatable)", pair("--context"))
    .option("--urgency <level>", "low, normal or high")
    .action(
      async (
        question: string,
        opts: {
          title?: string;
          details?: string;
          option?: [string, string][];
          recommended?: string;
          freeText: boolean;
          key?: string;
          askedBy?: string;
          repo?: string;
          lane?: string;
          blocks?: string[];
          governs?: string[];
          context?: [string, string][];
          urgency?: string;
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        const { option, context, freeText, ...rest } = opts;
        const input = checked(askDecisionInputSchema, {
          ...rest,
          question,
          allowFreeText: freeText,
          options: option?.map(([id, label]) => ({ id, label })),
          context: context?.map(([label, url]) => ({ label, url })),
        });
        await withVault(g.vaultDir, async (vault) => {
          const r = await refusing(() => vault.askDecision(input));
          if (g.json) return printJson(ctx, r);
          ctx.out(`${r.existing ? "already asked" : pc.green("✓ asked")}: ${describeDecision(r.decision)}`);
        });
      },
    );

  withGlobals(decision.command("list").description("decision requests: pending oldest first, then answered newest first"))
    .option("--state <state>", "pending or answered (default: both)")
    .option("--since <iso>", "only asked (pending) or answered (answered) after this time")
    .option("--asked-by <label>", "only this asker's")
    .option("--lane <lane>", "only this lane's")
    .option("--limit <n>", "most requests (1-200, default 50)", parsePositiveInt)
    .action(async (opts: Record<string, unknown>, cmd: Command) => {
      const g = getGlobals(cmd);
      const { state, since, askedBy, lane, limit } = opts;
      const filter = checked(listDecisionsInputSchema, { state, since, askedBy, lane, limit });
      await withVault(g.vaultDir, async (vault) => {
        const r = vault.listDecisions(filter);
        if (g.json) return printJson(ctx, r);
        for (const d of r.decisions) ctx.out(describeDecision(d));
        ctx.out(`${r.decisions.length} of ${r.total} decision request(s)\n`);
      });
    });

  withGlobals(decision.command("get <id>").description("one decision request, with its options and answer")).action(
    async (id: string, _opts: unknown, cmd: Command) => {
      const g = getGlobals(cmd);
      await withVault(g.vaultDir, async (vault) => {
        const r = await refusing(() => vault.getDecision(id));
        if (g.json) return printJson(ctx, r);
        ctx.out(`${describeDecision(r.decision)}\n${r.body}`);
      });
    },
  );

  withGlobals(decision.command("answer <id>").description("answer a decision request: --option or --text"))
    .option("--option <id>", "the chosen option")
    .option("--text <answer>", "a free-text answer")
    .option("--note <text>", "a comment on the answer")
    .option("--by <label>", "who is answering (default: local)")
    .action(async (id: string, opts: { option?: string; text?: string; note?: string; by?: string }, cmd: Command) => {
      const g = getGlobals(cmd);
      const { option, text, note, by } = opts;
      const input = checked(answerDecisionInputSchema, { id, option, text, note, by });
      await withVault(g.vaultDir, async (vault) => {
        const r = await refusing(() => vault.answerDecision(input));
        if (g.json) return printJson(ctx, r);
        ctx.out(describeDecision(r.decision));
      });
    });

  // ---- migrate ---------------------------------------------------------------
  // Put a folder vault on git (SPEC.md "Vault format").
  withGlobals(
    program
      .command("migrate")
      .description("put this vault on git: git init, replay the task history, one import commit"),
  )
    .option("--standalone", "the vault sits inside another git repository: give it its own repository")
    .option("--embedded", "commit into the enclosing repository (not supported yet)")
    .action(async (opts: { standalone?: boolean; embedded?: boolean }, cmd: Command) => {
      const g = getGlobals(cmd);
      requireVault(g.vaultDir);
      let r;
      try {
        r = await migrateVault(g.vaultDir, { standalone: opts.standalone, embedded: opts.embedded });
      } catch (err) {
        throw new CliError(err instanceof Error ? err.message : String(err));
      }
      if (g.json) {
        printJson(ctx, r);
        return;
      }
      if (r.status === "already") {
        ctx.out(`${pc.bold(r.dir)} is already on git (branch ${r.branch}, head ${r.commit?.slice(0, 12) ?? "none"})\n`);
        return;
      }
      ctx.out(
        `Migrated ${pc.bold(r.dir)} to git: branch ${r.branch}, import commit ${r.commit?.slice(0, 12)}\n` +
          `  ${r.concepts} concepts, ${r.edges} edges; ${r.historyCommits} history commit(s) from ${r.events} task event(s)\n`,
      );
    });

  // ---- transition / workflow -------------------------------------------------
  // Task workflows (SPEC.md "Task workflows").
  withGlobals(
    program
      .command("transition <id> <to>")
      .description("move a task to another state of the vault's task workflow"),
  )
    .option("--note <text>", "why: recorded with the transition")
    .option("--by <label>", "who is moving it (default: local)")
    .action(async (id: string, to: string, opts: { note?: string; by?: string }, cmd: Command) => {
      const g = getGlobals(cmd);
      await withVault(g.vaultDir, async (vault) => {
        let r: Awaited<ReturnType<typeof vault.transitionTask>>;
        try {
          r = await vault.transitionTask({ id, to, note: opts.note, by: opts.by });
        } catch (err) {
          if (err instanceof TransitionError) throw new CliError(err.message);
          if (err instanceof TaskFieldsError) throw new CliError(err.message);
          throw err;
        }
        if (g.json) {
          // The task without its body or file path, as transition_task and REST answer it.
          const { body: _body, filePath: _filePath, ...task } = r.task;
          const out: CliTransitionJson = { task, from: r.from, to: r.to };
          printJson(ctx, out);
          return;
        }
        ctx.out(`${pc.green("✓")} ${pc.cyan(r.task.id)}: ${r.from} → ${pc.bold(r.to)} (${r.task.taskStatus ?? "open"})\n`);
      });
    });

  withGlobals(
    program
      .command("workflow")
      .description("show the vault's task workflow, or replace it from a JSON file (--set) or reset it (--reset)"),
  )
    .option("--set <file>", "JSON file holding {states: [{id, label?, bucket}], transitions?}")
    .option("--reset", "go back to the default open/taken/done workflow")
    .action(async (opts: { set?: string; reset?: boolean }, cmd: Command) => {
      const g = getGlobals(cmd);
      if (opts.set && opts.reset) throw new CliError("--set and --reset conflict: pass one");
      await withVault(g.vaultDir, async (vault) => {
        let wf = vault.taskWorkflow();
        if (opts.reset) wf = await vault.configureTaskWorkflow(null);
        if (opts.set) {
          let raw: unknown;
          try {
            raw = JSON.parse(await fsp.readFile(path.resolve(opts.set), "utf8"));
          } catch (err) {
            throw new CliError(`cannot read ${opts.set}: ${err instanceof Error ? err.message : String(err)}`);
          }
          try {
            wf = await vault.configureTaskWorkflow(raw);
          } catch (err) {
            if (err instanceof WorkflowConfigError) throw new CliError(err.message);
            throw err;
          }
        }
        if (g.json) {
          const out: CliWorkflowJson = { workflow: wf, isDefault: vault.hasDefaultWorkflow };
          printJson(ctx, out);
          return;
        }
        for (const st of wf.states) {
          const moves = wf.transitions ? (wf.transitions[st.id] ?? []).join(", ") || "(none)" : "any";
          ctx.out(`${pc.cyan(st.id)}  ${pc.dim(st.bucket)}${st.label ? `  ${st.label}` : ""}  → ${moves}\n`);
        }
      });
    });

  // ---- link ------------------------------------------------------------------
  withGlobals(
    program
      .command("link <from> <to>")
      .description("add a typed edge between two concepts (edits frontmatter of <from>)"),
  )
    .option("--relation <relation>", "edge relation", "related_to")
    .action(async (from: string, to: string, opts: { relation: string }, cmd: Command) => {
      const g = getGlobals(cmd);
      await withVault(g.vaultDir, async (vault) => {
        await vault.link(from, to, opts.relation); // throws on unknown `from`
        const pending = vault.getConcept(to) === null;
        if (g.json) {
          printJson(ctx, { ok: true, from, to, relation: opts.relation, pendingTarget: pending });
          return;
        }
        const note = pending ? pc.yellow(" (target does not exist yet — pending concept)") : "";
        ctx.out(
          `${pc.green("✓")} linked ${pc.cyan(from)} —${opts.relation}→ ${pc.cyan(to)}${note}\n`,
        );
      });
    });

  // ---- context ---------------------------------------------------------------
  withGlobals(
    program
      .command("context")
      .description(
        "assemble a context bundle (markdown to stdout — pipe it straight into a prompt)",
      ),
  )
    .option("--query <query>", "seed concepts via search")
    .option("--ids <ids>", "comma-separated seed concept ids", parseList)
    .option("--budget <tokens>", "approximate token budget", parsePositiveInt, 4000)
    .option("--product <product>", "restrict to a product")
    .option("--depth <n>", "graph expansion depth", parsePositiveInt, 1)
    .option("--include-done", "include done tasks (hidden by default; --ids always kept)")
    .action(
      async (
        opts: { query?: string; ids?: string[]; budget: number; product?: string; depth: number; includeDone?: boolean },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        if (!opts.query && (!opts.ids || opts.ids.length === 0)) {
          throw new CliError("context requires --query <q> and/or --ids <a,b>");
        }
        await withVault(g.vaultDir, async (vault) => {
          const bundle = await vault.assembleContext({
            query: opts.query,
            ids: opts.ids,
            tokenBudget: opts.budget,
            product: opts.product,
            depth: opts.depth,
            hideDone: opts.includeDone !== true,
          });
          if (g.json) {
            printJson(ctx, bundle satisfies CliContextJson);
            return;
          }
          if (bundle.markdown.length > 0) {
            ctx.out(bundle.markdown.endsWith("\n") ? bundle.markdown : `${bundle.markdown}\n`);
          }
          ctx.err(
            pc.dim(
              `context: ${bundle.included.length} concepts · ~${bundle.approxTokens} tokens ` +
                `(budget ${opts.budget})${bundle.truncated ? " · truncated" : ""}\n`,
            ),
          );
        });
      },
    );

  // ---- reindex ---------------------------------------------------------------
  withGlobals(
    program.command("reindex").description("rebuild the index from the markdown files"),
  ).action(async (_opts, cmd: Command) => {
    const g = getGlobals(cmd);
    await withVault(g.vaultDir, async (vault) => {
      await vault.reindex();
      const stats = vault.stats();
      if (g.json) {
        printJson(ctx, { ...stats, embeddingStatus: vault.embeddingStatus } satisfies CliReindexJson);
        return;
      }
      ctx.out(`${pc.green("✓")} reindexed ${stats.concepts} concepts · ${stats.edges} edges\n`);
      const byType = Object.entries(stats.byType)
        .map(([t, n]) => `${t} ${n}`)
        .join(", ");
      if (byType) ctx.out(pc.dim(`  by type: ${byType}\n`));
      if (stats.products.length > 0) {
        ctx.out(pc.dim(`  products: ${stats.products.join(", ")}\n`));
      }
      ctx.out(
        vault.embeddingStatus === "ready"
          ? pc.dim("  embeddings: ready (semantic + hybrid search available)\n")
          : pc.dim(
              "  embeddings: unavailable (keyword-only search; provider \"cloudflare\" needs " +
                "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN)\n",
            ),
      );
    });
  });

  // ---- orphans ---------------------------------------------------------------
  withGlobals(
    program
      .command("orphans")
      .description(
        "list concepts linked to nothing; --attach links each to its one clear match (--dry-run previews)",
      )
      .option("--attach", "link every orphan that has one clear match")
      .option("--dry-run", "with --attach: report what would be linked, write nothing"),
  ).action(async (opts: { attach?: boolean; dryRun?: boolean }, cmd: Command) => {
    const g = getGlobals(cmd);
    if (opts.dryRun && !opts.attach) throw new CliError("--dry-run only applies with --attach");
    await withVault(g.vaultDir, async (vault) => {
      const report = await vault.attachOrphans({ dryRun: !opts.attach || opts.dryRun === true });
      if (g.json) {
        printJson(ctx, report);
        return;
      }
      const verb = report.dryRun ? "would link" : "linked";
      ctx.out(`${report.orphans} orphan(s); ${verb} ${report.linked.length}\n`);
      for (const l of report.linked) ctx.out(`  ${pc.green("+")} ${l.from} ${pc.dim(l.relation)} ${l.to} ${pc.dim(`(${l.score})`)}\n`);
      if (report.ambiguous.length > 0) {
        ctx.out(`${pc.yellow("ambiguous")} (${report.ambiguous.length}) — link by hand:\n`);
        for (const a of report.ambiguous) {
          const s = a.suggestions.slice(0, 3).map((x) => `${x.relation} ${x.id} (${x.score})`).join(" / ");
          ctx.out(`  ${a.id}  ${pc.dim(s)}\n`);
        }
      }
      if (report.unmatched.length > 0) {
        ctx.out(`${pc.dim("no match")} (${report.unmatched.length}): ${report.unmatched.map((u) => u.id).join(", ")}\n`);
      }
      if (!opts.attach && report.linked.length > 0) ctx.out(pc.dim("run with --attach to write these links\n"));
    });
  });
  // ---- type-schema -----------------------------------------------------------
  withGlobals(
    program
      .command("type-schema <type> [file]")
      .description(
        "show, set (from a JSON file: {fields, body?}) or --clear a type's typed-field schema; " +
          "lists the existing concepts that fail it",
      ),
  )
    .option("--clear", "remove the type's schema")
    .action(async (type: string, file: string | undefined, opts: { clear?: boolean }, cmd: Command) => {
      const g = getGlobals(cmd);
      if (file && opts.clear) throw new CliError("pass a schema file or --clear, not both");
      let input: unknown;
      if (file) {
        try {
          input = JSON.parse(await fsp.readFile(file, "utf8"));
        } catch (e) {
          throw new CliError(`could not read ${file} as JSON: ${(e as Error).message}`);
        }
      }
      await withVault(g.vaultDir, async (vault) => {
        const result =
          file || opts.clear
            ? await vault.setTypeSchema(type, opts.clear ? null : input)
            : { type, schema: vault.typeSchema(type), ...vault.schemaViolations(type) };
        if (g.json) {
          printJson(ctx, result);
          return;
        }
        ctx.out(
          result.schema
            ? `${pc.cyan(type)} schema v${result.schema.version}\n${JSON.stringify(result.schema, null, 2)}\n`
            : `${pc.cyan(type)} has no schema\n`,
        );
        for (const v of result.violations) {
          ctx.out(`${pc.yellow("violates")} ${v.id}: ${v.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}\n`);
        }
        if (result.count > result.violations.length) {
          ctx.out(pc.dim(`… and ${result.count - result.violations.length} more\n`));
        }
      });
    });

  // ---- validate --------------------------------------------------------------
  withGlobals(
    program
      .command("validate")
      .description("check the vault: duplicate ids & bad frontmatter (errors), broken links (warnings)"),
  ).action(async (_opts, cmd: Command) => {
    const g = getGlobals(cmd);
    requireVault(g.vaultDir);
    const result = await validateVault(g.vaultDir);
    if (g.json) {
      printJson(ctx, result);
    } else {
      for (const issue of result.errors) {
        ctx.out(`${pc.red("error")}    ${issue.file ? `${issue.file}: ` : ""}${issue.message}\n`);
      }
      for (const issue of result.warnings) {
        ctx.out(`${pc.yellow("warning")}  ${issue.file ? `${issue.file}: ` : ""}${issue.message}\n`);
      }
      if (result.orphans > 0) {
        const more = result.orphans - result.orphanIds.length;
        ctx.out(
          `${pc.dim("orphans")}  ${result.orphanIds.join(", ")}${more > 0 ? ` (+${more} more)` : ""}` +
            pc.dim(" — linked to nothing; `brainz orphans --attach --dry-run` suggests links\n"),
        );
      }
      const summary = `${result.errors.length} error(s), ${result.warnings.length} warning(s) — ` +
        `${result.concepts} concepts, ${result.edges} edges, ${result.orphans} orphans`;
      ctx.out(result.ok ? `${pc.green("✓")} ${summary}\n` : `${pc.red("✖")} ${summary}\n`);
    }
    if (!result.ok) ctx.exitCode = 1;
  });

  // ---- onboard -----------------------------------------------------------
  withGlobals(
    program
      .command("onboard")
      .description(
        "print the onboarding playbook (index your product into this vault); " +
          "--status reports progress, --complete marks the vault onboarded",
      ),
  )
    .option("--status", "report onboarded state and concept counts")
    .addOption(
      new Option("--complete", "mark the vault onboarded (requires --summary)").conflicts("status"),
    )
    .option("--summary <text>", "with --complete: what was indexed, notable gaps")
    .option("--product-name <name>", "product name, echoed into the playbook")
    .option("--repo-hint <path>", "where the codebase lives, echoed into the playbook")
    .action(
      async (
        opts: {
          status?: boolean;
          complete?: boolean;
          summary?: string;
          productName?: string;
          repoHint?: string;
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        await withVault(g.vaultDir, async (vault) => {
          if (opts.complete) {
            if (!opts.summary?.trim()) {
              throw new CliError("--complete requires --summary \"<what was indexed>\"");
            }
            // Guard against the "onboarded but empty" dead state; surface
            // quality signals on success (mirrors the onboard MCP tool).
            const stats = vault.stats();
            if (stats.concepts === 0) {
              throw new CliError(
                "cannot complete onboarding: the vault has no concepts — index the product first",
              );
            }
            const conceptsLackingCodeAreas = vault
              .listConcepts()
              .filter((c) => !c.codeAreas || c.codeAreas.length === 0).length;
            const saved = await vault.completeOnboarding(opts.summary);
            if (g.json) {
              printJson(ctx, {
                ok: true,
                onboarded: true,
                summaryConceptId: saved.id,
                conceptCount: stats.concepts,
                conceptsLackingCodeAreas,
                hasDomainConcepts: (stats.byType.domain ?? 0) > 0,
                byType: stats.byType,
              });
              return;
            }
            ctx.out(
              `${pc.green("✓")} vault marked onboarded — summary stored as ${pc.cyan(saved.id)}\n`,
            );
            return;
          }
          if (opts.status) {
            const stats = vault.stats();
            const status = {
              onboarded: stats.onboarded,
              conceptCount: stats.concepts,
              byType: stats.byType,
            };
            if (g.json) {
              printJson(ctx, status);
              return;
            }
            ctx.out(
              status.onboarded
                ? `${pc.green("✓")} onboarded — ${status.conceptCount} concepts\n`
                : `${pc.yellow("○")} not onboarded — ${status.conceptCount} concepts so far\n`,
            );
            const byType = Object.entries(status.byType)
              .map(([t, n]) => `${t} ${n}`)
              .join(", ");
            if (byType) ctx.out(pc.dim(`  by type: ${byType}\n`));
            if (!status.onboarded) {
              ctx.out(pc.dim("  run `brainz onboard` for the playbook\n"));
            }
            return;
          }
          // Idempotent start: an already-onboarded vault must NOT get a fresh
          // playbook — re-running it risks blindly duplicating concepts.
          if (vault.onboardedAt != null) {
            const parsed = new Date(vault.onboardedAt);
            const date = Number.isNaN(parsed.getTime())
              ? vault.onboardedAt
              : parsed.toISOString().slice(0, 10);
            throw new CliError(
              `already onboarded on ${date} — re-running onboard risks duplicate concepts; ` +
                "use `brainz onboard --status`, or edit concepts directly, to update",
            );
          }
          const playbook = onboardingPlaybook({
            productName: opts.productName,
            repoHint: opts.repoHint,
            onboarded: false,
          });
          if (g.json) {
            printJson(ctx, { onboarded: false, playbook });
            return;
          }
          ctx.out(playbook.endsWith("\n") ? playbook : `${playbook}\n`);
        });
      },
    );

  // ---- sync --------------------------------------------------------------
  withGlobals(
    program
      .command("sync")
      .description(
        "print the sync (re-onboard) playbook to re-index drift since the last sync; " +
          "--status reports sync state + staleness, --complete records the sync",
      ),
  )
    .option("--status", "report onboarded state, last sync time, and staleness")
    .addOption(
      new Option("--complete", "record the sync (requires --summary)").conflicts("status"),
    )
    .option("--summary <text>", "with --complete: what changed, what you updated/indexed")
    .option("--product-name <name>", "product name, echoed into the playbook")
    .action(
      async (
        opts: {
          status?: boolean;
          complete?: boolean;
          summary?: string;
          productName?: string;
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        await withVault(g.vaultDir, async (vault) => {
          if (opts.complete) {
            if (!opts.summary?.trim()) {
              throw new CliError("--complete requires --summary \"<what changed>\"");
            }
            const stats = vault.stats();
            if (stats.concepts === 0) {
              throw new CliError(
                "cannot complete sync: the vault has no concepts — onboard the product first",
              );
            }
            const conceptsLackingCodeAreas = vault
              .listConcepts()
              .filter((c) => !c.codeAreas || c.codeAreas.length === 0).length;
            const saved = await vault.completeSync(opts.summary);
            if (g.json) {
              printJson(ctx, {
                ok: true,
                lastSyncedAt: vault.lastSyncedAt,
                summaryConceptId: saved.id,
                conceptCount: stats.concepts,
                conceptsLackingCodeAreas,
                byType: stats.byType,
              });
              return;
            }
            ctx.out(
              `${pc.green("✓")} sync recorded — appended to ${pc.cyan(saved.id)} ` +
                `(last synced ${vault.lastSyncedAt})\n`,
            );
            return;
          }
          if (opts.status) {
            const stats = vault.stats();
            const baseline = vault.lastSyncedAt ?? vault.onboardedAt;
            const stale = isSyncStale(stats.onboarded, baseline);
            const status = {
              onboarded: stats.onboarded,
              lastSyncedAt: baseline,
              stale,
              conceptCount: stats.concepts,
              byType: stats.byType,
            };
            if (g.json) {
              printJson(ctx, status);
              return;
            }
            ctx.out(
              status.onboarded
                ? `${pc.green("✓")} onboarded — last synced ${status.lastSyncedAt ?? "never"}\n`
                : `${pc.yellow("○")} not onboarded — run \`brainz onboard\` first\n`,
            );
            if (status.stale) {
              ctx.out(pc.yellow("  stale — run `brainz sync` to re-index drift\n"));
            }
            return;
          }
          // Default: print the drift playbook.
          const playbook = syncPlaybook({
            productName: opts.productName,
            onboarded: vault.onboardedAt !== null,
            lastSyncedAt: vault.lastSyncedAt ?? vault.onboardedAt,
            concepts: vault.listConcepts(),
          });
          if (g.json) {
            printJson(ctx, { onboarded: vault.onboardedAt !== null, playbook });
            return;
          }
          ctx.out(playbook.endsWith("\n") ? playbook : `${playbook}\n`);
        });
      },
    );

  // ---- dream -------------------------------------------------------------
  withGlobals(
    program
      .command("dream [action] [id]")
      .description(
        "dreaming — consolidate the vault: `status` (default), `run` a sweep now, " +
          "`diary` of past dreams, `revert <id>` to undo one, `apply <id>` to decide a " +
          "proposed dream (propose mode), `configure` the vault's dreaming settings. Locally " +
          "there is no LLM provider yet, so a run does the light phase and writes a diary entry.",
      ),
  )
    .option("--limit <n>", "with diary: how many entries", (v) => Number.parseInt(v, 10), 10)
    .option("--proposals <list>", "with apply: proposal numbers to approve, e.g. 0,2 (default all; `none` rejects all)")
    .option("--enable", "with configure: turn dreaming on")
    .option("--disable", "with configure: turn dreaming off")
    .option("--cadence <hours>", "with configure: hours between dreams (1-168)", num)
    .option("--run-hour <hour>", "with configure: preferred UTC hour 0-23, or `none`")
    .option("--mode <mode>", "with configure: apply | propose | light-only")
    .option("--phases <list>", "with configure: the phases to keep on (merges,promotions,links,contradictions,attach; `none` for all off)")
    .option("--min-merge <c>", "with configure: merge confidence gate (0.5-1)", num)
    .option("--min-promote <c>", "with configure: promotion confidence gate (0.5-1)", num)
    .option("--min-link <c>", "with configure: link confidence gate (0.5-1)", num)
    .option("--min-contradiction <c>", "with configure: contradiction confidence gate (0.5-1)", num)
    .option("--min-attach <c>", "with configure: attach-orphans score gate (0.5-1)", num)
    .option("--max-merges <n>", "with configure: merges per dream (1-20)", num)
    .option("--max-promotions <n>", "with configure: promotions per dream (1-20)", num)
    .option("--max-links <n>", "with configure: links per dream (1-50)", num)
    .option("--max-contradictions <n>", "with configure: contradiction tasks per dream (1-10)", num)
    .option("--max-attach <n>", "with configure: orphans attached per dream (1-50)", num)
    .option("--max-touch-fraction <f>", "with configure: loss rail fraction (0.01-0.2; stricter only)", num)
    .option("--min-touch-allowance <n>", "with configure: loss rail allowance (0-3; stricter only)", num)
    .option("--llm-provider <p>", "with configure: auto | workers-ai | byok (cloud only)")
    .option("--llm-model <id>", "with configure: model for the account's own key, or `none` (cloud only)")
    .action(
      async (
        action: string | undefined,
        id: string | undefined,
        opts: DreamCliOptions,
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        const act = action ?? "status";
        if (!["status", "run", "diary", "revert", "apply", "configure"].includes(act)) {
          throw new CliError(
            `unknown dream action "${act}" — use status, run, diary, revert <id>, apply <id>, or configure`,
          );
        }
        const patch = act === "configure" ? dreamPatchFromOptions(opts) : null;
        await withVault(g.vaultDir, async (vault) => {
          if (act === "run") {
            const res = await vault.dream({ trigger: "manual" });
            if (g.json) return printJson(ctx, res);
            ctx.out(
              res.entry
                ? res.entry.markdown
                : `${pc.dim("nothing changed since the last dream — nothing to do")}\n`,
            );
            return;
          }
          if (act === "diary") {
            const entries = await vault.dreamDiary(opts.limit);
            if (g.json) return printJson(ctx, { count: entries.length, entries });
            if (entries.length === 0) ctx.out(`${pc.dim("no dreams yet — run `brainz dream run`")}\n`);
            for (const e of entries) ctx.out(`${e.markdown}\n`);
            return;
          }
          if (act === "revert") {
            if (!id) throw new CliError("dream revert requires the dream id (see `brainz dream diary`)");
            const res = await vault.revertDream(id);
            if (g.json) return printJson(ctx, res);
            if (!res.reverted) {
              throw new CliError(
                `refusing to revert ${id}: changed since the dream — ${res.conflicts.join(", ")}`,
              );
            }
            ctx.out(`${pc.green("✓")} reverted ${pc.cyan(id)} — ${res.restored} concept(s) restored\n`);
            return;
          }
          if (act === "apply") {
            if (!id) throw new CliError("dream apply requires the dream id (see `brainz dream diary`)");
            const res = await vault.applyDream(id, parseProposalList(opts.proposals));
            if (g.json) return printJson(ctx, res);
            ctx.out(
              `${pc.green("✓")} ${pc.cyan(id)} ${res.status} — ${res.applied} applied, ${res.rejected} rejected\n`,
            );
            return;
          }
          if (patch) await vault.configureDreaming(patch);
          const [lastEntry] = await vault.dreamDiary(1);
          const settings = vault.dreamSettings();
          const status = {
            ...vault.dreamConfig(),
            settings,
            lastDreamAt: vault.lastDreamAt,
            nextDreamAt: null,
            inFlight: null,
            llm: null,
            ...(lastEntry ? { lastEntry } : {}),
          };
          if (g.json) return printJson(ctx, status);
          const off = Object.entries(settings.phases)
            .filter(([, on]) => !on)
            .map(([k]) => k);
          ctx.out(
            `dreaming ${status.enabled ? pc.green("on") : pc.yellow("off")} — mode ${settings.mode}, ` +
              `every ${settings.cadenceHours}h${settings.runHourUtc === null ? "" : ` at ${settings.runHourUtc}:00 UTC`}` +
              `${off.length > 0 ? `, off: ${off.join(", ")}` : ""}; last dream ` +
              `${status.lastDreamAt ?? "never"}; no LLM provider locally (light phase only)\n`,
          );
          if (lastEntry) ctx.out(`\n${lastEntry.markdown}`);
        });
      },
    );

  // ---- hook --------------------------------------------------------------
  // No vault needed: the hook lives in the CODE repo the agents work in.
  withGlobals(
    program
      .command("hook")
      .description(
        "print the session-hook playbook (make agents use Brainz by default every session); " +
          "--install writes the Claude Code SessionStart hook into a repo",
      ),
  )
    .addOption(
      new Option("--client <client>", "limit the playbook to one harness").choices([
        ...SESSION_HOOK_CLIENTS,
      ]),
    )
    .option("--server-name <name>", "name the Brainz MCP server is registered under")
    .option("--install", "write .claude/brainz-session.md and merge the hook into .claude/settings.json")
    .option("--dir <dir>", "with --install: the repo to install into (default: current directory)")
    .action(
      async (
        opts: {
          client?: SessionHookClient;
          serverName?: string;
          install?: boolean;
          dir?: string;
        },
        cmd: Command,
      ) => {
        const g = getGlobals(cmd);
        if (opts.install) {
          if (opts.client === "other") {
            throw new CliError(
              "--install only supports Claude Code; run `brainz hook --client other` for the rules-file steps",
            );
          }
          const dir = path.resolve(opts.dir ?? process.cwd());
          const res = await installClaudeCodeHook(dir, opts.serverName);
          if (g.json) {
            printJson(ctx, { installed: true, ...res });
            return;
          }
          ctx.out(`${pc.green("✓")} wrote ${pc.cyan(res.primerPath)}\n`);
          ctx.out(
            res.settingsChanged
              ? `${pc.green("✓")} added the SessionStart hook to ${pc.cyan(res.settingsPath)}\n`
              : `${pc.green("✓")} SessionStart hook already in ${pc.cyan(res.settingsPath)}\n`,
          );
          ctx.out(pc.dim("  takes effect from the next Claude Code session — commit both files\n"));
          return;
        }
        const playbook = sessionHookPlaybook({ client: opts.client, serverName: opts.serverName });
        if (g.json) {
          printJson(ctx, { playbook });
          return;
        }
        ctx.out(playbook);
      },
    );

  // ---- mcp ---------------------------------------------------------------
  withGlobals(
    program.command("mcp").description("run the @brainz/mcp-server MCP stdio server for this vault"),
  ).action(async (_opts, cmd: Command) => {
    const g = getGlobals(cmd);
    requireVault(g.vaultDir);
    const bin = resolvePackageBin("@brainz/mcp-server");
    ctx.exitCode = await runBin(bin, ["--vault", g.vaultDir]);
  });

  // ---- web ---------------------------------------------------------------
  withGlobals(program.command("web").description("run the @brainz/web graph-view web app"))
    .option("--port <port>", "port to listen on", parsePositiveInt, DEFAULT_WEB_PORT)
    .action(async (opts: { port: number }, cmd: Command) => {
      const g = getGlobals(cmd);
      requireVault(g.vaultDir);
      const bin = resolvePackageBin("@brainz/web");
      ctx.exitCode = await runBin(bin, ["--vault", g.vaultDir, "--port", String(opts.port)]);
    });

  return program;
}

// ---------------------------------------------------------------------- main

/**
 * Run the CLI. `argv` excludes node and script (e.g. `["search", "auth"]`).
 * Returns the process exit code; never calls process.exit.
 */
export async function runCli(argv: string[], io: Partial<CliIO> = {}): Promise<number> {
  const ctx: Ctx = {
    out: io.out ?? ((text) => void process.stdout.write(text)),
    err: io.err ?? ((text) => void process.stderr.write(text)),
    readStdin: io.readStdin ?? readProcessStdin,
    exitCode: 0,
  };
  const program = buildProgram(ctx);
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      // help/version display exits 0; usage errors exit 1 (message already printed)
      return error.exitCode === 0 ? 0 : 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    ctx.err(`${pc.red(`error: ${message}`)}\n`);
    return 1;
  }
  return ctx.exitCode;
}
