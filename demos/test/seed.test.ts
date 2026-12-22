import { describe, expect, it } from "vitest";
import { FRESH_CLAIM_MS, seedPlan } from "../src/film/seed.js";

const now = new Date("2026-12-17T10:00:00Z");

describe("the seed plan", () => {
  const input = {
    concepts: [
      { id: "hub", title: "Hub", type: "feature", status: "active", tags: ["a"] },
      { id: "dom", title: "Domain", type: "domain", status: "active", tags: [] },
      { id: "t1", title: "Task one", type: "task", status: "active", tags: [], taskStatus: "taken", takenBy: "herdr:x", takenAt: "2026-12-01T00:00:00Z" },
      { id: "t2", title: "Task two", type: "task", status: "active", tags: [], taskStatus: "done", takenBy: "herdr:y", doneAt: "2026-12-02T00:00:00Z", estimate: 3 },
      { id: "lonely", title: "Island", type: "concept", status: "active", tags: [] },
      { id: "lonely-too", title: "Island two", type: "concept", status: "active", tags: [] },
    ],
    graph: {
      edges: [
        { from: "hub", to: "dom", relation: "part_of" },
        { from: "t1", to: "hub", relation: "realizes" },
        { from: "t2", to: "hub", relation: "realizes" },
        { from: "t2", to: "dom", relation: "part_of" },
        { from: "lonely", to: "lonely-too", relation: "related_to" },
        { from: "t1", to: "gone", relation: "related_to" },
      ],
    },
  };
  const plan = seedPlan(input, now);
  const order = plan.writes.map((w) => w.id);

  it("writes each concept only once it has an edge to one already written", () => {
    expect(order[0]).toBe("hub");
    const written = new Set<string>();
    for (const write of plan.writes) {
      if (written.size > 0) {
        const linked = input.graph.edges.some(
          (e) => (e.from === write.id && written.has(e.to)) || (e.to === write.id && written.has(e.from)),
        );
        expect(linked, write.id).toBe(true);
      }
      written.add(write.id);
    }
  });

  it("names the concepts no link reaches instead of writing them unlinked", () => {
    expect(new Set(order)).toEqual(new Set(["hub", "dom", "t1", "t2"]));
    expect(plan.unreached).toEqual(["lonely", "lonely-too"]);
  });

  it("copies the fields and outgoing relations, never a link to a concept the snapshot lacks", () => {
    const t2 = plan.writes.find((w) => w.id === "t2")!;
    expect(t2).toMatchObject({ title: "Task two", type: "task", taskStatus: "done", takenBy: "herdr:y", doneAt: "2026-12-02T00:00:00Z", estimate: 3, body: "" });
    expect(t2.relations).toEqual({ realizes: ["hub"], part_of: ["dom"] });
    expect(plan.writes.find((w) => w.id === "t1")!.relations).toEqual({ realizes: ["hub"] });
  });

  it("restamps a claim still held so the board shows it live, and leaves done work alone", () => {
    expect(plan.writes.find((w) => w.id === "t1")!.takenAt).toBe(new Date(now.getTime() - FRESH_CLAIM_MS).toISOString());
    expect(plan.writes.find((w) => w.id === "t2")!.takenAt).toBeUndefined();
  });
});
