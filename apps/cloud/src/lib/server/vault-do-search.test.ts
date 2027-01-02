/** VaultDO search: filters inside the query, and recovery after a failed embed. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultDO } from "./vault-do.js";
import { freshVault } from "./vault-do-fixtures.testutil.js";

afterEach(() => vi.useRealTimers());

describe("search filters", () => {
  // Without an AI binding every search is keyword search; one vault per index kind.
  for (const index of ["fts5", "like"]) {
    it(`run before the candidate cutoff (${index})`, async () => {
      let { vault, fake } = await freshVault();
      if (index === "like") {
        fake.db.prepare("UPDATE meta SET value = 'like' WHERE key = 'keyword_index'").run();
        vault = new VaultDO(fake.state as never, {} as never); // reads the recorded kind at init
        await fake.ready();
      }
      await vault.upsertConcept({ id: "root", title: "Root", body: "x", type: "domain" }, { allowOrphan: true });
      for (let i = 0; i < 60; i++) {
        await vault.upsertConcept({
          id: `a${i}`, title: `Invoice ${i}`, body: "invoice invoice [[root]]", type: "task", taskStatus: "done", product: "a",
        });
      }
      await vault.upsertConcept({
        id: "b", title: "Other", body: `One invoice mention. [[root]] ${"filler text ".repeat(60)}`, product: "b", tags: ["rare"],
      });
      const at = new Date().toISOString();
      for (let i = 0; i < 60; i++) fake.db.prepare("INSERT OR REPLACE INTO concept_access (id, at, by) VALUES (?, ?, 'reader')").run(`a${i}`, at);
      const filters = [{ product: "b" }, { tags: ["rare"] }, { tags: Array(1001).fill("rare") }, { hideDone: true }, { notAccessedSince: "1d" }];
      for (const filter of filters) {
        const { hits } = await vault.search({ query: "invoice", limit: 5, ...filter });
        expect(hits.map((h) => h.id), JSON.stringify(filter)).toEqual(["b"]);
      }
    });
  }

  it("refuses a bad access date even when the query has nothing to search for", async () => {
    const { vault } = await freshVault();
    await expect(vault.search({ query: "!!!", mode: "keyword", notAccessedSince: "bad" })).rejects.toThrow(/notAccessedSince/);
  });

  it("a custom type filters like a built-in one", async () => {
    const { vault } = await freshVault();
    vault.createType({ key: "risk-item", label: "Risk item", color: "#ff0000", weight: 60 });
    await vault.upsertConcept({ id: "root", title: "Root", body: "outage", type: "domain" }, { allowOrphan: true });
    await vault.upsertConcept({ id: "r", title: "Outage risk", body: "[[root]]", type: "risk-item" });
    expect((await vault.search({ query: "outage", type: "risk-item" })).hits.map((h) => h.id)).toEqual(["r"]);
  });
});

it("a failed query embed pauses semantic search for a minute, then recovers", async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => ({ data: [[1, 0]] }));
  const { vault } = await freshVault({ AI: { run } });
  await vault.upsertConcept({ id: "root", title: "Root", body: "x", type: "domain" }, { allowOrphan: true });
  run.mockRejectedValueOnce(new Error("blip"));
  await vault.search({ query: "anything" });
  expect(vault.stats().embeddings).toBe("unavailable");

  run.mockClear();
  await vault.search({ query: "anything" });
  expect(run).not.toHaveBeenCalled();

  vi.advanceTimersByTime(61_000);
  const { hits } = await vault.search({ query: "anything", mode: "semantic" });
  expect(hits.map((h) => h.id)).toEqual(["root"]);
  expect(vault.stats().embeddings).toBe("ready");
});

it("semantic search falls back to keywords while nothing is embedded", async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => ({ data: [[1, 0]] }));
  const { vault } = await freshVault({ AI: { run } });
  run.mockRejectedValueOnce(new Error("down"));
  await vault.upsertConcept({ id: "invoice", title: "Invoice", body: "x", type: "domain" }, { allowOrphan: true });
  vi.advanceTimersByTime(61_000);
  const { hits } = await vault.search({ query: "invoice", mode: "semantic" });
  expect(hits.map((h) => h.id)).toEqual(["invoice"]);
});
