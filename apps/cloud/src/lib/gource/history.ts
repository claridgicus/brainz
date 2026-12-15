// The Gource replay's history source (SPEC-CLOUD "Gource mode"). Everything
// the scene knows about the past arrives through `HistorySource` as
// `GourceEvent`s, so the source can switch from today's task event feed to the
// git commit log (decision-git-native-datamodel) without touching the scene.

import type { GraphNode, TaskFeedResultWire } from "@brainz/contracts";

/**
 * What happened to a concept. `created` grows a branch; the rest pulse the
 * node and pull the actor (if any) to it.
 */
export type GourceEventKind =
	| "created"
	| "taken"
	| "released"
	| "done"
	| "reopened"
	| "edited"
	| "decision"
	| "lane"
	| "deleted";

export interface GourceEvent {
	/** Epoch ms. */
	at: number;
	/** The concept touched (a task, or a decision/constraint for `decision`). */
	concept: string;
	kind: GourceEventKind;
	/** Who did it, when the source knows; the timeline fills the rest from the task's holder. */
	actor: string | null;
	/** `decision`: the task the decision is linked to (its holder is the actor). */
	task?: string;
}

export interface HistoryRead {
	events: GourceEvent[];
	/** Opaque position to read on from. */
	cursor: string;
	/** The cursor was no longer valid: `events` is empty and `cursor` is the head. */
	reset?: boolean;
}

/** The one seam the scene reads history through. */
export interface HistorySource {
	/** The whole retained history, oldest first, and the head cursor. */
	readAll(signal?: AbortSignal): Promise<HistoryRead>;
	/** What was recorded after `cursor`. */
	readSince(cursor: string, signal?: AbortSignal): Promise<HistoryRead>;
}

/** One page of the task event feed (`GET /api/vaults/:id/task-events`). */
export type TaskFeedPager = (since: string | undefined, signal?: AbortSignal) => Promise<TaskFeedResultWire>;

/** Pages read by `readAll` before it stops (500 events each). */
export const MAX_HISTORY_PAGES = 200;

/** One task feed event → scene events (scope / estimate changes don't show). */
export function fromTaskFeedEvent(e: TaskFeedResultWire["events"][number]): GourceEvent[] {
	const at = Date.parse(e.at);
	if (!Number.isFinite(at)) return [];
	const actor = e.by?.trim() ? e.by.trim() : null;
	switch (e.kind) {
		case "created":
		case "taken":
		case "released":
		case "done":
		case "reopened":
		case "deleted":
		case "edited":
			return [{ at, concept: e.task, kind: e.kind, actor }];
		case "lane": {
			const runner = e.lane?.runner?.trim();
			return [{ at, concept: e.task, kind: "lane", actor: runner ? runner : actor }];
		}
		case "decision":
			if (!e.concept || e.change === "unlinked" || e.change === "deleted") return [];
			return [{ at, concept: e.concept, kind: "decision", actor, task: e.task }];
		default:
			return [];
	}
}

/** The task event feed as a history source. */
export function taskFeedSource(page: TaskFeedPager): HistorySource {
	const drain = async (since: string | undefined, signal?: AbortSignal): Promise<HistoryRead> => {
		const events: GourceEvent[] = [];
		let cursor = since;
		for (let i = 0; i < MAX_HISTORY_PAGES; i++) {
			const res = await page(cursor, signal);
			if (res.reset) return { events: [], cursor: res.cursor, reset: true };
			for (const e of res.events) events.push(...fromTaskFeedEvent(e));
			cursor = res.cursor;
			if (!res.hasMore) break;
		}
		return { events, cursor: cursor ?? "now" };
	};
	return {
		readAll: (signal) => drain(undefined, signal),
		readSince: (cursor, signal) => drain(cursor, signal),
	};
}

/** No event history (the public viewer): the replay is built from concept timestamps alone. */
export const emptySource: HistorySource = {
	readAll: async () => ({ events: [], cursor: "none" }),
	readSince: async (cursor) => ({ events: [], cursor }),
};

/**
 * Events every vault has, whatever the source: each concept's creation and,
 * when it was written again later, its last write. No actor (the payload
 * doesn't say who).
 */
export function conceptEvents(nodes: readonly GraphNode[]): GourceEvent[] {
	const out: GourceEvent[] = [];
	for (const n of nodes) {
		if (n.pending) continue;
		const created = n.createdAt ? Date.parse(n.createdAt) : Number.NaN;
		if (Number.isFinite(created)) out.push({ at: created, concept: n.id, kind: "created", actor: null });
		const updated = n.updatedAt ? Date.parse(n.updatedAt) : Number.NaN;
		if (Number.isFinite(updated) && (!Number.isFinite(created) || updated - created > 1000)) {
			out.push({ at: updated, concept: n.id, kind: n.type === "decision" || n.type === "constraint" ? "decision" : "edited", actor: null });
		}
	}
	return out;
}

/**
 * Live mode's reader: reads on from a cursor, never two reads at once (a slow
 * page must not let the next tick read the same events again and add them
 * twice). `cursor` is null until the full history has been read.
 */
export class LivePoller {
	cursor: string | null;
	private inFlight = false;

	constructor(
		private readonly source: HistorySource,
		cursor: string | null = null,
	) {
		this.cursor = cursor;
	}

	/** True while a read is outstanding. */
	get busy(): boolean {
		return this.inFlight;
	}

	/** Read what was recorded since the cursor; null when there's no cursor yet or a read is already in flight. */
	async poll(signal?: AbortSignal): Promise<HistoryRead | null> {
		if (this.cursor === null || this.inFlight) return null;
		this.inFlight = true;
		try {
			const read = await this.source.readSince(this.cursor, signal);
			this.cursor = read.cursor;
			return read;
		} finally {
			this.inFlight = false;
		}
	}
}
