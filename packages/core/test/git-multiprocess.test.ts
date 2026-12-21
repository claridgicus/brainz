/**
 * Several processes writing one git-backed vault at once, with no daemon
 * (spec-git-native-datamodel section 6): the ref's lockfile CAS serializes
 * them. Two child processes race to take the same tasks (each task is
 * claimed exactly once), race upserts and links on shared and own notes
 * (nothing is lost), and race near-duplicate create_task calls (one is
 * created, the other refused). The children run the built @brainz/core
 * (dist), like the CLI and the MCP server do.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Vault, migrateVault } from "../src/index.js";

// These tests make git vaults under the temp dir. When TMPDIR sits inside a
// git checkout, that checkout must not count as their enclosing repository
// (brainz and git both honour the ceiling).
process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const CORE_DIST = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const CHILD = `
const [coreUrl, dir, who, mode, goFile] = process.argv.slice(2);
const { Vault } = await import(coreUrl);
const vault = await Vault.open(dir);
const fs = await import("node:fs");
while (!fs.existsSync(goFile)) await new Promise((r) => setTimeout(r, 2));
const out = [];
if (mode === "take") {
  const ids = vault.listConcepts({ type: "task" }).map((t) => t.id).sort();
  if (who === "b") ids.reverse();
  for (const id of ids) {
    try {
      await vault.takeTask({ id, takenBy: who });
      out.push(["took", id]);
    } catch (err) {
      out.push(["refused", id, String(err.message)]);
    }
  }
} else if (mode === "dup") {
  // Near-duplicate titles with different slugs: the guard must refuse one.
  const title = who === "a" ? "Invoice retry drops events" : "Invoice retry drops events on replay";
  out.push(["created", await vault.createTask({ domain: "ops", title, body: "" })]);
} else {
  for (let i = 0; i < 8; i++) {
    await vault.upsertConcept({ id: who + "-" + i, title: who + " " + i, body: "from " + who + ", see [[hub]]", type: "concept" });
    await vault.link("hub", who + "-" + i, "related_to");
    out.push(["wrote", who + "-" + i]);
  }
}
vault.close();
process.stdout.write(JSON.stringify(out));
`;

function runChild(script: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
  });
}

async function race(dir: string, mode: "take" | "write" | "dup"): Promise<[unknown[][], unknown[][]]> {
  const script = path.join(dir, "..", `child-${mode}.mjs`);
  writeFileSync(script, CHILD);
  const go = path.join(dir, "..", `go-${mode}`);
  const coreUrl = pathToFileURL(CORE_DIST).href;
  const a = runChild(script, [coreUrl, dir, "a", mode, go]);
  const b = runChild(script, [coreUrl, dir, "b", mode, go]);
  // Both children are up and waiting: start them together.
  await new Promise((r) => setTimeout(r, 1500));
  writeFileSync(go, "");
  const [ra, rb] = await Promise.all([a, b]);
  expect(ra.code, ra.err).toBe(0);
  expect(rb.code, rb.err).toBe(0);
  return [JSON.parse(ra.out) as unknown[][], JSON.parse(rb.out) as unknown[][]];
}

describe.skipIf(!existsSync(CORE_DIST))("two processes on one git vault", () => {
  async function setup(): Promise<string> {
    const root = mkdtempSync(path.join(tmpdir(), "brainz-race-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, "vault");
    mkdirSync(path.join(dir, "concepts"), { recursive: true });
    writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "race", embedding: { provider: "none" } }));
    await migrateVault(dir);
    return dir;
  }

  it("racing take_task: every task is claimed exactly once", async () => {
    const dir = await setup();
    const seed = await Vault.open(dir);
    await seed.upsertConcept({ id: "work", title: "Work", body: "The work.", type: "domain" });
    for (let i = 0; i < 6; i++) {
      await seed.upsertConcept({ id: `task-${i}`, title: `Task ${i}`, body: "b", type: "task", taskStatus: "open", relations: { part_of: ["work"] } });
    }
    seed.close();
    const [a, b] = await race(dir, "take");
    const took = [...a, ...b].filter((r) => r[0] === "took").map((r) => r[1]);
    expect(took.sort()).toEqual(["task-0", "task-1", "task-2", "task-3", "task-4", "task-5"]);
    for (const r of [...a, ...b].filter((x) => x[0] === "refused")) expect(String(r[2])).toMatch(/already taken/);
    const vault = await Vault.open(dir);
    try {
      for (let i = 0; i < 6; i++) {
        const t = vault.getConcept(`task-${i}`)!;
        expect(t.taskStatus).toBe("taken");
        const winner = [...a, ...b].find((r) => r[0] === "took" && r[1] === `task-${i}`);
        expect(t.takenBy).toBe(a.includes(winner!) ? "a" : "b");
        // One `taken` event per task in the derived history.
        expect(vault.taskEvents().filter((e) => e.task === `task-${i}` && e.kind === "taken")).toHaveLength(1);
      }
    } finally {
      vault.close();
    }
  }, 60_000);

  it("racing upserts and links: no write is lost", async () => {
    const dir = await setup();
    const seed = await Vault.open(dir);
    await seed.upsertConcept({ id: "hub", title: "Hub", body: "links everything", type: "concept" });
    seed.close();
    await race(dir, "write");
    const vault = await Vault.open(dir);
    try {
      const out = vault.edges().filter((e) => e.from === "hub").map((e) => e.to).sort();
      const expected = ["a", "b"].flatMap((w) => Array.from({ length: 8 }, (_, i) => `${w}-${i}`)).sort();
      expect(out).toEqual(expected);
      for (const id of expected) expect(vault.getConcept(id)?.body).toContain(`from ${id[0]}`);
    } finally {
      vault.close();
    }
  }, 60_000);

  it("racing near-duplicate create_task: one task is created, the other refused similar", async () => {
    const dir = await setup();
    const seed = await Vault.open(dir);
    await seed.upsertConcept({ id: "ops", title: "Ops", body: "Operations.", type: "domain" });
    seed.close();
    const [a, b] = await race(dir, "dup");
    const outcomes = [...a, ...b].map((r) => r[1] as { ok: boolean; task?: { id: string }; conflict?: { conflict: string; candidates: { id: string }[] } });
    const created = outcomes.filter((o) => o.ok);
    const refused = outcomes.filter((o) => !o.ok);
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.conflict).toMatchObject({ conflict: "similar", candidates: [{ id: created[0]!.task!.id }] });
    const vault = await Vault.open(dir);
    try {
      expect(vault.listConcepts({ type: "task" }).map((t) => t.id)).toEqual([created[0]!.task!.id]);
      expect(vault.taskEvents().filter((e) => e.kind === "created")).toHaveLength(1);
    } finally {
      vault.close();
    }
  }, 60_000);

  it("a symlinked path and the real path, in two processes, see one vault with no ghosts", async () => {
    const dir = realpathSync(await setup());
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    cleanups.push(() => rmSync(link, { force: true }));
    const seed = await Vault.open(dir);
    await seed.upsertConcept({ id: "hub", title: "Hub", body: "h", type: "domain" });
    await seed.upsertConcept({ id: "gone", title: "Gone", body: "see [[hub]]", type: "concept" });
    await seed.upsertConcept({ id: "kept", title: "Kept", body: "see [[hub]]", type: "concept" });
    // This process keeps the vault open by its real path while another opens it by the link.
    const script = path.join(dir, "..", "child-link.mjs");
    writeFileSync(
      script,
      `const [coreUrl, dir] = process.argv.slice(2);
const { Vault } = await import(coreUrl);
const vault = await Vault.open(dir);
const made = await vault.upsertConcept({ id: "made", title: "Made", body: "see [[hub]]", type: "concept" });
await vault.upsertConcept({ id: "kept", title: "Kept", body: "edited via the link, see [[hub]]", type: "concept" });
await vault.deleteConcept("gone");
process.stdout.write(JSON.stringify({ dir: vault.dir, made: made.filePath, ids: vault.listConcepts().map((c) => c.id).sort() }));
vault.close();
`,
    );
    const r = await runChild(script, [pathToFileURL(CORE_DIST).href, link]);
    expect(r.code, r.err).toBe(0);
    const child = JSON.parse(r.out) as { dir: string; made: string; ids: string[] };
    expect(child.dir).toBe(dir);
    expect(child.made).toBe(path.join(dir, "concept", "made.md"));
    expect(child.ids).toEqual(["hub", "kept", "made"]);
    await seed.refresh();
    expect(seed.listConcepts().map((c) => c.id).sort()).toEqual(["hub", "kept", "made"]);
    expect(seed.getConcept("gone")).toBeNull();
    expect(seed.getConcept("kept")!.body).toContain("edited via the link");
    // And back: this process writes, the linked one would see it at the same rows.
    await seed.upsertConcept({ id: "kept", title: "Kept", body: "edited via the real path, see [[hub]]", type: "concept" });
    seed.close();
    const viaLink = await Vault.open(link);
    try {
      expect(viaLink.getConcept("kept")!.body).toContain("edited via the real path");
      expect(viaLink.getConcept("kept")!.filePath.startsWith(dir + path.sep)).toBe(true);
      expect(viaLink.listConcepts().map((c) => c.id).sort()).toEqual(["hub", "kept", "made"]);
    } finally {
      viaLink.close();
    }
  }, 60_000);
});
