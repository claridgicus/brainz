// Pins the user-facing Claude plugin (integrations/claude/brainz) to what Cowork,
// claude.ai and the Claude directory accept: see SPEC-CLOUD.md "Claude plugin".
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const pluginDir = path.join(root, "integrations", "claude", "brainz");
const PRODUCTION_MCP_URL = "https://brainz.brownmatter.ai/mcp";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** Every file under dir, as plugin-relative posix paths. */
function walk(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join("/")];
  });
}

/** Parse a markdown file's YAML front matter (flat keys, `>-` folded scalars). */
function frontMatter(file) {
  const text = readFileSync(file, "utf8");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, `${file} has front matter`);
  const out = {};
  let key = null;
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      out[key] = kv[2] === ">-" ? "" : kv[2].replace(/^"(.*)"$/, "$1");
    } else if (key && /^\s+\S/.test(line)) {
      out[key] = `${out[key]} ${line.trim()}`.trim();
    }
  }
  return out;
}

test("manifest has the fields every surface and the directory read", () => {
  const m = readJson(path.join(pluginDir, ".claude-plugin", "plugin.json"));
  assert.equal(m.name, "brainz"); // permanent identity: never rename
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
  assert.ok(m.description.length > 40);
  assert.equal(m.author?.name, "Brownmatter");
  assert.equal(m.license, "MIT");
  assert.ok(existsSync(path.join(pluginDir, m.icon)), "icon file exists");
  assert.ok(existsSync(path.join(pluginDir, "LICENSE")));
});

test("connector is the production /mcp over http with no credentials", () => {
  const { mcpServers } = readJson(path.join(pluginDir, ".mcp.json"));
  assert.deepEqual(Object.keys(mcpServers), ["brainz"]);
  // Exactly type + url: no headers, no ${user_config.*} (Cowork can't prompt), no oauth block.
  assert.deepEqual(mcpServers.brainz, { type: "http", url: PRODUCTION_MCP_URL });
});

test("nothing Cowork refuses or can't run: no bin/, hooks, scripts or binaries", () => {
  const files = walk(pluginDir);
  assert.ok(!existsSync(path.join(pluginDir, "bin")), "a top-level bin/ makes claude.ai and Cowork refuse the plugin");
  assert.ok(!existsSync(path.join(pluginDir, "hooks")), "no hooks: they would need the local CLI");
  for (const f of files) {
    assert.match(f, /\.(md|json|png)$|^LICENSE$/, `unexpected file type in the plugin: ${f}`);
    assert.ok(statSync(path.join(pluginDir, f)).size < 256 * 1024, `${f} is under the directory's 256 KiB limit`);
  }
});

test("README is long enough for the directory (40+ words outside code blocks)", () => {
  const readme = readFileSync(path.join(pluginDir, "README.md"), "utf8").replace(/```[\s\S]*?```/g, "");
  assert.ok(readme.split(/\s+/).filter(Boolean).length >= 40);
});

test("skills and commands have valid front matter", () => {
  const skillsDir = path.join(pluginDir, "skills");
  const skills = readdirSync(skillsDir);
  assert.deepEqual(skills.sort(), ["brainz", "brainz-tasks"]);
  for (const s of skills) {
    const fm = frontMatter(path.join(skillsDir, s, "SKILL.md"));
    assert.equal(fm.name, s, "skill folder name matches its name field");
    assert.ok(fm.description.length > 40, `${s} has a description`);
  }
  const commands = readdirSync(path.join(pluginDir, "commands"));
  assert.deepEqual(commands.sort(), ["context.md", "decide.md", "tasks.md"]);
  for (const c of commands) {
    assert.ok(frontMatter(path.join(pluginDir, "commands", c)).description, `${c} has a description`);
  }
});

test("the root marketplace lists the plugin under its manifest name, with a path that exists", () => {
  const market = readJson(path.join(root, ".claude-plugin", "marketplace.json"));
  assert.equal(market.name, "brainz");
  for (const entry of market.plugins) {
    assert.match(entry.source, /^\.\/[^.]/, `${entry.name}: relative source from the repo root, no ..`);
    const manifest = readJson(path.join(root, entry.source, ".claude-plugin", "plugin.json"));
    assert.equal(manifest.name, entry.name, "entry name and manifest name match");
  }
  assert.ok(market.plugins.some((p) => p.name === "brainz" && p.source === "./integrations/claude/brainz"));
});
