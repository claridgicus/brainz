import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  burndownResultSchema,
  dreamDiaryOutputSchema,
  dreamRunOutputSchema,
  dreamStatusOutputSchema,
  cliContextJsonSchema,
  cliAddJsonSchema,
  cliCreateTaskJsonSchema,
  cliInitJsonSchema,
  cliMigrateJsonSchema,
  cliOrphansJsonSchema,
  cliTaskEventsJsonSchema,
  createTaskConflictSchema,
  cliRelatedJsonSchema,
  cliSearchJsonSchema,
  cliTransitionJsonSchema,
  cliValidateJsonSchema,
  cliWorkflowJsonSchema,
} from "@brainz/contracts";
import type { z } from "zod";
import { runCli } from "../src/program.js";
import { resolvePackageDir } from "../src/spawn.js";

// These tests make git vaults under the temp dir. When TMPDIR sits inside a
// git checkout, that checkout must not count as their enclosing repository
// (brainz and git both honour the ceiling).
process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const DEMO_VAULT = fileURLToPath(new URL("../../../examples/demo-vault", import.meta.url));
const DIST_BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  // Vaults scaffolded by `init` default to the cloudflare embedding provider;
  // blank out credentials so tests stay offline (keyword-only, no network).
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "brainz-cli-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Copy the demo vault (sans derived .brainz) into a fresh temp dir. */
async function copyDemoVault(): Promise<string> {
  const dir = await makeDir();
  await cp(DEMO_VAULT, dir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes(".brainz"),
  });
  return dir;
}

interface RunResult {
  code: number;
  out: string;
  err: string;
}

async function run(args: string[], stdin = ""): Promise<RunResult> {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    readStdin: async () => stdin,
  });
  return { code, out, err };
}

const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "h", GIT_AUTHOR_EMAIL: "h@h", GIT_COMMITTER_NAME: "h", GIT_COMMITTER_EMAIL: "h@h" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Assert a --json payload parses with its @brainz/contracts schema (the anti-drift guarantee). */
function expectContract(schema: z.ZodTypeAny, value: unknown): void {
  const parsed = schema.safeParse(value);
  expect(
    parsed.success,
    `--json output does not match contract schema: ${
      parsed.success ? "" : JSON.stringify(parsed.error.issues)
    }`,
  ).toBe(true);
}

describe("brainz init", () => {
  it("scaffolds config, concepts dir, sample note, and .gitignore", async () => {
    const dir = await makeDir();
    const res = await run(["init", dir]);
    expect(res.code).toBe(0);
    expect(existsSync(path.join(dir, "brainz.config.json"))).toBe(true);
    expect(existsSync(path.join(dir, "concepts", "welcome.md"))).toBe(true);
    expect(existsSync(path.join(dir, ".gitignore"))).toBe(true);
    expect(res.out).toContain("Next steps");
    // The steps start with `cd <dir>`, so a --vault <dir> after it would point inside itself.
    expect(res.out).toContain(`cd ${dir}`);
    expect(res.out).not.toContain("--vault");
    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(config.name).toBe(path.basename(dir));
    expect(config.embedding).toEqual({ provider: "cloudflare" });
    expect(res.out).toContain("CLOUDFLARE_ACCOUNT_ID");
    // The suggested first concept is linked, so the orphan guard accepts it.
    expect(res.out).toContain('brainz add "My First Concept" --body "..." --part-of welcome');
    const add = await run(["add", "My First Concept", "--body", "...", "--part-of", "welcome", "--vault", dir]);
    expect(add.code).toBe(0);
  });

  it("skips existing files on re-run", async () => {
    const dir = await makeDir();
    await run(["init", dir]);
    await writeFile(path.join(dir, "brainz.config.json"), '{"name":"keep-me"}\n');
    const res = await run(["init", dir, "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out);
    expect(parsed.created).toEqual([]);
    expect(parsed.skipped).toContain("brainz.config.json");
    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(config.name).toBe("keep-me");
  });

  it("--git puts the new vault on git: one import commit, a clean tree, and writes commit", async () => {
    const dir = realpathSync(await makeDir());
    const res = await run(["init", dir, "--git", "--json"]);
    expect(res.code, res.err).toBe(0);
    const out = JSON.parse(res.out);
    expectContract(cliInitJsonSchema, out);
    expect(out).toMatchObject({ dir, skipped: [], git: { branch: "main" } });
    expect(out.created).toEqual(["brainz.config.json", path.join("concepts", "welcome.md"), ".gitignore"]);
    expect(out.git.commit).toMatch(/^[0-9a-f]{40}$/);
    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(config.store).toBe("git");
    if (hasGit) {
      expect(git(dir, "rev-parse", "HEAD")).toBe(out.git.commit);
      expect(git(dir, "rev-list", "--count", "HEAD")).toBe("1");
      expect(git(dir, "status", "--porcelain")).toBe("");
      expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n")).toContain(".gitignore");
    }

    // A write is a commit on top of the import.
    const add = await run(["add", "Session Timeout", "--body", "x", "--part-of", "welcome", "--vault", dir, "--json"]);
    expect(add.code, add.err).toBe(0);
    if (hasGit) {
      expect(git(dir, "rev-list", "--count", "HEAD")).toBe("2");
      expect(git(dir, "status", "--porcelain")).toBe("");
    }

    // Again with --git: nothing is created, the vault stays as it is, and `git` names the head.
    const again = await run(["init", dir, "--git", "--json"]);
    expect(again.code, again.err).toBe(0);
    const second = JSON.parse(again.out);
    expectContract(cliInitJsonSchema, second);
    expect(second.created).toEqual([]);
    expect(second.git.branch).toBe("main");
    expect(second.git.commit).not.toBe(out.git.commit);
    if (hasGit) expect(second.git.commit).toBe(git(dir, "rev-parse", "HEAD"));

    // The human output names the branch and the commit.
    const human = await run(["init", dir, "--git"]);
    expect(human.code, human.err).toBe(0);
    expect(human.out).toContain(`branch main, commit ${second.git.commit.slice(0, 12)}`);
  });

  it("--git refuses a dir inside another repository without --standalone, and takes it with it", async () => {
    const outer = realpathSync(await makeDir());
    if (!hasGit) return;
    git(outer, "init", "-q", "-b", "main");
    const dir = path.join(outer, "vault");
    const refused = await run(["init", dir, "--git", "--json"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/standalone/);
    const ok = await run(["init", dir, "--git", "--standalone", "--json"]);
    expect(ok.code, ok.err).toBe(0);
    const out = JSON.parse(ok.out);
    expectContract(cliInitJsonSchema, out);
    expect(git(dir, "rev-parse", "--show-toplevel")).toBe(dir);
    expect(git(dir, "rev-parse", "HEAD")).toBe(out.git.commit);
  });

  it("--json without --git has no git field", async () => {
    const dir = await makeDir();
    const res = await run(["init", dir, "--json"]);
    const out = JSON.parse(res.out);
    expectContract(cliInitJsonSchema, out);
    expect(out.git).toBeUndefined();
  });
});

describe("brainz add / show", () => {
  it("round-trips a concept", async () => {
    const dir = await makeDir();
    await run(["init", dir]);
    const add = await run([
      "add",
      "Session Timeout",
      "--vault",
      dir,
      "--type",
      "decision",
      "--tags",
      "auth,session",
      "--product",
      "acme",
      "--body",
      "Sessions expire after 30 minutes of inactivity.",
      // A new concept must link to an existing one (orphan guard): init's welcome note.
      "--part-of",
      "welcome",
    ]);
    expect(add.code).toBe(0);
    expect(add.out).toContain("session-timeout");

    const show = await run(["show", "session-timeout", "--vault", dir, "--json"]);
    expect(show.code).toBe(0);
    const concept = JSON.parse(show.out);
    expect(concept.id).toBe("session-timeout");
    expect(concept.type).toBe("decision");
    expect(concept.tags).toEqual(["auth", "session"]);
    expect(concept.product).toBe("acme");
    expect(concept.body).toContain("30 minutes");

    const human = await run(["show", "session-timeout", "--vault", dir]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("Session Timeout");
    expect(human.out).toContain("30 minutes");
  });

  it("round-trips --code-areas and the new ontology types", async () => {
    const dir = await makeDir();
    await run(["init", dir]);
    const add = await run([
      "add",
      "Session Refresh",
      "--vault",
      dir,
      "--type",
      "story",
      "--code-areas",
      "src/auth/session.ts,apps/web/src/routes/**",
      "--body",
      "As a user I stay signed in across visits.",
      "--part-of",
      "welcome",
    ]);
    expect(add.code).toBe(0);

    const show = await run(["show", "session-refresh", "--vault", dir, "--json"]);
    const concept = JSON.parse(show.out);
    expect(concept.type).toBe("story");
    expect(concept.codeAreas).toEqual(["src/auth/session.ts", "apps/web/src/routes/**"]);

    const human = await run(["show", "session-refresh", "--vault", dir]);
    expect(human.out).toContain("code areas: src/auth/session.ts, apps/web/src/routes/**");

    const raw = await readFile(path.join(dir, "concepts", "session-refresh.md"), "utf8");
    expect(raw).toContain("code_areas:");

    // rejects a type outside the 10-type ontology
    const bad = await run(["add", "Nope", "--vault", dir, "--type", "banana", "--body", "x"]);
    expect(bad.code).toBe(1);
  });

  it("add on an existing note keeps its body unless one is given", async () => {
    const dir = await makeDir();
    await run(["init", dir]);
    const body = async () => JSON.parse((await run(["show", "billing", "--vault", dir, "--json"])).out).body.trim();
    await run(["add", "Billing", "--vault", dir, "--part-of", "welcome", "--body", "Keep me."]);
    const res = await run(["add", "Billing", "--vault", dir, "--tags", "core"]);
    expect(res.out).toContain("updated");
    expect(await body()).toBe("Keep me.");
    await run(["add", "Billing", "--vault", dir, "--body", ""]);
    expect(await body()).toBe("");
  });

  it("reads the body from stdin with --stdin", async () => {
    const dir = await makeDir();
    await run(["init", dir]);
    const res = await run(["add", "Piped Note", "--vault", dir, "--part-of", "welcome", "--stdin"], "body from stdin\n");
    expect(res.code).toBe(0);
    const show = await run(["show", "piped-note", "--vault", dir, "--json"]);
    expect(JSON.parse(show.out).body).toContain("body from stdin");
  });

  it("exits 1 for an unknown id on show", async () => {
    const dir = await copyDemoVault();
    const res = await run(["show", "nope-not-here", "--vault", dir]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("unknown concept");
  });

  it("exits 1 when the directory is not a vault", async () => {
    const dir = await makeDir();
    const res = await run(["search", "auth", "--vault", dir]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("not a brainz vault");
  });
});

describe("brainz search", () => {
  it("returns hits as JSON with --json", async () => {
    const dir = await copyDemoVault();
    const res = await run(["search", "auth", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const hits = JSON.parse(res.out);
    expectContract(cliSearchJsonSchema, hits);
    expect(Array.isArray(hits)).toBe(true);
    expect(hits.length).toBeGreaterThan(0);
    const ids = hits.map((h: { concept: { id: string } }) => h.concept.id);
    expect(ids).toContain("auth-system");
    expect(hits[0]).toHaveProperty("score");
    expect(hits[0]).toHaveProperty("snippet");
  });

  it("prints aligned human output and respects --limit", async () => {
    const dir = await copyDemoVault();
    const res = await run(["search", "contact", "--vault", dir, "--limit", "1"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("ID");
    expect(res.out).toContain("SNIPPET");
    // header + exactly one hit row
    expect(res.out.trim().split("\n")).toHaveLength(2);
  });
});

describe("brainz related", () => {
  it("lists depth-1 neighbors", async () => {
    const dir = await copyDemoVault();
    const res = await run(["related", "auth-system", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const nodes = JSON.parse(res.out);
    expectContract(cliRelatedJsonSchema, nodes);
    const ids = nodes.map((n: { concept: { id: string } }) => n.concept.id);
    expect(ids).toContain("use-jwt-sessions");
    for (const node of nodes) expect(node.distance).toBe(1);
  });

  it("expands with --depth", async () => {
    const dir = await copyDemoVault();
    const d1 = JSON.parse((await run(["related", "auth-system", "--vault", dir, "--json"])).out);
    const d2 = JSON.parse(
      (await run(["related", "auth-system", "--vault", dir, "--depth", "2", "--json"])).out,
    );
    expect(d2.length).toBeGreaterThan(d1.length);
    expect(d2.some((n: { distance: number }) => n.distance === 2)).toBe(true);
  });

  it("exits 1 for an unknown id", async () => {
    const dir = await copyDemoVault();
    const res = await run(["related", "ghost", "--vault", dir]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("unknown concept");
  });
});

describe("brainz link", () => {
  it("adds a typed edge and persists it to frontmatter", async () => {
    const dir = await copyDemoVault();
    const res = await run(["link", "lead", "mrr", "--relation", "related_to", "--vault", dir]);
    expect(res.code).toBe(0);
    const raw = await readFile(path.join(dir, "concepts", "lead.md"), "utf8");
    expect(raw).toContain("related_to");
    expect(raw).toContain("mrr");
    const related = JSON.parse((await run(["related", "mrr", "--vault", dir, "--json"])).out);
    const ids = related.map((n: { concept: { id: string } }) => n.concept.id);
    expect(ids).toContain("lead");
  });

  it("exits 1 when the source concept is unknown", async () => {
    const dir = await copyDemoVault();
    const res = await run(["link", "ghost", "lead", "--vault", dir]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("ghost");
  });
});

describe("brainz context", () => {
  it("prints bundle markdown to stdout and stats to stderr", async () => {
    const dir = await copyDemoVault();
    const res = await run(["context", "--query", "auth", "--vault", dir]);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/^## /);
    expect(res.out).toContain("(auth-system)");
    expect(res.err).toContain("concepts");
    expect(res.err).toContain("tokens");
  });

  it("respects --budget and reports truncation", async () => {
    const dir = await copyDemoVault();
    const full = JSON.parse(
      (await run(["context", "--query", "auth", "--vault", dir, "--json"])).out,
    );
    const tiny = JSON.parse(
      (await run(["context", "--query", "auth", "--vault", dir, "--budget", "60", "--json"])).out,
    );
    expect(full.included.length).toBeGreaterThan(tiny.included.length);
    expect(tiny.truncated).toBe(true);
    expect(tiny.approxTokens).toBeLessThanOrEqual(60);
  });

  it("accepts explicit --ids seeds", async () => {
    const dir = await copyDemoVault();
    const res = await run(["context", "--ids", "lead,mrr", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const bundle = JSON.parse(res.out);
    expectContract(cliContextJsonSchema, bundle);
    const ids = bundle.included.map((m: { id: string }) => m.id);
    expect(ids).toContain("lead");
    expect(ids).toContain("mrr");
  });

  it("exits 1 without --query or --ids", async () => {
    const dir = await copyDemoVault();
    const res = await run(["context", "--vault", dir]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("--query");
  });
});

describe("brainz reindex", () => {
  it("reports counts and embedding status", async () => {
    const dir = await copyDemoVault();
    const res = await run(["reindex", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const stats = JSON.parse(res.out);
    expect(stats.concepts).toBe(13);
    expect(stats.edges).toBeGreaterThan(0);
    expect(stats.embeddingStatus).toBe("unavailable"); // demo vault: provider "none"
    const human = await run(["reindex", "--vault", dir]);
    expect(human.out).toContain("embeddings: unavailable");
  });
});

describe("brainz validate", () => {
  it("exits 0 on the demo vault with exactly 2 broken-link warnings", async () => {
    const dir = await copyDemoVault();
    const res = await run(["validate", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const result = JSON.parse(res.out);
    expectContract(cliValidateJsonSchema, result);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(2);
    const text = result.warnings.map((w: { message: string }) => w.message).join("\n");
    expect(text).toContain("csv-parser");
    expect(text).toContain("use-mysql");
  });

  it("exits 1 on duplicate ids", async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, "concepts"), { recursive: true });
    await writeFile(
      path.join(dir, "brainz.config.json"),
      '{"name":"dupes","embedding":{"provider":"none"}}\n',
    );
    await writeFile(path.join(dir, "concepts", "a.md"), "---\nid: dup-x\ntitle: A\n---\n\nA body\n");
    await writeFile(path.join(dir, "concepts", "b.md"), "---\nid: dup-x\ntitle: B\n---\n\nB body\n");
    const res = await run(["validate", "--vault", dir, "--json"]);
    expect(res.code).toBe(1);
    const result = JSON.parse(res.out);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e: { message: string }) => e.message.includes('duplicate id "dup-x"'))).toBe(
      true,
    );
  });

  it("exits 1 on unparseable frontmatter (which core silently skips)", async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, "concepts"), { recursive: true });
    await writeFile(
      path.join(dir, "brainz.config.json"),
      '{"name":"bad-fm","embedding":{"provider":"none"}}\n',
    );
    await writeFile(
      path.join(dir, "concepts", "broken.md"),
      "---\ntitle: [unclosed\nstatus active\n---\n\nbody\n",
    );
    const res = await run(["validate", "--vault", dir, "--json"]);
    expect(res.code).toBe(1);
    const result = JSON.parse(res.out);
    expect(
      result.errors.map((e: { message: string }) => e.message),
    ).toEqual([expect.stringMatching(/^unparseable frontmatter: broken YAML at line \d+, column \d+: \S/)]);
  });

  it("reports a JavaScript frontmatter block without running it", async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, "concepts"), { recursive: true });
    await writeFile(path.join(dir, "brainz.config.json"), '{"name":"js-fm","embedding":{"provider":"none"}}\n');
    await writeFile(path.join(dir, "concepts", "good.md"), "---\nid: good\ntitle: Good\n---\n\nbody\n");
    await writeFile(
      path.join(dir, "concepts", "evil.md"),
      '---js\n{ id: (globalThis.__validateRan = true, "evil") }\n---\n\nbody\n',
    );
    const res = await run(["validate", "--vault", dir, "--json"]);
    expect((globalThis as { __validateRan?: boolean }).__validateRan).toBeUndefined();
    expect(res.code).toBe(1);
    const result = JSON.parse(res.out);
    expect(result.errors).toEqual([
      { file: path.join("concepts", "evil.md"), message: expect.stringMatching(/^unparseable frontmatter: frontmatter must be YAML, not "js"/) },
    ]);
    expect(result.concepts).toBe(1);
  });
});

describe("brainz hook", () => {
  it("prints the session-hook playbook without needing a vault", async () => {
    const res = await run(["hook", "--client", "claude-code"]);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/^# Session hook playbook/);
    expect(res.out).toContain('"SessionStart"');
    const json = await run(["hook", "--json"]);
    expect(JSON.parse(json.out).playbook).toContain("AGENTS.md");
  });

  it("--install writes the primer and merges the hook, preserving existing settings", async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, ".claude"), { recursive: true });
    const settingsPath = path.join(dir, ".claude", "settings.json");
    const mine = { hooks: [{ type: "command", command: "echo hi" }] };
    await writeFile(
      settingsPath,
      JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, hooks: { SessionStart: [mine] } }),
    );

    const first = await run(["hook", "--install", "--dir", dir, "--json"]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out).settingsChanged).toBe(true);
    const primer = await readFile(path.join(dir, ".claude", "brainz-session.md"), "utf8");
    expect(primer).toContain("`get_context`");
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    expect(settings.permissions).toEqual({ allow: ["Bash(ls:*)"] });
    expect(settings.hooks.SessionStart).toEqual([
      mine,
      { hooks: [{ type: "command", command: 'cat "$CLAUDE_PROJECT_DIR/.claude/brainz-session.md"' }] },
    ]);

    // Idempotent: a second install adds nothing.
    const second = await run(["hook", "--install", "--dir", dir, "--json"]);
    expect(JSON.parse(second.out).settingsChanged).toBe(false);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(settings);
  });

  it("--install upgrades the older relative hook in place", async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, ".claude"), { recursive: true });
    const settingsPath = path.join(dir, ".claude", "settings.json");
    const old = { hooks: [{ type: "command", command: "cat .claude/brainz-session.md", timeout: 5 }] };
    await writeFile(settingsPath, JSON.stringify({ hooks: { SessionStart: [old] } }));
    const res = await run(["hook", "--install", "--dir", dir, "--json"]);
    expect(JSON.parse(res.out).settingsChanged).toBe(true);
    expect(JSON.parse(await readFile(settingsPath, "utf8")).hooks.SessionStart).toEqual([
      { hooks: [{ type: "command", command: 'cat "$CLAUDE_PROJECT_DIR/.claude/brainz-session.md"', timeout: 5 }] },
    ]);
  });

  it("--install refuses to clobber an unparseable settings.json", async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, ".claude"), { recursive: true });
    await writeFile(path.join(dir, ".claude", "settings.json"), "{ not json");
    const res = await run(["hook", "--install", "--dir", dir]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("not valid JSON");
    expect(await readFile(path.join(dir, ".claude", "settings.json"), "utf8")).toBe("{ not json");
    expect(existsSync(path.join(dir, ".claude", "brainz-session.md"))).toBe(false);
  });
});

describe("brainz onboard", () => {
  it("prints the playbook (default) and a --json variant", async () => {
    const dir = await copyDemoVault();
    const res = await run(["onboard", "--vault", dir, "--product-name", "Acme CRM"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("Onboarding playbook — Acme CRM");
    expect(res.out).not.toContain("20–60 concepts");
    expect(res.out).toContain("200–800+ concepts");
    expect(res.out).toContain("`domain`");
    expect(res.out).toContain("realized_by");

    const json = await run(["onboard", "--vault", dir, "--json"]);
    const parsed = JSON.parse(json.out);
    expect(parsed.onboarded).toBe(false);
    expect(parsed.playbook).toContain("# Onboarding playbook");
  });

  it("--status reports state; --complete stores the summary and flips it", async () => {
    const dir = await copyDemoVault();
    const before = await run(["onboard", "--status", "--vault", dir, "--json"]);
    const status = JSON.parse(before.out);
    expect(status.onboarded).toBe(false);
    expect(status.conceptCount).toBeGreaterThanOrEqual(13);
    expect(status.byType.decision).toBeGreaterThan(0);

    const missingSummary = await run(["onboard", "--complete", "--vault", dir]);
    expect(missingSummary.code).toBe(1);
    expect(missingSummary.err).toContain("--summary");

    const complete = await run([
      "onboard",
      "--complete",
      "--summary",
      "Indexed the demo product.",
      "--vault",
      dir,
      "--json",
    ]);
    expect(complete.code).toBe(0);
    expect(JSON.parse(complete.out)).toMatchObject({
      ok: true,
      onboarded: true,
      summaryConceptId: "product-onboarding-summary",
    });

    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(typeof config.onboardedAt).toBe("string");

    const after = await run(["onboard", "--status", "--vault", dir]);
    expect(after.code).toBe(0);
    expect(after.out).toContain("onboarded");
    expect(after.out).not.toContain("not onboarded");

    const summary = await run(["show", "product-onboarding-summary", "--vault", dir, "--json"]);
    const concept = JSON.parse(summary.out);
    expect(concept.type).toBe("spec");
    expect(concept.body).toContain("Indexed the demo product.");
  });
});

describe("brainz sync", () => {
  it("prints the DRIFT playbook (default), not the onboarding playbook", async () => {
    const dir = await copyDemoVault();
    const res = await run(["sync", "--vault", dir, "--product-name", "Acme CRM"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("Sync playbook — Acme CRM");
    expect(res.out).not.toContain("Onboarding playbook");
    expect(res.out).toContain("Diff the codebase since the last sync");
    expect(res.out).toContain("Update stale concepts whose code_areas changed");
    expect(res.out).toContain("Index new / un-mapped work");

    const json = await run(["sync", "--vault", dir, "--json"]);
    const parsed = JSON.parse(json.out);
    expect(parsed.playbook).toContain("# Sync playbook");
  });

  it("--status reports sync state; --complete records last_synced_at and appends the log", async () => {
    const dir = await copyDemoVault();
    // Onboard first (the initial sync point) so sync makes sense.
    await run([
      "onboard", "--complete", "--summary", "Initial index.", "--vault", dir, "--json",
    ]);

    const before = await run(["sync", "--status", "--vault", dir, "--json"]);
    const status = JSON.parse(before.out);
    expect(status.onboarded).toBe(true);
    expect(typeof status.lastSyncedAt).toBe("string");
    expect(status.stale).toBe(false);

    const missingSummary = await run(["sync", "--complete", "--vault", dir]);
    expect(missingSummary.code).toBe(1);
    expect(missingSummary.err).toContain("--summary");

    const complete = await run([
      "sync", "--complete", "--summary", "Re-synced billing after the refactor.", "--vault", dir, "--json",
    ]);
    expect(complete.code).toBe(0);
    expect(JSON.parse(complete.out)).toMatchObject({
      ok: true,
      summaryConceptId: "product-onboarding-summary",
    });

    const config = JSON.parse(await readFile(path.join(dir, "brainz.config.json"), "utf8"));
    expect(typeof config.lastSyncedAt).toBe("string");

    // The summary concept is a RUNNING log: both notes survive.
    const summary = await run(["show", "product-onboarding-summary", "--vault", dir, "--json"]);
    const concept = JSON.parse(summary.out);
    expect(concept.body).toContain("Initial index.");
    expect(concept.body).toContain("Re-synced billing after the refactor.");
  });
});

describe("mcp/web runtime resolution", () => {
  it("resolvePackageDir returns null for a package that is not installed", () => {
    expect(resolvePackageDir("@brainz/definitely-not-a-real-package")).toBeNull();
  });

  it("resolvePackageDir finds an installed package without importing it", () => {
    const dir = resolvePackageDir("@brainz/core");
    expect(dir).not.toBeNull();
    expect(existsSync(path.join(dir!, "package.json"))).toBe(true);
  });
});

describe("dist smoke tests (child process)", () => {
  it("brainz search works from the built binary", async () => {
    const dir = await copyDemoVault();
    const res = spawnSync(
      process.execPath,
      [DIST_BIN, "search", "auth", "--vault", dir, "--json"],
      { encoding: "utf8" },
    );
    expect(res.status).toBe(0);
    const hits = JSON.parse(res.stdout);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("brainz context pipes markdown to stdout, stats to stderr", async () => {
    const dir = await copyDemoVault();
    const res = spawnSync(process.execPath, [DIST_BIN, "context", "--query", "auth", "--vault", dir], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^## /);
    expect(res.stderr).toContain("tokens");
  });

  it("exits 1 with a usage error for unknown commands", () => {
    const res = spawnSync(process.execPath, [DIST_BIN, "frobnicate"], { encoding: "utf8" });
    expect(res.status).toBe(1);
  });
});

describe("brainz dream", () => {
  it("status → run (light only) → diary, --json matching the dream contract", async () => {
    const dir = await copyDemoVault();
    const status = await run(["dream", "--vault", dir, "--json"]);
    expect(status.code).toBe(0);
    expect(dreamStatusOutputSchema.parse(JSON.parse(status.out))).toMatchObject({
      enabled: true,
      lastDreamAt: null,
    });

    const ran = await run(["dream", "run", "--vault", dir, "--json"]);
    expect(ran.code).toBe(0);
    const res = dreamRunOutputSchema.parse(JSON.parse(ran.out));
    expect(res.entry?.status).toBe("light-only");

    const diary = await run(["dream", "diary", "--vault", dir, "--json"]);
    expect(dreamDiaryOutputSchema.parse(JSON.parse(diary.out)).entries[0].id).toBe(res.id);

    const human = await run(["dream", "diary", "--vault", dir]);
    expect(human.out).toContain("REM:** skipped");

    const bad = await run(["dream", "revert", "--vault", dir]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("dream id");
  });
  it("configure sets every setting via flags, validated by the wire schema", async () => {
    const dir = await copyDemoVault();
    const res = await run([
      "dream", "configure", "--vault", dir, "--json",
      "--mode", "propose", "--run-hour", "4", "--cadence", "48",
      "--phases", "merges,links", "--min-merge", "0.9", "--max-links", "3",
      "--max-touch-fraction", "0.1", "--llm-provider", "byok", "--llm-model", "claude-sonnet-5-5",
    ]);
    expect(res.code).toBe(0);
    const status = dreamStatusOutputSchema.parse(JSON.parse(res.out));
    expect(status.settings).toMatchObject({
      mode: "propose",
      runHourUtc: 4,
      cadenceHours: 48,
      phases: { merges: true, promotions: false, links: true, contradictions: false },
      thresholds: { merge: 0.9 },
      caps: { maxLinks: 3 },
      lossRail: { maxTouchFraction: 0.1 },
      llm: { provider: "byok", model: "claude-sonnet-5-5" },
    });
    const cleared = await run(["dream", "configure", "--vault", dir, "--json", "--run-hour", "none", "--disable"]);
    expect(dreamStatusOutputSchema.parse(JSON.parse(cleared.out)).settings).toMatchObject({
      enabled: false,
      runHourUtc: null,
      mode: "propose",
    });
    const human = await run(["dream", "--vault", dir]);
    expect(human.out).toContain("mode propose");

    const loose = await run(["dream", "configure", "--vault", dir, "--max-touch-fraction", "0.5"]);
    expect(loose.code).toBe(1);
    expect(loose.err).toContain("lossRail.maxTouchFraction");
    const badPhase = await run(["dream", "configure", "--vault", dir, "--phases", "naps"]);
    expect(badPhase.code).toBe(1);

    const apply = await run(["dream", "apply", "--vault", dir]);
    expect(apply.code).toBe(1);
    expect(apply.err).toContain("dream id");
    const notPending = await run(["dream", "apply", "dream-nope", "--vault", dir]);
    expect(notPending.code).toBe(1);
  });
});

describe("brainz task-events / migrate", () => {
  it("exits 1 on a folder vault with how to migrate", async () => {
    const dir = await copyDemoVault();
    const r = await run(["task-events", "--since", "now", "--vault", dir, "--json"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("needs a git-backed vault");
    expect(r.err).toContain("brainz migrate");
  });

  it("migrates the demo vault to git, then reads the feed", async () => {
    const dir = await copyDemoVault();
    const m = await run(["migrate", "--standalone", "--vault", dir, "--json"]);
    expect(m.code, m.err).toBe(0);
    const migrated = JSON.parse(m.out);
    expectContract(cliMigrateJsonSchema, migrated);
    expect(migrated).toMatchObject({ status: "migrated", concepts: 13, edges: 54 });
    const head = await run(["task-events", "--since", "now", "--vault", dir, "--json"]);
    expect(head.code, head.err).toBe(0);
    const headPage = JSON.parse(head.out);
    expectContract(cliTaskEventsJsonSchema, headPage);
    const { cursor } = headPage;
    expect(cursor).toMatch(/^tf2\./);
    const add = await run(["create-task", "Migrated vaults keep their feed", "--body", "x", "--domain", "auth-system", "--vault", dir]);
    expect(add.code, add.err).toBe(0);
    const page = await run(["task-events", "--since", cursor, "--vault", dir, "--json"]);
    const events = JSON.parse(page.out);
    expectContract(cliTaskEventsJsonSchema, events);
    expect(events.events.map((e: { kind: string }) => e.kind)).toContain("created");
    // An unknown cursor answers reset, still in the contract's shape.
    const reset = await run(["task-events", "--since", "tf1.do.3", "--vault", dir, "--json"]);
    expect(reset.code, reset.err).toBe(0);
    const resetPage = JSON.parse(reset.out);
    expectContract(cliTaskEventsJsonSchema, resetPage);
    expect(resetPage.reset).toBe(true);
    const human = await run(["task-events", "--vault", dir]);
    expect(human.out).toContain("cursor tf2.");
    const again = await run(["migrate", "--vault", dir, "--json"]);
    const already = JSON.parse(again.out);
    expectContract(cliMigrateJsonSchema, already);
    expect(already).toMatchObject({ status: "already", historyCommits: 0, events: 0, concepts: 14 });
  });
});

describe("brainz create-task", () => {
  it("creates, refuses a re-file and a near-duplicate, then resolves with --duplicate-of and --force", async () => {
    const dir = await copyDemoVault();
    const first = await run([
      "create-task",
      "Contact import drops rows with unicode names",
      "--body",
      "Importing a CSV with unicode contact names drops those rows.",
      "--tags",
      "bug",
      "--domain",
      "contact-import",
      "--vault",
      dir,
      "--json",
    ]);
    expect(first.code).toBe(0);
    const task = JSON.parse(first.out);
    expectContract(cliCreateTaskJsonSchema, task);
    expect(task).toMatchObject({ type: "task", taskStatus: "open", resolution: "created" });

    const again = await run(["create-task", "Contact import drops rows with unicode names", "--vault", dir, "--json"]);
    expect(again.code).toBe(1);
    expectContract(createTaskConflictSchema, JSON.parse(again.out));
    expect(JSON.parse(again.out)).toMatchObject({ conflict: "exists", existing: { id: task.id } });

    const near = [
      "create-task",
      "Contact import drops unicode names rows",
      "--body",
      "Unicode contact names are dropped by the CSV import.",
      "--domain",
      "contact-import",
    ];
    const similar = await run([...near, "--vault", dir]);
    expect(similar.code).toBe(1);
    expect(similar.err).toContain("similar task");
    expect(similar.err).toContain(task.id);
    expect(similar.err).toContain("--duplicate-of");

    const merged = await run([...near, "--duplicate-of", task.id, "--tags", "import", "--vault", dir, "--json"]);
    expect(merged.code).toBe(0);
    const m = JSON.parse(merged.out);
    expectContract(cliCreateTaskJsonSchema, m);
    expect(m).toMatchObject({ id: task.id, resolution: "merged", reopened: false, tags: ["bug", "import"] });
    expect(m.body).toContain("## Also reported");

    const forced = await run([...near, "--force", "--vault", dir]);
    expect(forced.code).toBe(0);
    expect(forced.out).toContain("created (forced");
  });

  it("refuses an unlinked task with suggestions, even with --force; --allow-orphan creates it unlinked", async () => {
    const dir = await copyDemoVault();
    const refused = await run(["create-task", "Zebra stripes quokka", "--vault", dir, "--json"]);
    expect(refused.code).toBe(1);
    expectContract(createTaskConflictSchema, JSON.parse(refused.out));
    expect(JSON.parse(refused.out)).toMatchObject({ conflict: "unlinked" });
    const human = await run(["create-task", "Zebra stripes quokka", "--vault", dir]);
    expect(human.err).toContain("must link to the graph");
    expect(human.err).toContain("--domain");
    const forced = await run(["create-task", "Zebra stripes quokka", "--force", "--vault", dir, "--json"]);
    expect(forced.code).toBe(1);
    expect(JSON.parse(forced.out)).toMatchObject({ conflict: "unlinked" });
    const allowed = await run(["create-task", "Zebra stripes quokka", "--allow-orphan", "--vault", dir]);
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain("created (unlinked: --allow-orphan)");
  });
});

describe("brainz add (orphan guard)", () => {
  it("--json reports the auto-link a new unlinked concept got", async () => {
    const dir = await copyDemoVault();
    const res = await run(["add", "Scoring weights", "--body", "Weights used by lead-scoring.", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const saved = JSON.parse(res.out);
    expectContract(cliAddJsonSchema, saved);
    expect(saved.autoLinked).toMatchObject({ id: "lead-scoring" });
  });
});

describe("brainz orphans", () => {
  it("lists orphans as a preview, then --attach links the clear matches", async () => {
    const dir = await copyDemoVault();
    // A legacy orphan (written before the guard): --allow-orphan is the admin escape.
    await run(["add", "Zebra glossary", "--type", "glossary", "--body", "Stripes.", "--allow-orphan", "--vault", dir]);
    const preview = await run(["orphans", "--vault", dir, "--json"]);
    expect(preview.code).toBe(0);
    const report = JSON.parse(preview.out);
    expectContract(cliOrphansJsonSchema, report);
    expect(report.dryRun).toBe(true);
    expect(report.orphans).toBeGreaterThanOrEqual(1);
    expect(report.unmatched.map((u: { id: string }) => u.id)).toContain("zebra-glossary");

    const dry = await run(["orphans", "--attach", "--dry-run", "--vault", dir, "--json"]);
    expect(JSON.parse(dry.out).dryRun).toBe(true);
    expect((await run(["orphans", "--dry-run", "--vault", dir])).code).not.toBe(0);

    const attached = await run(["orphans", "--attach", "--vault", dir]);
    expect(attached.code).toBe(0);
    expect(attached.out).toMatch(/orphan\(s\); linked \d+/);
    const validate = await run(["validate", "--vault", dir, "--json"]);
    const v = JSON.parse(validate.out);
    expect(v.orphanIds).toContain("zebra-glossary");
    expect(v.orphans).toBe(v.orphanIds.length);
  });
});

describe("brainz burndown", () => {
  it("adds an iteration and a pointed task, then reports the burndown", async () => {
    const dir = await copyDemoVault();
    const it1 = await run(["add", "Sprint 9", "--type", "iteration", "--start", "2026-11-02", "--end", "2026-11-13", "--part-of", "lead-scoring", "--vault", dir, "--json"]);
    expect(it1.code).toBe(0);
    expect(JSON.parse(it1.out)).toMatchObject({ type: "iteration", startDate: "2026-11-02", endDate: "2026-11-13" });
    const t = await run(["add", "Wire the chart", "--type", "task", "--estimate", "5", "--part-of", "sprint-9", "--vault", dir, "--json"]);
    expect(t.code).toBe(0);
    expect(JSON.parse(t.out)).toMatchObject({ estimate: 5 });

    const json = await run(["burndown", "sprint-9", "--unit", "points", "--vault", dir, "--json"]);
    expect(json.code).toBe(0);
    const r = JSON.parse(json.out);
    expectContract(burndownResultSchema, r);
    expect(r.scope).toMatchObject({ id: "sprint-9", type: "iteration" });
    expect(r.totals).toMatchObject({ scope: 5, open: 5, done: 0 });

    const human = await run(["burndown", "sprint-9", "--vault", dir]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("Sprint 9");
    expect(human.out).toContain("1 tasks remaining");
    expect(human.out).toContain("projected:");
  });

  it("errors on an unknown scope and a bad option", async () => {
    const dir = await copyDemoVault();
    const res = await run(["burndown", "no-such-scope", "--vault", dir]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("unknown burndown scope");
    const bad = await run(["add", "X", "--start", "soon", "--vault", dir]);
    expect(bad.code).not.toBe(0);
  });
});

describe("brainz decision", () => {
  it("says it isn't supported on local vaults yet, and changes nothing", async () => {
    const dir = await copyDemoVault();
    const files = async () => (await readdir(dir, { recursive: true })).sort();
    const before = await files();
    for (const args of [["ask", "Import vCards?", "--governs", "contact-import"], ["answer", "x", "--option", "yes"], ["list", "--json"], ["get", "x"]]) {
      const res = await run(["decision", ...args, "--vault", dir]);
      expect(res.code, args.join(" ")).toBe(1);
      expect(res.out).toBe("");
      expect(res.err).toContain(`brainz decision ${args[0]} is not supported on local vaults yet`);
    }
    expect(await files()).toEqual(before);
  });
});

describe("brainz workflow / transition", () => {
  const TICKETS = {
    states: [
      { id: "new", bucket: "open" },
      { id: "in_progress", label: "In progress", bucket: "taken" },
      { id: "done", bucket: "done" },
      { id: "rejected", bucket: "done" },
    ],
    transitions: { new: ["in_progress", "rejected"], in_progress: ["done"] },
  };

  /** The demo vault with the ticket workflow and one new task; returns the workflow file and task id too. */
  async function ticketVault(): Promise<{ dir: string; file: string; id: string }> {
    const dir = await copyDemoVault();
    const file = path.join(await makeDir(), "workflow.json");
    await writeFile(file, JSON.stringify(TICKETS));
    expect((await run(["workflow", "--set", file, "--vault", dir])).code).toBe(0);
    const made = await run(["create-task", "Theme publish fails", "--domain", "contact-import", "--vault", dir, "--json"]);
    expect(made.code).toBe(0);
    return { dir, file, id: (JSON.parse(made.out) as { id: string }).id };
  }

  async function workflowOf(dir: string): Promise<unknown> {
    const res = await run(["workflow", "--vault", dir, "--json"]);
    expect(res.code).toBe(0);
    const value: unknown = JSON.parse(res.out);
    expectContract(cliWorkflowJsonSchema, value);
    return value;
  }

  it("shows the default, --set replaces it, --reset goes back (--json parses with the contract)", async () => {
    const dir = await copyDemoVault();
    expect(await workflowOf(dir)).toMatchObject({ isDefault: true, workflow: { states: [{ id: "open" }, { id: "taken" }, { id: "done" }] } });
    const file = path.join(await makeDir(), "workflow.json");
    await writeFile(file, JSON.stringify(TICKETS));
    const set = await run(["workflow", "--set", file, "--vault", dir, "--json"]);
    expect(set.code).toBe(0);
    expectContract(cliWorkflowJsonSchema, JSON.parse(set.out));
    expect(JSON.parse(set.out)).toEqual({ workflow: TICKETS, isDefault: false });
    expect(await workflowOf(dir)).toEqual({ workflow: TICKETS, isDefault: false });

    const human = await run(["workflow", "--vault", dir]);
    expect(human.out).toMatch(/in_progress.*taken.*In progress.*→ done/);
    expect(human.out).toMatch(/rejected.*→ \(none\)/);

    const reset = await run(["workflow", "--reset", "--vault", dir, "--json"]);
    expect(reset.code).toBe(0);
    expectContract(cliWorkflowJsonSchema, JSON.parse(reset.out));
    expect(JSON.parse(reset.out)).toMatchObject({ isDefault: true });
    expect(await workflowOf(dir)).toMatchObject({ isDefault: true });
  });

  it("exits 1 and changes nothing on --set with --reset, a missing file, bad JSON or an invalid workflow", async () => {
    const { dir, file } = await ticketVault();
    const both = await run(["workflow", "--set", file, "--reset", "--vault", dir]);
    expect(both.code).toBe(1);
    expect(both.err).toContain("--set and --reset conflict");

    const missing = await run(["workflow", "--set", `${file}.nope`, "--vault", dir]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("cannot read");

    await writeFile(file, "{not json");
    const bad = await run(["workflow", "--set", file, "--vault", dir, "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("cannot read");
    expect(bad.out).toBe("");

    await writeFile(file, JSON.stringify({ ...TICKETS, transitions: { new: ["ghost"] } }));
    const invalid = await run(["workflow", "--set", file, "--vault", dir]);
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain("invalid task workflow: transitions");

    expect(await workflowOf(dir)).toEqual({ workflow: TICKETS, isDefault: false });
  });

  it("transition moves a task; --json is {task, from, to} like transition_task", async () => {
    const { dir, id } = await ticketVault();
    const moved = await run(["transition", id, "in_progress", "--by", "ops", "--note", "on it", "--vault", dir, "--json"]);
    expect(moved.code).toBe(0);
    const value = JSON.parse(moved.out);
    expectContract(cliTransitionJsonSchema, value);
    expect(value).toMatchObject({
      from: "new",
      to: "in_progress",
      task: { id, type: "task", state: "in_progress", taskStatus: "taken", takenBy: "ops" },
    });
    const human = await run(["transition", id, "done", "--vault", dir]);
    expect(human.code).toBe(0);
    expect(human.out).toContain(id);
    expect(human.out).toMatch(/in_progress → .*done.* \(done\)/);
  });

  it("transition exits 1 on a refused move, an unknown state, an unknown id and a non-task", async () => {
    const { dir, id } = await ticketVault();
    const refused = await run(["transition", id, "done", "--vault", dir, "--json"]);
    expect(refused.code).toBe(1);
    expect(refused.out).toBe("");
    expect(refused.err).toContain("in_progress, rejected");
    const unknown = await run(["transition", id, "ghost", "--vault", dir]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("ghost");
    const missing = await run(["transition", "nope", "done", "--vault", dir]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('no task with id "nope"');
    const domain = await run(["transition", "contact-import", "done", "--vault", dir]);
    expect(domain.code).toBe(1);
    expect(domain.err).toContain("is not a task");
    const show = await run(["show", id, "--vault", dir, "--json"]);
    expect(JSON.parse(show.out)).toMatchObject({ state: "new", taskStatus: "open" });
  });
});
