import { describe, expect, it } from "vitest";
import { UnknownScopeError, backfillTaskEvents, type TaskEvent } from "../src/burndown.js";
import {
  applyLanePatch,
  claimHeartbeat,
  isClaimFresh,
  isClaimStale,
  decodeFeedCursor,
  decodeGitFeedCursor,
  diffFeedEvents,
  encodeFeedCursor,
  encodeGitFeedCursor,
  feedLimit,
  feedLineCheck,
  feedSnapshot,
  isLifecycleEvent,
  laneStateOf,
  laneStateTags,
  normalizeLane,
  scopeAncestors,
  selectFeedPage,
  taskFeedFilter,
  type FeedConcept,
  type FeedEntry,
  type TaskFeedEvent,
} from "../src/task-feed.js";
import type { Edge } from "../src/types.js";

const AT = "2026-11-20T00:00:00.000Z";

const task = (over: Partial<FeedConcept> = {}): FeedConcept => ({
  id: "t1",
  type: "task",
  title: "T1",
  status: "active",
  ...over,
});

const types: Record<string, string> = { t1: "task", t2: "task", d1: "decision", c1: "constraint", f1: "feature" };
const typeOf = (id: string): string | undefined => types[id];

describe("feedSnapshot", () => {
  it("snapshots tasks and decisions only, with non-membership relations and links both ways", () => {
    const edges: Edge[] = [
      { from: "t1", to: "f1", relation: "part_of" },
      { from: "t1", to: "d1", relation: "governed_by" },
      { from: "c1", to: "t1", relation: "constrains" },
      { from: "t1", to: "f1", relation: "related_to" },
    ];
    const snap = feedSnapshot(task(), "body", edges, typeOf)!;
    expect(snap.relations).toEqual(["governed_by>d1", "related_to>f1"]);
    expect(snap.links).toEqual(["c1", "d1"]);
    const dec = feedSnapshot({ id: "d1", type: "decision", title: "D", status: "active" }, "", edges, typeOf)!;
    expect(dec.links).toEqual(["t1"]);
    expect(feedSnapshot({ id: "f1", type: "feature", title: "F", status: "active" }, "", edges, typeOf)).toBeNull();
  });
});

describe("diffFeedEvents", () => {
  const snap = (over: Partial<FeedConcept> = {}, body = "b", edges: Edge[] = []) =>
    feedSnapshot(task(over), body, edges, typeOf);

  it("a task edit names the changed fields; lifecycle-only changes add nothing", () => {
    expect(diffFeedEvents(snap(), snap({ title: "New" }, "b2"), AT)).toEqual([
      { at: AT, task: "t1", kind: "edited", fields: ["title", "body"] },
    ]);
    expect(diffFeedEvents(snap(), snap(), AT)).toEqual([]);
    // Creation and deletion are lifecycle events, not edits.
    expect(diffFeedEvents(null, snap(), AT)).toEqual([]);
    expect(diffFeedEvents(snap(), null, AT)).toEqual([]);
  });

  it("lane set / changed / cleared is a lane event with the new lane", () => {
    const lane = { branch: "b", updatedAt: AT };
    expect(diffFeedEvents(snap(), snap({ lane }), AT)).toEqual([{ at: AT, task: "t1", kind: "lane", lane }]);
    expect(diffFeedEvents(snap({ lane }), snap({ lane: { ...lane } }), AT)).toEqual([]);
    expect(diffFeedEvents(snap({ lane }), snap(), AT)).toEqual([{ at: AT, task: "t1", kind: "lane", lane: null }]);
  });

  it("a task linking or unlinking a decision emits decision linked/unlinked", () => {
    const linked: Edge[] = [{ from: "t1", to: "d1", relation: "governed_by" }];
    const ev = diffFeedEvents(snap({}, "b"), snap({}, "b", linked), AT);
    expect(ev).toEqual([
      { at: AT, task: "t1", kind: "edited", fields: ["relations"] },
      { at: AT, task: "t1", kind: "decision", concept: "d1", change: "linked" },
    ]);
    expect(diffFeedEvents(snap({}, "b", linked), snap({}, "b"), AT).at(-1)).toEqual({
      at: AT,
      task: "t1",
      kind: "decision",
      concept: "d1",
      change: "unlinked",
    });
  });

  it("a decision fans out one event per linked task: created, edited, linked, unlinked, deleted", () => {
    const dec = (body: string, edges: Edge[]) =>
      feedSnapshot({ id: "d1", type: "decision", title: "D", status: "active" }, body, edges, typeOf);
    const one: Edge[] = [{ from: "d1", to: "t1", relation: "governs" }];
    const two: Edge[] = [...one, { from: "t2", to: "d1", relation: "governed_by" }];
    expect(diffFeedEvents(null, dec("x", one), AT)).toEqual([
      { at: AT, task: "t1", kind: "decision", concept: "d1", change: "created" },
    ]);
    expect(diffFeedEvents(dec("x", one), dec("y", two), AT)).toEqual([
      { at: AT, task: "t1", kind: "decision", concept: "d1", change: "edited", fields: ["body"] },
      { at: AT, task: "t2", kind: "decision", concept: "d1", change: "linked" },
    ]);
    expect(diffFeedEvents(dec("y", two), dec("y", []), AT).map((e) => `${e.task}:${e.change}`)).toEqual([
      "t1:unlinked",
      "t2:unlinked",
    ]);
    expect(diffFeedEvents(dec("y", two), null, AT).map((e) => `${e.task}:${e.change}`)).toEqual([
      "t1:deleted",
      "t2:deleted",
    ]);
    // A tag-only flip on the decision reaches its tasks.
    const tagged = (tags: string[]) =>
      feedSnapshot({ id: "d1", type: "decision", title: "D", status: "active", tags }, "y", two, typeOf);
    expect(diffFeedEvents(tagged(["pending"]), tagged(["approved"]), AT).map((e) => `${e.task}:${e.change}:${e.fields}`)).toEqual([
      "t1:edited:tags",
      "t2:edited:tags",
    ]);
    // A task's own tag change is a scope event, not an edit.
    expect(diffFeedEvents(snap({ tags: ["a"] } as Partial<FeedConcept>), snap({ tags: ["b"] } as Partial<FeedConcept>), AT)).toEqual([]);
    // An unchanged decision says nothing.
    expect(diffFeedEvents(dec("y", two), dec("y", two), AT)).toEqual([]);
  });
});

describe("lane helpers", () => {
  it("normalizeLane keeps known non-empty string keys and the review/gate maps", () => {
    expect(
      normalizeLane({ branch: " b ", bogus: 1, head: "", review: { verdict: "approve", x: 1 }, gate: {} }),
    ).toEqual({ branch: "b", review: { verdict: "approve" } });
    expect(normalizeLane({})).toBeUndefined();
    expect(normalizeLane("nope")).toBeUndefined();
    expect(normalizeLane({ updatedAt: new Date(AT) })).toEqual({ updatedAt: AT });
  });

  it("applyLanePatch merges, clears with null, deep-merges review/gate and stamps updatedAt", () => {
    const cur = { branch: "b", head: "h1", review: { verdict: "changes", sha: "h1" }, updatedAt: "old" };
    expect(applyLanePatch(cur, { head: "h2", review: { verdict: "approve" }, worktree: null }, AT)).toEqual({
      branch: "b",
      head: "h2",
      review: { verdict: "approve", sha: "h1" },
      updatedAt: AT,
    });
    expect(applyLanePatch(cur, { review: null, branch: null }, AT)).toEqual({ head: "h1", updatedAt: AT });
    expect(applyLanePatch(undefined, {}, AT)).toEqual({ updatedAt: AT });
  });

  it("laneStateTags swaps the job-* tag and keeps the rest in order", () => {
    expect(laneStateTags(["ready", "job-running", "x"], "review")).toEqual(["ready", "x", "job-review"]);
    expect(laneStateTags(["job-stuck", "job-pr"], null)).toEqual([]);
    expect(laneStateOf(["a", "job-pr"])).toBe("pr");
    expect(laneStateOf(["job-other"])).toBeNull();
  });
});

describe("claimHeartbeat", () => {
  it("is the later of takenAt and lane.updatedAt", () => {
    const old = "2026-11-01T00:00:00.000Z";
    expect(claimHeartbeat(old, { updatedAt: AT })).toBe(AT);
    expect(claimHeartbeat(AT, { updatedAt: old })).toBe(AT);
    expect(claimHeartbeat(old, undefined)).toBe(old);
    expect(claimHeartbeat(undefined, { updatedAt: AT })).toBe(AT);
    expect(claimHeartbeat(undefined, undefined)).toBeUndefined();
  });
});

describe("isClaimFresh", () => {
  it("is fresh within the TTL of the later of takenAt and the lane heartbeat", () => {
    const now = Date.parse(AT);
    const old = "2026-11-19T00:00:00.000Z";
    expect(isClaimFresh(old, undefined, now)).toBe(false);
    expect(isClaimFresh(old, { updatedAt: "2026-11-19T23:45:00.000Z" }, now)).toBe(true);
    expect(isClaimFresh(undefined, undefined, now)).toBe(false);
    // The boundary is exclusive, as on the server: stale at exactly the TTL.
    expect(isClaimFresh(AT, undefined, now + 30 * 60 * 1000 - 1)).toBe(true);
    expect(isClaimFresh(AT, undefined, now + 30 * 60 * 1000)).toBe(false);
  });
});

describe("isClaimStale", () => {
  it("is exactly not fresh: past the TTL, or no heartbeat at all", () => {
    const now = Date.parse(AT);
    const old = "2026-11-19T00:00:00.000Z";
    const cases: [string | undefined, { updatedAt?: string } | undefined, number][] = [
      [old, undefined, now],
      [old, { updatedAt: "2026-11-19T23:45:00.000Z" }, now],
      [AT, undefined, now + 30 * 60 * 1000 - 1],
      [AT, undefined, now + 30 * 60 * 1000],
      [undefined, undefined, now],
      ["not-a-date", undefined, now],
      [undefined, { updatedAt: "garbage" }, now],
    ];
    for (const [takenAt, lane, at] of cases) {
      expect(isClaimStale(takenAt, lane, at)).toBe(!isClaimFresh(takenAt, lane, at));
    }
    // A claim nothing dates shows no life: stale, so it can be reclaimed.
    expect(isClaimStale(undefined, undefined, now)).toBe(true);
    expect(isClaimStale(undefined, { updatedAt: AT }, now)).toBe(false);
  });
});

describe("cursor", () => {
  it("round-trips and rejects anything else", () => {
    for (const c of [{ store: "do" as const, pos: 0 }, { store: "log" as const, pos: 123456, check: feedLineCheck("x") }]) {
      expect(decodeFeedCursor(encodeFeedCursor(c))).toEqual(c);
    }
    for (const bad of ["", "42", "tf1.xx.1", "tf1.do.-1", "tf2.do.1", "tf1.do.1.!", "tf1.do.1.extra", "tf1.log.5", "tf1.log.0.abc"]) {
      expect(decodeFeedCursor(bad)).toBeNull();
    }
  });

  it("tf2 commit cursors round-trip: root, a whole commit, and n events into one", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(encodeGitFeedCursor({ sha: null })).toBe("tf2.root");
    expect(encodeGitFeedCursor({ sha })).toBe(`tf2.${sha}`);
    expect(encodeGitFeedCursor({ sha, consumed: 0 })).toBe(`tf2.${sha}.0`);
    // The count is base 36, like the tf1 positions.
    expect(encodeGitFeedCursor({ sha, consumed: 35 })).toBe(`tf2.${sha}.z`);
    expect(encodeGitFeedCursor({ sha, consumed: 36 })).toBe(`tf2.${sha}.10`);
    for (const c of [{ sha: null }, { sha }, { sha, consumed: 0 }, { sha, consumed: 1 }, { sha, consumed: 123456 }]) {
      expect(decodeGitFeedCursor(encodeGitFeedCursor(c))).toEqual(c);
    }
    // A fractional or negative count is written as a whole, non-negative one.
    expect(encodeGitFeedCursor({ sha, consumed: 2.9 })).toBe(`tf2.${sha}.2`);
    expect(encodeGitFeedCursor({ sha, consumed: -4 })).toBe(`tf2.${sha}.0`);
    // Surrounding whitespace (a pasted cursor) is ignored.
    expect(decodeGitFeedCursor(`  tf2.${sha}.a\n`)).toEqual({ sha, consumed: 10 });
  });

  it("tf2 decoding rejects anything it did not write, tf1 cursors included", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    for (const bad of [
      "",
      "tf2",
      "tf2.",
      "tf2.root.0", // root has no count
      "tf2.ROOT",
      `tf2.${sha.slice(1)}`, // 39 hex
      `tf2.${sha}0`, // 41 hex
      `tf2.${sha.toUpperCase()}`,
      `tf2.${sha.slice(0, 39)}g`,
      `tf2.${sha}.`,
      `tf2.${sha}.-1`,
      `tf2.${sha}.1.2`,
      `tf2.${sha}.!`,
      `tf2.${sha}.${"z".repeat(12)}`, // past a safe integer
      `tf3.${sha}`,
      encodeFeedCursor({ store: "do", pos: 3 }),
      encodeFeedCursor({ store: "log", pos: 5, check: feedLineCheck("x") }),
    ]) {
      expect(decodeGitFeedCursor(bad), bad).toBeNull();
    }
    // And a tf2 cursor is not a tf1 one.
    expect(decodeFeedCursor(encodeGitFeedCursor({ sha }))).toBeNull();
    expect(decodeFeedCursor("tf2.root")).toBeNull();
  });

  it("feedLimit clamps", () => {
    expect(feedLimit(undefined)).toBe(100);
    expect(feedLimit(0)).toBe(1);
    expect(feedLimit(9999)).toBe(500);
  });
});

describe("filters and paging", () => {
  const concepts = [
    { id: "t1", tags: ["ready"] },
    { id: "t2", tags: [] },
    { id: "e1", tags: [] },
    { id: "f1", tags: [] },
  ];
  const edges: Edge[] = [
    { from: "f1", to: "e1", relation: "part_of" },
    { from: "t1", to: "f1", relation: "realizes" },
  ];
  const ev = (task: string, kind: TaskFeedEvent["kind"], extra: Partial<TaskFeedEvent> = {}): TaskFeedEvent => ({
    at: AT,
    task,
    kind,
    ...extra,
  });

  it("tags match the task's current tags or a tag scope change; epic matches its closure", () => {
    const byTag = taskFeedFilter({ tags: ["ready"] }, concepts, edges);
    expect(byTag(ev("t1", "edited"))).toBe(true);
    expect(byTag(ev("t2", "edited"))).toBe(false);
    expect(byTag(ev("t2", "scope_removed", { scope: "tag:ready" }))).toBe(true);
    const byEpic = taskFeedFilter({ epic: "e1" }, concepts, edges);
    expect(byEpic(ev("t1", "taken"))).toBe(true);
    expect(byEpic(ev("t2", "taken"))).toBe(false);
    expect(byEpic(ev("t2", "scope_removed", { scope: "f1" }))).toBe(true);
    const both = taskFeedFilter({ epic: "e1", tags: ["nope"] }, concepts, edges);
    expect(both(ev("t1", "taken"))).toBe(false);
    expect(() => taskFeedFilter({ epic: "ghost" }, concepts, edges)).toThrow(UnknownScopeError);
  });

  it("epic matches a membership change recorded inside it after its scope has left (within)", () => {
    // F1 has since left E1: the graph alone no longer links the removal to E1.
    const moved: Edge[] = [];
    const byEpic = taskFeedFilter({ epic: "e1" }, concepts, moved);
    const removal = ev("t1", "scope_removed", { scope: "f1" });
    expect(byEpic(removal)).toBe(false);
    expect(byEpic(removal, scopeAncestors("f1", edges))).toBe(true);
    expect(byEpic(removal, ["elsewhere"])).toBe(false);
    const page = selectFeedPage([{ pos: 1, event: removal, within: ["e1"] }], 10, byEpic);
    expect(page.events).toEqual([removal]);
  });

  it("scopeAncestors walks part_of/realizes outward, cycle-safe; tag scopes have none", () => {
    const chain: Edge[] = [
      { from: "f1", to: "e1", relation: "part_of" },
      { from: "e1", to: "d1", relation: "part_of" },
      { from: "d1", to: "f1", relation: "part_of" },
      { from: "f1", to: "x", relation: "related_to" },
    ];
    expect(scopeAncestors("f1", chain)).toEqual(["e1", "d1"]);
    expect(scopeAncestors("tag:ready", chain)).toEqual([]);
  });

  it("selectFeedPage keeps append order, skips backfilled, and reports the last scanned position", () => {
    const entries: FeedEntry[] = [
      { pos: 1, event: ev("t1", "created") },
      { pos: 2, event: ev("t1", "taken", { backfilled: true }) },
      { pos: 3, event: ev("t2", "created") },
      { pos: 4, event: ev("t1", "edited", { fields: ["body"] }) },
    ];
    const all = () => true;
    expect(selectFeedPage(entries, 10, all)).toEqual({
      events: [entries[0]!.event, entries[2]!.event, entries[3]!.event],
      lastPos: 4,
      hasMore: false,
    });
    const page = selectFeedPage(entries, 2, all);
    expect(page.events.map((e) => e.task)).toEqual(["t1", "t2"]);
    expect(page).toMatchObject({ lastPos: 3, hasMore: true });
    // A filter scans past non-matching entries; the scan cap bounds the work.
    const t2 = selectFeedPage(entries, 10, (e) => e.task === "t2", 2);
    expect(t2).toEqual({ events: [], lastPos: 2, hasMore: true });
    expect(selectFeedPage([], 10, all)).toEqual({ events: [], lastPos: undefined, hasMore: false });
    // Hidden (reconstructed) entries are skipped too, and still move the cursor.
    const withHidden: FeedEntry[] = [{ pos: 5, event: ev("t1", "done"), hidden: true }, { pos: 6, event: ev("t1", "reopened") }];
    expect(selectFeedPage(withHidden, 10, all)).toEqual({ events: [withHidden[1]!.event], lastPos: 6, hasMore: false });
  });
});

describe("burndown ignores feed-only events", () => {
  it("backfill and lifecycle filtering are unchanged by edited/decision/lane rows", () => {
    const log: TaskFeedEvent[] = [
      { at: AT, task: "t1", kind: "created" },
      { at: AT, task: "t1", kind: "edited", fields: ["body"] },
      { at: AT, task: "t1", kind: "lane", lane: { branch: "b" } },
    ];
    expect(log.filter(isLifecycleEvent).map((e) => e.kind)).toEqual(["created"]);
    const lifecycle = log.filter(isLifecycleEvent) as TaskEvent[];
    const out = backfillTaskEvents([{ id: "t1", title: "T", type: "task", tags: [], createdAt: AT }], [], lifecycle);
    expect(out.map((e) => e.kind)).toEqual(["created"]);
  });
});
