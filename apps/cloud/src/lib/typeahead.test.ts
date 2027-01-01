import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchHit } from "./api";
import { PAUSE_MS, SETTLED_MS, createTypeahead, type TypeaheadSearch } from "./typeahead";

const hit = (id: string): SearchHit => ({ id, title: id, type: "feature", score: 1, snippet: "" });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup(search: TypeaheadSearch) {
  const spy = vi.fn(search);
  const show = vi.fn();
  return { spy, show, box: createTypeahead(spy, show) };
}

describe("createTypeahead", () => {
  it("runs one hybrid (paid) search for a query typed with pauses", async () => {
    const { spy, show, box } = setup(async (_q, mode) => [hit(mode)]);
    for (const q of ["lead", "lead sc", "lead scoring"]) {
      box.input(q);
      await vi.advanceTimersByTimeAsync(PAUSE_MS + 50);
    }
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    expect(spy.mock.calls).toEqual([
      ["lead", "keyword"],
      ["lead sc", "keyword"],
      ["lead scoring", "keyword"],
      ["lead scoring", "hybrid"],
    ]);
    expect(show).toHaveBeenLastCalledWith([hit("hybrid")], true);
  });

  it("takes the old hits down on an empty keyword result; only the hybrid search says there are none", async () => {
    const { show, box } = setup(async () => []);
    box.input("onboar");
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(show.mock.calls).toEqual([[null, false]]);
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    expect(show.mock.calls).toEqual([[null, false], [[], false]]);
  });

  it("shows keyword hits that arrive after the hybrid search failed", async () => {
    let answer: (hits: SearchHit[]) => void = () => {};
    const { show, box } = setup((_q, mode) =>
      mode === "hybrid" ? Promise.reject(new Error("offline")) : new Promise((resolve) => (answer = resolve)),
    );
    box.input("lead");
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    expect(show).not.toHaveBeenCalled();
    answer([hit("kw")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(show.mock.calls).toEqual([[[hit("kw")], false]]);
  });

  it("drops an answer to an older query, and everything after cancel", async () => {
    const answers: Record<string, (hits: SearchHit[]) => void> = {};
    const { spy, show, box } = setup((q) => new Promise((resolve) => (answers[q] = resolve)));
    box.input("old");
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    box.input("new");
    answers.old([hit("old")]);
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    box.cancel();
    answers.new([hit("new")]);
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    expect(show).not.toHaveBeenCalled();
    expect(spy.mock.calls.map(([, mode]) => mode)).toEqual(["keyword", "keyword"]);
  });

  it("keeps the keyword hits when the hybrid search fails", async () => {
    const { show, box } = setup(async (_q, mode) => {
      if (mode === "hybrid") throw new Error("offline");
      return [hit("kw")];
    });
    box.input("lead");
    await vi.advanceTimersByTimeAsync(SETTLED_MS);
    expect(show.mock.calls).toEqual([[[hit("kw")], false]]);
  });
});
