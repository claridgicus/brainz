/**
 * Decision requests on local vaults (SPEC.md "Decision requests"): the same
 * behaviour on a folder and a git-backed vault, and the git vault's
 * `decision_answered` event, derived from the commit that answered.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DecisionRequestError, TypeSchemaError, Vault, migrateVault } from "../src/index.js";

process.env.GIT_CEILING_DIRECTORIES = [tmpdir(), realpathSync(tmpdir())].join(path.delimiter);

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

async function seeded(git: boolean): Promise<{ dir: string; vault: Vault }> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "brainz-requests-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "brainz.config.json"), JSON.stringify({ name: "t", embedding: { provider: "none" } }));
  mkdirSync(path.join(dir, "concepts"));
  if (git) await migrateVault(dir);
  const vault = await Vault.open(dir);
  cleanups.push(() => vault.close());
  await vault.upsertConcept({ id: "feat", title: "Billing", body: "x", type: "feature" });
  await vault.upsertConcept({ id: "t1", title: "Retry", body: "x", type: "task", relations: { part_of: ["feat"] } });
  await vault.upsertConcept({ id: "t2", title: "Refund", body: "x", type: "task", relations: { part_of: ["feat"] } });
  return { dir, vault };
}

const ASK = {
  question: "Split the bill?",
  options: [
    { id: "yes", label: "Split it" },
    { id: "no", label: "Keep one" },
  ],
  askedBy: "lane-a",
  blocks: ["t1"],
};

describe.each([
  ["folder", false],
  ["git", true],
])("decision requests on a %s vault", (_name, git) => {
  it("asks, stays out of decision flow while pending, and flows once answered", async () => {
    const { vault } = await seeded(git);
    const { decision, existing } = await vault.askDecision(ASK);
    expect(existing).toBe(false);
    expect(decision).toMatchObject({ id: "decision-split-the-bill", state: "pending", askedBy: "lane-a", blocks: ["t1"] });
    expect(vault.getConcept(decision.id)).toMatchObject({ type: "decision", status: "draft" });
    expect(vault.taskDecisions("t1")!.decisionsTotal).toBe(0);
    expect(vault.listDecisions({ state: "pending" }).total).toBe(1);

    const answered = await vault.answerDecision({ id: decision.id, option: "yes", by: "Jo" });
    expect(answered.decision).toMatchObject({ state: "answered", answer: { option: "yes", by: "Jo" } });
    expect(vault.getConcept(decision.id)!.status).toBe("active");
    expect(vault.taskDecisions("t1")!.decisions.map((d) => d.title)).toEqual(["Split the bill? → Split it"]);
    expect(vault.getDecision(decision.id).body).toContain("Answered by Jo");
    expect(vault.listDecisions({ state: "pending" }).total).toBe(0);
  });

  it("returns the standing request for a repeated ask, even two at once", async () => {
    const { vault } = await seeded(git);
    const both = await Promise.all([vault.askDecision(ASK), vault.askDecision({ ...ASK, question: "split the  BILL?" })]);
    expect(both.map((r) => r.existing).sort()).toEqual([false, true]);
    expect(new Set(both.map((r) => r.decision.id)).size).toBe(1);
    const other = await vault.askDecision({ ...ASK, askedBy: "lane-b" });
    expect(other).toMatchObject({ existing: false, decision: { id: "decision-split-the-bill-2" } });
  });

  it("refuses a second, different answer, unknown ids and an unlinked ask", async () => {
    const { vault } = await seeded(git);
    const { decision } = await vault.askDecision(ASK);
    await vault.answerDecision({ id: decision.id, option: "yes" });
    await vault.answerDecision({ id: decision.id, option: "yes" });
    await expect(vault.answerDecision({ id: decision.id, option: "no" })).rejects.toBeInstanceOf(DecisionRequestError);
    await expect(vault.answerDecision({ id: "feat", text: "x" })).rejects.toThrow("not a decision request");
    await expect(vault.askDecision({ ...ASK, question: "Other?", blocks: ["ghost"] })).rejects.toThrow("unknown concept: ghost");
    await expect(vault.askDecision({ question: "Zzz qqq?", askedBy: "x" })).rejects.toThrow(/link/);
  });

  it("keeps the request through ordinary edits and refuses a forged answer", async () => {
    const { vault } = await seeded(git);
    const { decision } = await vault.askDecision(ASK);
    const read = vault.getConcept(decision.id)!;
    await vault.upsertConcept({ id: decision.id, title: read.title, body: `More.\n\n${read.body}`, fields: { owner: "x" } });
    expect(vault.getConcept(decision.id)!.fields).toMatchObject({ owner: "x", decisionRequest: { question: ASK.question } });
    await vault.upsertConcept({ id: decision.id, title: read.title, body: read.body, fields: null });
    expect(vault.getDecision(decision.id).decision.state).toBe("pending");
    const { id: _id, title: _title, state: _state, ...request } = vault.getDecision(decision.id).decision;
    await expect(
      vault.upsertConcept({
        id: decision.id,
        title: read.title,
        body: read.body,
        fields: { decisionRequest: { ...request, answer: { option: "yes", by: "Jo", at: request.askedAt } } },
      }),
    ).rejects.toBeInstanceOf(TypeSchemaError);
  });
});

describe("the git vault's feed", () => {
  it("carries decision_answered to the blocked task, then the decision; a rebuild derives the same", async () => {
    const { dir, vault } = await seeded(true);
    const { cursor } = await vault.taskFeed({ since: "now" });
    const { decision } = await vault.askDecision({ ...ASK, governs: ["feat"] });
    expect((await vault.taskFeed({ since: cursor })).events).toEqual([]);
    await vault.answerDecision({ id: decision.id, text: "Ask again in May", note: "Budget", by: "Jo" });
    const { events } = await vault.taskFeed({ since: cursor });
    expect(events.map(({ at: _at, ...e }) => e)).toEqual([
      {
        task: "t1", kind: "decision_answered", concept: decision.id, by: "Jo", askedBy: "lane-a",
        text: "Ask again in May", note: "Budget",
      },
      { task: "t1", kind: "decision", concept: decision.id, change: "created" },
      { task: "t2", kind: "decision", concept: decision.id, change: "created", via: "feat" },
    ]);
    vault.close();
    rmSync(path.join(dir, ".brainz", "index.db"), { force: true });
    const again = await Vault.open(dir);
    cleanups.push(() => again.close());
    expect((await again.taskFeed({ since: cursor })).events).toEqual(events);
  });
});
