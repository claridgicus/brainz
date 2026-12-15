<script lang="ts">
	// The Gource scene over a synthetic vault and history (bench + e2e + perf).
	import type { GraphPayload } from "@brainz/contracts";
	import GourceScene from "$lib/components/GourceScene.svelte";
	import { taskFeedSource } from "$lib/gource/history";
	import { DEFAULT_SHARE, type GourceShare } from "$lib/gource/share";
	import type { SyntheticFeedEvent } from "./synthetic";

	let { graph, events, initial = DEFAULT_SHARE }: { graph: GraphPayload; events: SyntheticFeedEvent[]; initial?: GourceShare } = $props();
	let selectedId = $state<string | null>(null);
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
	};
</script>

<div style="position:relative;height:100%">
	<GourceScene {graph} history={source} vaultName="Bench vault" {selectedId} {initial} onselect={(id) => (selectedId = id)} />
</div>
