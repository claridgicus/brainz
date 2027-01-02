// Pure board grouping/lane logic — no Svelte, no DOM — so it can be unit-tested
// and reused by the +page.svelte component. Grouping is client-side (see
// spec-board-grouping-client): the tasks endpoint returns one flat list and the
// board derives lanes from the task set + the concept graph payload.
import type { GraphPayload, TaskMeta } from "@brainz/contracts";
import {
	LANE_STATE_TAGS,
	allowedTransitions,
	effectiveTaskState,
	isDefaultWorkflow,
	isHeartbeatOnlyLane,
	laneStateOf,
	nearestContainer,
	scopeClosure,
	type LaneState,
	type TaskWorkflow,
} from "@brainz/engine";

export const STATUSES = ["open", "taken", "done"] as const;
export type Status = (typeof STATUSES)[number];
export type GroupBy = "status" | "concept" | "priority" | "takenBy" | "epic";

export interface Lane {
	id: string;
	label: string;
	status?: Status;
	/** Status grouping under a custom workflow: the workflow state this column holds. */
	state?: string;
	tasks: TaskMeta[];
}

const PRIORITY_TAGS = ["critical", "high", "medium", "low"];

export const statusOf = (t: TaskMeta): Status => (t.taskStatus ?? "open") as Status;

export const priorityOf = (t: TaskMeta): string =>
	t.tags.find((tag) => PRIORITY_TAGS.includes(tag.toLowerCase())) ?? "unprioritized";

/** Title of a concept id from the graph payload, falling back to the id itself. */
export const titleForIn = (graph: GraphPayload, id: string): string =>
	graph.nodes.find((n) => n.id === id)?.title ?? id;

/**
 * The tasks whose graph node is flagged `orphan: true` (linked to nothing;
 * the board's "Show orphans" filter). `on` false returns the list unchanged.
 */
export function orphanTasks(tasks: readonly TaskMeta[], graph: GraphPayload, on: boolean): TaskMeta[] {
	if (!on) return [...tasks];
	const orphans = new Set(graph.nodes.filter((n) => n.orphan === true).map((n) => n.id));
	return tasks.filter((t) => orphans.has(t.id));
}

/** Ids a node points at via a given relation. */
export const edgesFromIn = (graph: GraphPayload, id: string, rel: string): string[] =>
	graph.edges.filter((e) => e.from === id && e.relation === rel).map((e) => e.to);

/** The concept a task belongs to for the "Concept" grouping: its part_of domain,
 * else what it realizes, else undefined (unlinked). */
export const conceptOf = (graph: GraphPayload, t: TaskMeta): string | undefined =>
	edgesFromIn(graph, t.id, "part_of")[0] ?? edgesFromIn(graph, t.id, "realizes")[0];

/** A task's workflow state (SPEC.md "Task workflows"): the server's, else derived from its bucket. */
export const stateOf = (t: TaskMeta, workflow: TaskWorkflow): string =>
	effectiveTaskState({ taskStatus: statusOf(t), ...(t.state ? { state: t.state } : {}) }, workflow);

/** True when the board should show the vault's own states (a custom workflow). */
export const hasCustomWorkflow = (workflow: TaskWorkflow | null | undefined): workflow is TaskWorkflow =>
	!!workflow && !isDefaultWorkflow(workflow);

/** The states a card may move to from its current one (custom workflow), in column order. */
export function cardMoves(t: TaskMeta, workflow: TaskWorkflow): { id: string; label: string }[] {
	const allowed = new Set(allowedTransitions(workflow, stateOf(t, workflow)));
	return workflow.states.filter((s) => allowed.has(s.id)).map((s) => ({ id: s.id, label: s.label ?? s.id }));
}

/**
 * The status columns the board shows: Done only when "Show done" is on
 * (done tasks are hidden by default, SPEC.md "Orphan guard").
 */
export const visibleStatuses = (showDone: boolean): Status[] =>
	showDone ? [...STATUSES] : STATUSES.filter((s) => s !== "done");

/**
 * Group tasks into lanes for the given grouping. Status mode returns the fixed
 * columns (open/taken, and done unless `showDone` is false) with a `status`
 * that drives move-targets; every other mode returns alphabetically-sorted
 * swimlanes (without done tasks when `showDone` is false). Under a custom
 * workflow (`workflow`), Status mode returns one column per workflow state in
 * its order, with that `state` and its bucket as `status` (done-bucket states
 * only when `showDone`).
 */
export function computeLanes(
	tasks: TaskMeta[],
	graph: GraphPayload,
	groupBy: GroupBy,
	opts: { showDone?: boolean; workflow?: TaskWorkflow | null } = {},
): Lane[] {
	const showDone = opts.showDone ?? true;
	const workflow = opts.workflow;
	if (groupBy === "status" && hasCustomWorkflow(workflow)) {
		return workflow.states
			.filter((st) => showDone || st.bucket !== "done")
			.map((st) => ({
				id: `state:${st.id}`,
				label: st.label ?? st.id,
				status: st.bucket,
				state: st.id,
				tasks: tasks.filter((t) => stateOf(t, workflow) === st.id),
			}));
	}
	if (groupBy === "status") {
		return visibleStatuses(showDone).map((s) => ({
			id: s,
			label: s,
			status: s,
			tasks: tasks.filter((t) => statusOf(t) === s),
		}));
	}
	const key = (t: TaskMeta): { id: string; label: string } => {
		if (groupBy === "priority") return { id: priorityOf(t), label: priorityOf(t) };
		if (groupBy === "takenBy")
			return { id: t.takenBy ?? "unassigned", label: t.takenBy ?? "unassigned" };
		if (groupBy === "epic") {
			const epic = nearestEpicOf(graph, t.id);
			return epic
				? { id: epic, label: titleForIn(graph, epic) }
				: { id: NO_EPIC, label: NO_EPIC_LABEL };
		}
		const domain = conceptOf(graph, t);
		return domain
			? { id: domain, label: titleForIn(graph, domain) }
			: { id: "_none", label: "unlinked" };
	};
	const map = new Map<string, Lane>();
	for (const t of tasks) {
		if (!showDone && statusOf(t) === "done") continue;
		const { id, label } = key(t);
		let lane = map.get(id);
		if (!lane) map.set(id, (lane = { id, label, tasks: [] }));
		lane.tasks.push(t);
	}
	return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * "Lane miss" detector: true when the current task set references a concept id
 * (a task's part_of/realizes target) that has no matching node in the current
 * graph payload. That means the graph is stale relative to the tasks — a new or
 * renamed concept — so the board should refresh the graph now rather than wait
 * for the low-cadence tick. Tasks are themselves graph nodes, so this only
 * fires for genuinely-missing linked concepts.
 */
export function hasLaneMiss(tasks: TaskMeta[], graph: GraphPayload): boolean {
	const nodeIds = new Set(graph.nodes.map((n) => n.id));
	for (const t of tasks) {
		const domain = conceptOf(graph, t);
		if (domain && !nodeIds.has(domain)) return true;
	}
	return false;
}

// ------------------------------------------------------------------ epics
// "Epic" grouping (SPEC-CLOUD.md "Epics"): one swimlane per `epic` concept,
// each keeping the open/taken/done columns. A task belongs to its NEAREST
// epic: the fewest part_of/realizes hops out from the task, the same edges
// (and hop cap) burndown's scopeClosure walks inward, so a task under a
// feature that is part_of an epic counts toward that epic.

/** Lane id of the "No epic" swimlane (not a valid slug, so never an epic id). */
export const NO_EPIC = "_none";
export const NO_EPIC_LABEL = "No epic";

/** Ids of the real (non-pending) epic concepts in the graph. */
export function epicIdsIn(graph: GraphPayload): Set<string> {
	return new Set(graph.nodes.filter((n) => n.type === "epic" && !n.pending).map((n) => n.id));
}

/**
 * A concept's nearest epic: breadth-first over its outgoing part_of/realizes
 * edges (part_of before realizes, then edge order, at each hop), cycle-safe,
 * at most 6 hops (engine `nearestContainer`). Undefined when no epic is reachable.
 */
export function nearestEpicOf(
	graph: GraphPayload,
	id: string,
	epics: Set<string> = epicIdsIn(graph),
): string | undefined {
	if (epics.size === 0) return undefined;
	return nearestContainer(id, graph.edges, (to) => epics.has(to));
}

/** Progress roll-up for one epic lane. */
export interface EpicRollup {
	total: number;
	open: number;
	taken: number;
	done: number;
	/** done / total as a whole percent (0 when empty). */
	pct: number;
}

export function epicRollup(tasks: readonly TaskMeta[]): EpicRollup {
	const r = { total: tasks.length, open: 0, taken: 0, done: 0, pct: 0 };
	for (const t of tasks) r[statusOf(t)]++;
	r.pct = r.total === 0 ? 0 : Math.round((r.done / r.total) * 100);
	return r;
}

/** One epic swimlane: its tasks split into the three status columns. */
export interface EpicLane {
	/** The epic's concept id, or {@link NO_EPIC}. */
	id: string;
	label: string;
	columns: Record<Status, TaskMeta[]>;
	rollup: EpicRollup;
}

/**
 * Epic swimlanes: every epic in the graph (an empty one is still a drop
 * target), alphabetical by title, then "No epic" last when any task has none.
 */
export function computeEpicLanes(tasks: readonly TaskMeta[], graph: GraphPayload): EpicLane[] {
	const epics = epicIdsIn(graph);
	const byLane = new Map<string, TaskMeta[]>();
	for (const id of epics) byLane.set(id, []);
	const none: TaskMeta[] = [];
	for (const t of tasks) {
		const epic = nearestEpicOf(graph, t.id, epics);
		if (epic) byLane.get(epic)!.push(t);
		else none.push(t);
	}
	const lane = (id: string, label: string, list: TaskMeta[]): EpicLane => ({
		id,
		label,
		columns: {
			open: list.filter((t) => statusOf(t) === "open"),
			taken: list.filter((t) => statusOf(t) === "taken"),
			done: list.filter((t) => statusOf(t) === "done"),
		},
		rollup: epicRollup(list),
	});
	const lanes = [...byLane].map(([id, list]) => lane(id, titleForIn(graph, id), list));
	lanes.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
	if (none.length > 0) lanes.push(lane(NO_EPIC, NO_EPIC_LABEL, none));
	return lanes;
}

/**
 * The membership call that moves a task to another epic lane (null = it is
 * already there), or why the move is refused.
 */
export type EpicReparent =
	| { ok: true; call: { relation: "any"; target: string | null } | null }
	| { ok: false; reason: string };

/**
 * Plan a drag of `taskId` onto the `target` epic lane (null = "No epic").
 * The move is ONE atomic call (POST /concepts/:id/membership, relation "any",
 * type "epic"): the server drops every direct part_of/realizes epic link it
 * has STORED, links (part_of) the target, and refuses "No epic" with a 409
 * when an epic would still be inherited. This board-side check is the same
 * refusal from the cached graph, so the common case answers without a round
 * trip: dropping on "No epic" is refused while the task would still reach an
 * epic through another path (a feature it realizes, say), naming that epic.
 */
export function planEpicReparent(
	graph: GraphPayload,
	taskId: string,
	target: string | null,
	epics: Set<string> = epicIdsIn(graph),
): EpicReparent {
	const current = nearestEpicOf(graph, taskId, epics) ?? null;
	if (current === target) return { ok: true, call: null };
	if (target === null) {
		const remaining = nearestEpicOf(withEpicReparent(graph, taskId, null, epics), taskId, epics);
		if (remaining) {
			return {
				ok: false,
				reason: `This task is still in "${titleForIn(graph, remaining)}" through a parent concept; unlink that parent to remove it.`,
			};
		}
	}
	return { ok: true, call: { relation: "any", target } };
}

/**
 * The graph as it will look after a re-parent (the board's optimistic view
 * until the next graph refresh): the task's direct epic edges are dropped and
 * a part_of edge to the target added.
 */
export function withEpicReparent(
	graph: GraphPayload,
	taskId: string,
	target: string | null,
	epics: Set<string> = epicIdsIn(graph),
): GraphPayload {
	return {
		...graph,
		edges: [
			...graph.edges.filter(
				(e) =>
					!(
						e.from === taskId &&
						(e.relation === "part_of" || e.relation === "realizes") &&
						epics.has(e.to)
					),
			),
			...(target ? [{ from: taskId, to: target, relation: "part_of" }] : []),
		],
	};
}

/**
 * True when a task in the pile is not yet a node in the graph payload: its
 * edges (and so its epic) are unknown, so the epic board refreshes the graph
 * at once instead of parking the task under "No epic" for a whole cadence.
 */
export function hasTaskMiss(tasks: readonly TaskMeta[], graph: GraphPayload): boolean {
	const nodeIds = new Set(graph.nodes.map((n) => n.id));
	return tasks.some((t) => !nodeIds.has(t.id));
}

// Collapsed epic lanes are remembered per vault: today as the account view
// preference `board.epicCollapsed` (#lib/prefs). These helpers read the older
// per-browser localStorage form (a JSON array of lane ids).

export const collapsedStorageKey = (vaultId: string): string =>
	`brainz:board:epic-collapsed:${vaultId}`;

/** Parse a stored collapsed-lane list; anything malformed reads as none. */
export function parseCollapsed(raw: string | null | undefined): Set<string> {
	if (!raw) return new Set();
	try {
		const v: unknown = JSON.parse(raw);
		return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

/** Toggle one lane, returning a new set (the input is not mutated). */
export function toggleCollapsed(set: ReadonlySet<string>, id: string): Set<string> {
	const next = new Set(set);
	if (next.has(id)) next.delete(id);
	else next.add(id);
	return next;
}

export const serializeCollapsed = (set: ReadonlySet<string>): string => JSON.stringify([...set].sort());

// ------------------------------------------------------------------ scope
// `?scope=<concept id>` narrows the board to one subtree (the feature tree's
// "Show on board"): the tasks in the concept's burndown closure.

/**
 * The tasks inside `scope`'s closure (part_of/realizes, transitively, as
 * burndown counts them). No scope returns the pile unchanged.
 */
export function scopeTasks(
	tasks: readonly TaskMeta[],
	graph: GraphPayload,
	scope: string | null | undefined,
): TaskMeta[] {
	if (!scope) return [...tasks];
	const members = scopeClosure(scope, graph.edges);
	return tasks.filter((t) => members.has(t.id));
}

// ------------------------------------------------------------ lane badge

/**
 * The lane badge on a card (SPEC-CLOUD.md "Task event feed"): the lane state
 * from the task's `job-<state>` tag, the lane's branch, and a tooltip with the
 * rest of the lane. A lane with no state tag still shows its branch ("lane").
 * Null when the task has neither.
 */
export interface LaneBadge {
	state: LaneState | "lane";
	label: string;
	title: string;
}

export function laneBadgeOf(t: TaskMeta): LaneBadge | null {
	const state = laneStateOf(t.tags);
	// What clear_lane leaves on a taken task is the claim's heartbeat, not a lane.
	const lane = isHeartbeatOnlyLane(t.lane) ? undefined : t.lane;
	if (!state && !lane) return null;
	const kind = state ?? "lane";
	const label = lane?.branch ? `${kind} · ${lane.branch}` : kind;
	const lines: string[] = [`Lane: ${kind}`];
	if (lane?.branch) lines.push(`branch ${lane.branch}`);
	if (lane?.runner || lane?.machine) {
		lines.push([lane.runner, lane.machine].filter(Boolean).join(" on "));
	}
	if (lane?.worktree) lines.push(`worktree ${lane.worktree}`);
	if (lane?.terminal) lines.push(`terminal ${lane.terminal}`);
	if (lane?.head) lines.push(`head ${lane.head.slice(0, 12)}`);
	if (lane?.review?.verdict) {
		lines.push(`review ${lane.review.verdict}${lane.review.sha ? ` @ ${lane.review.sha.slice(0, 12)}` : ""}`);
	}
	if (lane?.gate?.status) {
		lines.push(`gate ${lane.gate.status}${lane.gate.sha ? ` @ ${lane.gate.sha.slice(0, 12)}` : ""}`);
	}
	if (lane?.updatedAt) lines.push(`updated ${lane.updatedAt}`);
	return { state: kind, label, title: lines.join("\n") };
}

/** A card's tag chips: the job-* lane tags are shown by the lane badge instead. */
export const cardTags = (t: TaskMeta): string[] => t.tags.filter((tag) => !LANE_STATE_TAGS.includes(tag));

/**
 * The pulse on a card's lane pill: only a claim that is live now (taken, and
 * not past the claim TTL: `staleClaim`, measured from the lane heartbeat).
 * A stale claim keeps its pill but never pulses.
 */
export const isLiveClaim = (t: TaskMeta): boolean => statusOf(t) === "taken" && t.staleClaim !== true;

/** The lane pill's tooltip: who holds it (and whether the claim is stale), then the lane. */
export function lanePillTitle(t: TaskMeta, badge: LaneBadge | null): string {
	const lines: string[] = [];
	if (statusOf(t) === "taken" && t.takenBy) {
		lines.push(`Taken by ${t.takenBy}${t.staleClaim ? " (claim stale: no heartbeat)" : ""}`);
	}
	if (badge) lines.push(badge.title);
	return lines.join("\n");
}

/**
 * The board's open concept panel shows the task as the board last polled it
 * (claim, heartbeat, lane, tags), not as it was fetched when the panel opened,
 * so its live pulse and lane follow the board.
 */
export function withPolledTask<C extends { id: string; type: string }>(concept: C | null, tasks: readonly TaskMeta[]): C | null {
	if (!concept || concept.type !== "task") return concept;
	const t = tasks.find((x) => x.id === concept.id);
	if (!t) return concept;
	const next: Record<string, unknown> = { ...concept, tags: t.tags };
	for (const k of ["taskStatus", "takenBy", "takenAt", "doneAt", "lane"] as const) {
		if (t[k] === undefined) delete next[k];
		else next[k] = t[k];
	}
	return next as C;
}
