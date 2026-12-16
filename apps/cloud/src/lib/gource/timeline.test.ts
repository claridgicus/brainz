import type { GraphNode, TaskFeedResultWire } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { conceptEvents, emptySource, fromTaskFeedEvent, LivePoller, taskFeedSource, type GourceEvent, type HistorySource } from "./history";
import { buildTimeline, density, initialTaskStates, Playhead, standingClaims } from "./timeline";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const node = (id: string, type: string, extra: Partial<GraphNode> = {}): GraphNode => ({ id, title: id, type, tags: [], degree: 1, ...extra });

describe("history adapter", () => {
	it("maps feed events to scene events", () => {
		const ev = (e: Partial<TaskFeedResultWire["events"][number]>) => fromTaskFeedEvent({ at: iso(T0), task: "t1", kind: "created", ...e });
		expect(ev({ kind: "taken", by: " herdr:a " })).toEqual([{ at: T0, concept: "t1", kind: "taken", actor: "herdr:a" }]);
		expect(ev({ kind: "lane", lane: { runner: "herdr:b", updatedAt: iso(T0) } })[0]).toMatchObject({ kind: "lane", actor: "herdr:b" });
		expect(ev({ kind: "decision", concept: "d1", change: "edited" })).toEqual([{ at: T0, concept: "d1", kind: "decision", actor: null, task: "t1" }]);
		expect(ev({ kind: "decision", concept: "d1", change: "unlinked" })).toEqual([]);
		expect(ev({ kind: "scope_added", scope: "tag:x" })).toEqual([]);
		expect(ev({ kind: "estimated", points: 3 })).toEqual([]);
		expect(ev({ at: "nope" })).toEqual([]);
	});

	it("pages the feed to the end and stops on a reset", async () => {
		const pages: TaskFeedResultWire[] = [
			{ events: [{ at: iso(T0), task: "a", kind: "created" }], cursor: "tf1.do.1", hasMore: true },
			{ events: [{ at: iso(T0 + H), task: "a", kind: "taken", by: "x" }], cursor: "tf1.do.2", hasMore: false },
		];
		const seen: Array<string | undefined> = [];
		const src = taskFeedSource(async (since) => (seen.push(since), pages[seen.length - 1]!));
		const all = await src.readAll();
		expect(seen).toEqual([undefined, "tf1.do.1"]);
		expect(all.cursor).toBe("tf1.do.2");
		expect(all.events.map((e) => e.kind)).toEqual(["created", "taken"]);
		const reset = await taskFeedSource(async () => ({ events: [], cursor: "tf1.do.9", hasMore: false, reset: true })).readSince("tf1.do.99");
		expect(reset).toEqual({ events: [], cursor: "tf1.do.9", reset: true });
		expect((await emptySource.readAll()).events).toEqual([]);
	});

	it("never overlaps live reads, so a slow page can't add the same events twice", async () => {
		let release: () => void = () => {};
		const calls: string[] = [];
		const slow: HistorySource = {
			readAll: async () => ({ events: [], cursor: "c0" }),
			readSince: (cursor) => {
				calls.push(cursor);
				return new Promise((resolve) => {
					release = () => resolve({ events: [{ at: T0, concept: "t", kind: "edited", actor: null }], cursor: "c1" });
				});
			},
		};
		const poller = new LivePoller(slow);
		expect(await poller.poll()).toBeNull(); // no cursor before the full read
		poller.cursor = "c0";
		const first = poller.poll();
		expect(poller.busy).toBe(true);
		expect(await poller.poll()).toBeNull(); // the next tick while the first is in flight
		release();
		expect((await first)?.events).toHaveLength(1);
		expect(poller.cursor).toBe("c1");
		expect(calls).toEqual(["c0"]);
		void poller.poll();
		expect(calls).toEqual(["c0", "c1"]);
	});

	it("derives creation and last-write events from concept timestamps", () => {
		const evs = conceptEvents([
			node("a", "feature", { createdAt: iso(T0), updatedAt: iso(T0 + H) }),
			node("b", "decision", { createdAt: iso(T0), updatedAt: iso(T0 + 500) }),
			node("c", "decision", { createdAt: iso(T0), updatedAt: iso(T0 + 2 * H) }),
			node("p", "pending", { pending: true, createdAt: iso(T0) }),
		]);
		expect(evs).toEqual([
			{ at: T0, concept: "a", kind: "created", actor: null },
			{ at: T0 + H, concept: "a", kind: "edited", actor: null },
			{ at: T0, concept: "b", kind: "created", actor: null },
			{ at: T0, concept: "c", kind: "created", actor: null },
			{ at: T0 + 2 * H, concept: "c", kind: "decision", actor: null },
		]);
	});
});

describe("timeline", () => {
	const nodes = [
		node("dom", "domain", { createdAt: iso(T0) }),
		node("feat", "feature", { createdAt: iso(T0 - 5 * H) }), // older than its parent: waits for it
		node("t1", "task", { createdAt: iso(T0 + H) }),
		node("t2", "task"), // no timestamp at all: exists from the start
		node("dec", "decision", { createdAt: iso(T0 + 3 * H) }),
	];
	const parent = new Map([
		["dom", "@vault"],
		["feat", "dom"],
		["t1", "feat"],
		["t2", "feat"],
		["dec", "dom"],
	]);
	const events: GourceEvent[] = [
		{ at: T0 + 2 * H, concept: "t1", kind: "taken", actor: "herdr:a" },
		{ at: T0 + 2.5 * H, concept: "t1", kind: "edited", actor: null },
		{ at: T0 + 3 * H, concept: "dec", kind: "decision", actor: null, task: "t1" },
		{ at: T0 + 4 * H, concept: "t1", kind: "done", actor: "herdr:a" },
		{ at: T0 + 4.5 * H, concept: "t1", kind: "edited", actor: null },
		{ at: T0, concept: "ghost", kind: "taken", actor: "herdr:z" }, // not in the scene
	];
	const tl = buildTimeline({ nodes, parent, events, now: T0 + 10 * H });

	it("never births a concept before its tree parent", () => {
		expect(tl.start).toBe(T0 - 5 * H);
		expect(tl.born.get("feat")).toBe(T0); // waits for dom
		expect(tl.born.get("t2")).toBe(T0); // start, then its parent's birth
		expect(tl.end).toBe(T0 + 10 * H);
	});

	it("attributes actorless events to the task's holder, only while held", () => {
		const byKind = tl.stream.filter((e) => e.kind !== "born").map((e) => [e.kind, e.actor]);
		expect(byKind).toEqual([
			["taken", "herdr:a"],
			["edited", "herdr:a"],
			["decision", "herdr:a"],
			["done", "herdr:a"],
			["edited", null],
		]);
		expect(tl.actors).toEqual(["herdr:a"]);
	});

	it("plays forward and back deterministically", () => {
		const ph = new Playhead(tl, initialTaskStates(nodes, tl));
		ph.seek(T0 + 1.5 * H);
		expect(ph.isBorn("t1")).toBe(true);
		expect(ph.isBorn("dec")).toBe(false);
		expect(ph.counts()).toEqual({ concepts: 4, openTasks: 2, liveLanes: 0 });
		ph.seek(T0 + 2.6 * H);
		expect(ph.taskState.get("t1")).toBe("taken");
		expect(ph.counts()).toEqual({ concepts: 4, openTasks: 2, liveLanes: 1 });
		expect(ph.actors.get("herdr:a")).toMatchObject({ target: "t1", lastKind: "edited" });
		ph.seek(T0 + 5 * H);
		expect(ph.counts()).toEqual({ concepts: 5, openTasks: 1, liveLanes: 0 });
		expect(ph.recent(H).map((e) => e.kind)).toEqual(["edited"]);
		const forward = JSON.stringify([...ph.taskState]);
		ph.seek(T0 + 2.6 * H); // rewind
		expect(ph.taskState.get("t1")).toBe("taken");
		ph.seek(T0 + 5 * H);
		expect(JSON.stringify([...ph.taskState])).toBe(forward);
	});

	it("reports the stream cursor and the concepts born since a position", () => {
		const ph = new Playhead(tl).seek(T0 - 1);
		const at = ph.cursor;
		expect(ph.bornCount).toBe(0);
		ph.seek(T0 + 1.5 * H);
		expect(ph.bornCount).toBe(4);
		expect(ph.bornSince(at).sort()).toEqual(["dom", "feat", "t1", "t2"]);
		expect(ph.bornSince(ph.cursor)).toEqual([]);
	});

	it("seeds pre-log tasks from the graph and their claimants as standing claims", () => {
		const n2 = [node("dom", "domain", { createdAt: iso(T0) }), node("old", "task", { createdAt: iso(T0), taskStatus: "taken", takenBy: "herdr:old" }), node("fin", "task", { createdAt: iso(T0), taskStatus: "done" })];
		const p2 = new Map([["old", "dom"], ["fin", "dom"], ["dom", "@vault"]]);
		const t2 = buildTimeline({ nodes: n2, parent: p2, events: [], now: T0 + H });
		const claims = standingClaims(n2, t2);
		expect([...claims]).toEqual([["old", "herdr:old"]]);
		const ph = new Playhead(t2, initialTaskStates(n2, t2), claims).seek(t2.end);
		expect(ph.counts()).toEqual({ concepts: 3, openTasks: 1, liveLanes: 1 });
		expect(ph.actors.get("herdr:old")?.target).toBe("old");
		expect(t2.actors).toEqual(["herdr:old"]);
	});

	it("keeps the graph status of a task the history mentions only by lane updates or edits", () => {
		const n3 = [node("dom", "domain", { createdAt: iso(T0) }), node("lt", "task", { createdAt: iso(T0), taskStatus: "taken", takenBy: "herdr:l" }), node("dn", "task", { createdAt: iso(T0), taskStatus: "done" })];
		const p3 = new Map([["lt", "dom"], ["dn", "dom"], ["dom", "@vault"]]);
		const ev3: GourceEvent[] = [
			{ at: T0 + H, concept: "lt", kind: "lane", actor: "herdr:l" },
			{ at: T0 + H, concept: "dn", kind: "edited", actor: null },
		];
		const t3 = buildTimeline({ nodes: n3, parent: p3, events: ev3, now: T0 + 2 * H });
		const init = initialTaskStates(n3, t3);
		expect(init.get("lt")).toBe("taken");
		expect(init.get("dn")).toBe("done");
		const ph = new Playhead(t3, init, standingClaims(n3, t3)).seek(t3.end);
		expect(ph.counts()).toMatchObject({ openTasks: 1, liveLanes: 1 }); // the taken one; the done one isn't open
	});

	it("builds a density histogram with decision ticks", () => {
		const d = density(tl, 15);
		expect(d.counts.reduce((a, b) => a + b, 0)).toBe(tl.stream.length);
		expect(d.decisions.length).toBe(2); // dec's birth and the decision event
		expect(d.decisions.every((f) => f >= 0 && f <= 1)).toBe(true);
	});

	it("handles an empty vault", () => {
		const t = buildTimeline({ nodes: [], parent: new Map(), events: [], now: T0 });
		expect(t.start).toBe(T0);
		expect(t.end).toBe(T0 + 1);
		expect(new Playhead(t).seek(T0).counts()).toEqual({ concepts: 0, openTasks: 0, liveLanes: 0 });
	});
});
