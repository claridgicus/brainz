<script lang="ts">
	import type { ConceptTypeEntry, GraphPayload } from "@brainz/contracts";
	import EgoView from "#lib/components/EgoView.svelte";
	import Graph from "#lib/components/Graph.svelte";
	import { egoIndex, nextTrail, type Hops } from "#lib/ego.ts";
	import { TYPE_PAINT } from "#lib/graph-data.ts";
	import type { LayoutKind } from "#lib/graph-radial.ts";
	import { ALL_TYPES } from "#lib/graph-data.ts";
	import { onMount } from "svelte";

	let {
		graph,
		mode,
		bundling = true,
		budget,
		flatMax,
		focus = null,
		panel = false,
		layout: initialLayout = "force",
		ego: initialEgo = null,
		hops: initialHops = 1,
		vaultIcon = null,
		registry,
	}: {
		graph: GraphPayload;
		mode: "auto" | "all";
		bundling?: boolean;
		budget?: number;
		flatMax?: number;
		/** Like the workspace's ?focus=: Graph's initialFocusId, then select it on mount. */
		focus?: string | null;
		/** Open a 380px side panel while something is selected (the workspace's concept panel). */
		panel?: boolean;
		/** Graph layout: radial (the workspace default) or force. */
		layout?: LayoutKind;
		/** Open this concept's ego view over the graph (the workspace's click). */
		ego?: string | null;
		hops?: Hops;
		/** The radial centre's project favicon (null: the vault name). */
		vaultIcon?: string | null;
		/** The vault's type registry (none: the built-in types). */
		registry?: readonly ConceptTypeEntry[];
	} = $props();
	// ?proxied=1: hand the Graph its graph as the workspace does (`$state.raw(data.graph)`);
	// ?proxied=deep: as deeply reactive state (a proxy postMessage refuses), the fallback path.
	const proxiedMode = new URLSearchParams(location.search).get("proxied");
	const proxied = proxiedMode === "1" || proxiedMode === "deep";
	// svelte-ignore state_referenced_locally
	const deepGraph = $state(graph);
	// ?proxied=1 is the prop itself: like the workspace's raw state, never proxied, and a
	// refresh (a reassignment: __bench.refresh / grow) still reaches the Graph.
	const proxiedGraph = $derived(proxiedMode === "deep" ? deepGraph : graph);
	// svelte-ignore state_referenced_locally
	let egoTrail = $state<string[]>(initialEgo ? [initialEgo] : []);
	// svelte-ignore state_referenced_locally
	let egoHops = $state<Hops>(initialHops);
	const egoIdx = $derived(egoIndex(graph.nodes, graph.edges));
	const egoCenter = $derived(egoTrail.at(-1) ?? null);
	let selectedId = $state<string | null>(null);
	/** The workspace's type chips (manual filter): __bench.setTypes. */
	let typesOverride = $state<string[] | null>(null);
	// svelte-ignore state_referenced_locally
	let layout = $state<LayoutKind>(initialLayout);
	// The workspace selects the ?focus= concept in onMount, after the Graph's
	// own initial effects; the panel that opens then shrinks the canvas.
	onMount(() => {
		if (focus) selectedId = focus;
	});
	let graphRef = $state<ReturnType<typeof Graph>>();
	// Exposed for the drivers: select/pan like the search box does.
	(window as unknown as { __bench: unknown }).__bench = {
		graph: () => graph,
		// The workspace's search: pan first, then select (which opens the panel).
		select: (id: string) => {
			graphRef?.panTo(id);
			selectedId = id;
		},
		/** Close the panel (the workspace's panel close button). */
		close: () => {
			selectedId = null;
		},
		selected: () => selectedId,
		/** Toggle type chips like the workspace (null: back to the mode's default set). */
		setTypes: (types: string[] | null) => {
			typesOverride = types;
		},
		/** A data refresh (the workspace's refresh() after a save): same concepts, a new payload object. */
		refresh: () => {
			graph = { ...graph, nodes: [...graph.nodes], edges: [...graph.edges] };
		},
		/** A refresh where an agent added `k` concepts under `domain` (its cluster grows). */
		grow: (domain: string, k: number) => {
			const added = Array.from({ length: k }, (_, i) => ({ id: `grown-${i}`, title: `Grown concept with a long title ${i}`, type: "feature", tags: [], degree: 1 }));
			graph = {
				...graph,
				nodes: [...graph.nodes, ...added],
				edges: [...graph.edges, ...added.map((n) => ({ from: n.id, to: domain, relation: "part_of" }))],
			};
		},
		/** The force layout's cluster discs (see Graph.clusterDiscs). */
		discs: () => graphRef?.clusterDiscs() ?? [],
		/** The workspace's Radial / Force toggle. */
		setLayout: (next: LayoutKind) => {
			layout = next;
		},
		/** Re-centre the ego view (the workspace's node click); null closes it. */
		ego: (id: string | null) => {
			egoTrail = id ? nextTrail(egoTrail, id) : [];
		},
		egoCenter: () => egoCenter,
		egoTrail: () => [...egoTrail],
		setHops: (h: Hops) => {
			egoHops = h;
		},
	};
</script>

<div style="height:100%;display:flex">
	<div style="flex:1;min-width:0;height:100%;position:relative">
	<Graph
		bind:this={graphRef}
		graph={proxied ? proxiedGraph : graph}
		enabledTypes={typesOverride ?? (mode === "all" ? [...ALL_TYPES] : ["domain", "feature", "spec", "story", "task"])}
		vaultId="bench"
		filterMode={mode === "all" ? "manual" : "auto"}
		{selectedId}
		initialFocusId={focus}
		{bundling}
		{layout}
		vaultName="Bench vault"
		{vaultIcon}
		{registry}
		nodeBudget={budget}
		flatMaxNodes={flatMax}
		onselect={(id) => (selectedId = id)}
	/>
	{#if egoCenter}
		<EgoView
			index={egoIdx}
			center={egoCenter}
			trail={egoTrail}
			hops={egoHops}
			typeColors={TYPE_PAINT}
			vaultName="Bench vault"
			onrecentre={(id) => {
				egoTrail = nextTrail(egoTrail, id);
				selectedId = id;
			}}
			onexit={() => (egoTrail = [])}
			onhops={(h) => (egoHops = h)}
		/>
	{/if}
	</div>
	{#if panel && selectedId}
		<aside class="bench-panel" style="width:380px;flex:none">{selectedId}</aside>
	{/if}
</div>
