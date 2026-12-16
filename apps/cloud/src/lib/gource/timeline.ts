// The Gource scene's model (SPEC-CLOUD "Gource mode"): pure and deterministic.
// `buildTimeline` merges the scene's concepts and the history source's events
// into one ordered stream; a `Playhead` plays that stream to a time `t` and
// reports what the renderer draws: which concepts exist, each task's state,
// where every actor is and what they last touched, and the HUD counters.

import type { GraphNode } from "@brainz/contracts";
import type { GourceEvent, GourceEventKind } from "./history";

export type TaskState = "open" | "taken" | "done";

/** An event with its actor resolved (the task's holder when the source didn't say). */
export interface SceneEvent {
	at: number;
	concept: string;
	kind: GourceEventKind | "born";
	actor: string | null;
	/** `decision`: the linked task (whose holder is the actor). */
	task?: string;
}

export interface Timeline {
	/** Epoch ms of the first birth or event. */
	start: number;
	/** Epoch ms the replay ends at (now). */
	end: number;
	/** When each scene concept appears: never before its tree parent. */
	born: ReadonlyMap<string, number>;
	/** Births and events, in time order (births first within a millisecond). */
	stream: readonly SceneEvent[];
	/** Every actor, in order of first appearance. */
	actors: readonly string[];
	/** Concept type per id (tasks and decisions matter to the counters and flashes). */
	typeOf: ReadonlyMap<string, string>;
}

export interface TimelineInput {
	/** The concepts the scene draws (pending nodes excluded). */
	nodes: readonly GraphNode[];
	/** Tree parent per concept (the radial layout's; the vault root has none). */
	parent: ReadonlyMap<string, string>;
	/** History source events plus concept timestamps, any order. */
	events: readonly GourceEvent[];
	/** Epoch ms: the end of the replay. */
	now: number;
}

const STATUS_AFTER: Partial<Record<GourceEventKind, TaskState>> = {
	taken: "taken",
	released: "open",
	done: "done",
	reopened: "open",
	created: "open",
};

export function buildTimeline(input: TimelineInput): Timeline {
	const { nodes, parent, now } = input;
	const typeOf = new Map(nodes.map((n) => [n.id, n.type]));
	const inScene = (id: string): boolean => typeOf.has(id);
	const events = input.events.filter((e) => Number.isFinite(e.at) && inScene(e.concept));

	// Own birth: the earliest of createdAt, a `created` event, or any event.
	const own = new Map<string, number>();
	const earliest = (id: string, at: number) => {
		const cur = own.get(id);
		if (cur === undefined || at < cur) own.set(id, at);
	};
	for (const n of nodes) {
		const c = n.createdAt ? Date.parse(n.createdAt) : Number.NaN;
		if (Number.isFinite(c)) earliest(n.id, c);
	}
	for (const e of events) if (e.kind === "created") earliest(e.concept, e.at);
	for (const e of events) if (!own.has(e.concept)) earliest(e.concept, e.at);

	let start = Number.POSITIVE_INFINITY;
	for (const at of own.values()) start = Math.min(start, at);
	for (const e of events) start = Math.min(start, e.at);
	if (!Number.isFinite(start)) start = now;
	const end = Math.max(now, start + 1);

	// Effective birth: a concept with no timestamp at all exists from the
	// start; nothing appears before its tree parent (the tree stays connected).
	const born = new Map<string, number>();
	const resolve = (id: string, guard: number): number => {
		const done = born.get(id);
		if (done !== undefined) return done;
		const mine = own.get(id) ?? start;
		const p = parent.get(id);
		const at = p !== undefined && inScene(p) && guard < 64 ? Math.max(mine, resolve(p, guard + 1)) : mine;
		born.set(id, at);
		return at;
	};
	for (const n of nodes) resolve(n.id, 0);

	const stream: SceneEvent[] = [];
	for (const n of nodes) stream.push({ at: born.get(n.id)!, concept: n.id, kind: "born", actor: null });
	for (const e of events) {
		if (e.kind === "created") continue; // the birth stands for it
		stream.push({ at: e.at, concept: e.concept, kind: e.kind, actor: e.actor, ...(e.task ? { task: e.task } : {}) });
	}
	stream.sort((a, b) => a.at - b.at || (a.kind === "born" ? 0 : 1) - (b.kind === "born" ? 0 : 1));

	// Resolve actors in order: an event without one is attributed to the
	// task's holder at that moment (a `decision` to its linked task's holder).
	const holder = new Map<string, string>();
	for (const n of nodes) if (n.type === "task" && n.taskStatus === "taken" && n.takenBy && !hasLifecycle(events, n.id)) holder.set(n.id, n.takenBy);
	const actors: string[] = [];
	const seen = new Set<string>();
	const meet = (a: string | null) => {
		if (a && !seen.has(a)) (seen.add(a), actors.push(a));
	};
	for (const h of holder.values()) meet(h);
	for (const s of stream) {
		if (s.kind === "born") continue;
		const task = s.task ?? s.concept;
		if (s.kind === "taken" && s.actor) holder.set(task, s.actor);
		if (!s.actor) s.actor = holder.get(task) ?? null;
		if (s.kind === "lane" && s.actor && !holder.has(task)) holder.set(task, s.actor);
		if (s.kind === "done" || s.kind === "released" || s.kind === "deleted") holder.delete(task);
		meet(s.actor);
	}
	return { start, end, born, stream, actors, typeOf };
}

function hasLifecycle(events: readonly GourceEvent[], id: string): boolean {
	return events.some((e) => e.concept === id && (e.kind === "taken" || e.kind === "done" || e.kind === "released" || e.kind === "reopened"));
}

export interface ActorState {
	name: string;
	/** The concept they last touched. */
	target: string;
	/** When (epoch ms). */
	lastAt: number;
	lastKind: SceneEvent["kind"];
	/** Tasks they hold (taken) right now. */
	holding: Set<string>;
}

export interface SceneCounts {
	concepts: number;
	openTasks: number;
	liveLanes: number;
}

/**
 * Plays a timeline to a time. Forward seeks apply only the new events;
 * a backward seek replays from the start (deterministic either way).
 */
export class Playhead {
	readonly timeline: Timeline;
	t: number;
	private i = 0;
	private bornCount_ = 0;
	private openCount = 0;
	readonly taskState = new Map<string, TaskState>();
	readonly actors = new Map<string, ActorState>();
	private readonly holderOf = new Map<string, string>();
	private readonly initialState: ReadonlyMap<string, TaskState>;
	private readonly claims: ReadonlyMap<string, string>;

	/**
	 * @param initialState each task's state at its birth (`initialTaskStates`)
	 * @param claims task → actor for claims older than the history (`standingClaims`)
	 */
	constructor(
		timeline: Timeline,
		initialState: ReadonlyMap<string, TaskState> = new Map(),
		claims: ReadonlyMap<string, string> = new Map(),
	) {
		this.timeline = timeline;
		this.initialState = initialState;
		this.claims = claims;
		this.t = timeline.start - 1;
	}

	/** Advance (or rewind) to `t`. */
	seek(t: number): this {
		if (t < this.t) this.reset();
		const s = this.timeline.stream;
		while (this.i < s.length && s[this.i]!.at <= t) this.apply(s[this.i++]!);
		this.t = t;
		return this;
	}

	/** Position in the stream: events before it have been applied. */
	get cursor(): number {
		return this.i;
	}

	/** Concepts born so far. */
	get bornCount(): number {
		return this.bornCount_;
	}

	/** Concepts born between stream position `from` and now (oldest first; empty after a rewind past it). */
	bornSince(from: number): string[] {
		const out: string[] = [];
		const s = this.timeline.stream;
		for (let k = Math.max(0, from); k < this.i; k++) if (s[k]!.kind === "born") out.push(s[k]!.concept);
		return out;
	}

	isBorn(id: string): boolean {
		const at = this.timeline.born.get(id);
		return at !== undefined && at <= this.t;
	}

	counts(): SceneCounts {
		let live = 0;
		for (const a of this.actors.values()) if (a.holding.size > 0) live++;
		return { concepts: this.bornCount_, openTasks: this.openCount, liveLanes: live };
	}

	/** The `stream` events in (t - windowMs, t]: the touches still pulsing. */
	recent(windowMs: number): readonly SceneEvent[] {
		return this.timeline.stream.slice(this.recentStart(windowMs), this.i);
	}

	/** Index of the first `stream` event in (t - windowMs, t] (`cursor` ends the range); no copy. */
	recentStart(windowMs: number): number {
		return lowerBound(this.timeline.stream, this.t - windowMs, this.i);
	}

	private reset() {
		this.i = 0;
		this.bornCount_ = 0;
		this.openCount = 0;
		this.taskState.clear();
		this.actors.clear();
		this.holderOf.clear();
		this.t = this.timeline.start - 1;
	}

	private setTask(id: string, next: TaskState) {
		const prev = this.taskState.get(id);
		if (prev === next) return;
		if (prev !== undefined && prev !== "done") this.openCount--;
		if (next !== "done") this.openCount++;
		this.taskState.set(id, next);
	}

	private actor(name: string): ActorState {
		let a = this.actors.get(name);
		if (!a) {
			a = { name, target: "", lastAt: 0, lastKind: "edited", holding: new Set() };
			this.actors.set(name, a);
		}
		return a;
	}

	private release(task: string) {
		const h = this.holderOf.get(task);
		if (h) this.actors.get(h)?.holding.delete(task);
		this.holderOf.delete(task);
	}

	private apply(e: SceneEvent) {
		const isTask = this.timeline.typeOf.get(e.concept) === "task";
		if (e.kind === "born") {
			this.bornCount_++;
			if (isTask) {
				const init = this.initialState.get(e.concept) ?? "open";
				this.setTask(e.concept, init);
				const claimant = this.claims.get(e.concept);
				if (claimant) {
					this.holderOf.set(e.concept, claimant);
					const a = this.actor(claimant);
					a.holding.add(e.concept);
					if (e.at >= a.lastAt) (a.target = e.concept, a.lastAt = e.at, a.lastKind = "taken");
				}
			}
			return;
		}
		if (isTask) {
			const next = STATUS_AFTER[e.kind as GourceEventKind];
			if (next && this.taskState.has(e.concept)) this.setTask(e.concept, next);
			if (e.kind === "deleted" && this.taskState.has(e.concept)) this.setTask(e.concept, "done");
			if (e.kind === "taken" && e.actor) {
				this.release(e.concept);
				this.holderOf.set(e.concept, e.actor);
				this.actor(e.actor).holding.add(e.concept);
			}
			if (e.kind === "done" || e.kind === "released" || e.kind === "deleted") this.release(e.concept);
		}
		if (e.actor) {
			const a = this.actor(e.actor);
			a.target = e.concept;
			a.lastAt = e.at;
			a.lastKind = e.kind;
		}
	}
}

/** First index in `s` (searching [0, hi)) whose `at` is > `t`. */
function lowerBound(s: readonly SceneEvent[], t: number, hi: number): number {
	let lo = 0;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (s[mid]!.at <= t) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** The events that move a task between open, taken and done. */
const LIFECYCLE: ReadonlySet<string> = new Set(["taken", "done", "released", "reopened"]);

/**
 * Each task's state before its first lifecycle event: what the graph says now
 * when the history never mentions it (pre-log tasks), else open.
 */
export function initialTaskStates(nodes: readonly GraphNode[], timeline: Timeline): Map<string, TaskState> {
	// Only lifecycle events change a task's state (as for standingClaims): a task the
	// history mentions only through edits, decisions or lane updates keeps its graph status.
	const mentioned = new Set<string>();
	for (const e of timeline.stream) if (LIFECYCLE.has(e.kind)) mentioned.add(e.concept);
	const out = new Map<string, TaskState>();
	for (const n of nodes) {
		if (n.type !== "task") continue;
		out.set(n.id, mentioned.has(n.id) ? "open" : (n.taskStatus ?? "open"));
	}
	return out;
}

/**
 * Actors holding a task the graph says is taken but the history never
 * mentions (claims older than the event log), so live mode shows who is on
 * what right now. Applied once, at the timeline's end.
 */
export function standingClaims(nodes: readonly GraphNode[], timeline: Timeline): Map<string, string> {
	const mentioned = new Set<string>();
	for (const e of timeline.stream) if (LIFECYCLE.has(e.kind)) mentioned.add(e.concept);
	const out = new Map<string, string>();
	for (const n of nodes) if (n.type === "task" && n.taskStatus === "taken" && n.takenBy && !mentioned.has(n.id)) out.set(n.id, n.takenBy);
	return out;
}

/**
 * Histogram of the stream for the scrubber: event counts and decision ticks,
 * across [start, end], or across an axis's window in its own (possibly
 * non-linear: quiet stretches collapsed) fractions, events outside it left out.
 */
export function density(
	timeline: Timeline,
	bins: number,
	axis?: { from: number; to: number; toFrac(t: number): number },
): { counts: number[]; decisions: number[] } {
	const counts = new Array<number>(Math.max(1, bins)).fill(0);
	const decisions: number[] = [];
	const span = timeline.end - timeline.start || 1;
	for (const e of timeline.stream) {
		if (axis && (e.at < axis.from || e.at > axis.to)) continue;
		const f = axis ? axis.toFrac(e.at) : (e.at - timeline.start) / span;
		const b = Math.min(counts.length - 1, Math.max(0, Math.floor(f * counts.length)));
		counts[b]!++;
		const isDecision = e.kind === "decision" || (e.kind === "born" && (timeline.typeOf.get(e.concept) === "decision" || timeline.typeOf.get(e.concept) === "constraint"));
		if (isDecision) decisions.push(Math.max(0, Math.min(1, f)));
	}
	return { counts, decisions };
}
