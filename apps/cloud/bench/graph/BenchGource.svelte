<script lang="ts">
	// The Gource scene over a synthetic vault and history (bench + e2e + perf), or
	// over a real vault's read-only snapshot (the demos film: main.ts `snapshot=`).
	import type { GraphPayload, TaskFeedResultWire } from "@brainz/contracts";
	import GourceScene from "#lib/components/GourceScene.svelte";
	import { taskFeedSource } from "#lib/gource/history.ts";
	import { DEFAULT_SHARE, type GourceShare } from "#lib/gource/share.ts";

	let {
		graph,
		events,
		initial = DEFAULT_SHARE,
		iconUrl = null,
		vaultName = "Bench vault",
	}: { graph: GraphPayload; events: TaskFeedResultWire["events"]; initial?: GourceShare; iconUrl?: string | null; vaultName?: string } = $props();
	let selectedId = $state<string | null>(null);
	let focusId = $state<string | null>(null);
	let enabledTypes = $state<string[] | null>(null);
	// An in-memory task feed: cursors are `b.<index>`, pages of 500.
	// svelte-ignore state_referenced_locally
	const source = taskFeedSource(async (since) => {
		const from = since ? Number(since.slice(2)) : 0;
		const page = events.slice(from, from + 500);
		const next = from + page.length;
		return { events: page, cursor: `b.${next}`, hasMore: next < events.length };
	});
	(window as unknown as { __bench: unknown }).__bench = {
		graph: () => graph,
		selected: () => selectedId,
		/** Record a new event: the next live poll (every 4s) picks it up. */
		record: (e: TaskFeedResultWire["events"][number]) => events.push(e),
		/** The workspace's type chips (null: every type). */
		types: (types: string[] | null) => (enabledTypes = types),
		/** The workspace's click on the sphere (null leaves the click view). */
		focus: (id: string | null) => {
			focusId = id;
			if (id) selectedId = id;
		},
	};
</script>

<div style="position:relative;height:100%">
	<GourceScene
		{graph}
		history={source}
		{vaultName}
		{iconUrl}
		{selectedId}
		{initial}
		{focusId}
		{enabledTypes}
		onselect={(id) => ((selectedId = id), (focusId = id))}
		onunfocus={() => (focusId = null)}
	/>
</div>
