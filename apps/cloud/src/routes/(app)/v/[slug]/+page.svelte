<script lang="ts">
	import Icon from "#lib/components/Icon.svelte";
	// The vault workspace: force-directed graph + concept panel + editor +
	// search + type filters + stats bar.
	import type { ApiConcept, ConceptTypeEntry, GraphNode, GraphPayload, TaskDecisionsResponse } from "@brainz/contracts";
	import { ApiError, createApi, roleOf, type UpsertConceptBody, type VaultStats } from "#lib/api.ts";
	import { colorForType, typeColorsFromRegistry } from "#lib/graph-data.ts";
	import {
		defaultVisibleTypes,
		parseFilterMode,
		type FilterMode,
	} from "#lib/graph-view.ts";
	import {
		parseViewKind,
		placedRingCount,
		vaultPathRows,
		type RadialLayout,
		type ViewKind,
	} from "#lib/graph-radial.ts";
	import ConceptEditor from "#lib/components/ConceptEditor.svelte";
	import ConceptPanel from "#lib/components/ConceptPanel.svelte";
	import EgoView from "#lib/components/EgoView.svelte";
	import GourceScene from "#lib/components/GourceScene.svelte";
	import Graph from "#lib/components/Graph.svelte";
	import { egoIndex, nextTrail, type Hops } from "#lib/ego.ts";
	import { taskFeedSource } from "#lib/gource/history.ts";
	import { forCurrent } from "#lib/for-current.ts";
	import { hasWebGL } from "#lib/gource/sphere-render.ts";
	import { parseShare, shareQuery, wantsGource, type GourceShare } from "#lib/gource/share.ts";
	import { replaceState } from "$app/navigation";
	import { page } from "$app/state";
	import Mark from "#lib/components/Mark.svelte";
	import Modal from "#lib/components/Modal.svelte";
	import SearchBox from "#lib/components/SearchBox.svelte";
	import { usePrefs } from "#lib/prefs.ts";
	import {
		NOT_ACCESSED_DAY_OPTIONS,
		filterGraphNotAccessed,
		parseNotAccessedDays,
	} from "#lib/last-accessed.ts";
	import { filterGraphOrphans, orphanTypesOf } from "#lib/orphan-filter.ts";
	import { onMount } from "svelte";

	let { data } = $props();
	const api = createApi(fetch);
	const vault = $derived(data.vault);
	/** The graph's centre: the project's favicon when the vault names a website (else the vault name). */
	const vaultIconUrl = $derived(vault.website ? `/api/vaults/${encodeURIComponent(vault.id)}/icon?v=${encodeURIComponent(vault.website)}` : null);
	/** Viewers browse read-only: no create/edit/delete affordances (the server
	 * enforces the role too — this only hides the controls). */
	const canEdit = $derived(roleOf(data.vault) !== "viewer");

	// ------------------------------------------------------------ live data
	// Seeded from the server load once; the $effect below re-syncs on nav.
	// svelte-ignore state_referenced_locally
	// Raw, not deeply reactive: the graph is only ever replaced whole, and a deep proxy
	// over 5k concepts slowed every read and couldn't be posted to the layout worker
	// (decision-graph-60fps).
	let graph = $state.raw<GraphPayload>(data.graph);
	// svelte-ignore state_referenced_locally
	let stats = $state<VaultStats>(data.stats);
	/** The vault `graph` belongs to: the Graph is keyed on it, so it never mounts on another vault's data. */
	// svelte-ignore state_referenced_locally
	let graphVaultId = $state<string>(data.vault.id);
	$effect.pre(() => {
		// Re-sync when navigating between vaults, before the DOM updates, so a
		// vault switch never renders the new vault around the old graph.
		graph = data.graph;
		stats = data.stats;
		graphVaultId = data.vault.id;
	});

	async function refresh() {
		const id = vault.id;
		try {
			// Dropped if the user moved to another vault while it loaded.
			const includeDone = showDone;
			const loaded = await forCurrent(id, () => vault.id, () => Promise.all([api.graph(id, { includeDone }), api.stats(id)]));
			// A "Show done" flip while this loaded refetches: drop the stale payload.
			if (includeDone !== showDone) return;
			if (loaded) [graph, stats] = loaded;
		} catch {
			/* keep showing the last good data */
		}
	}

	const pendingCount = $derived(graph.nodes.filter((n) => n.pending).length);
	/** id → node, rebuilt once per graph: lookups (titles, the path to the vault) never scan the vault. */
	const nodeIndex = $derived(new Map(graph.nodes.map((n) => [n.id, n])));
	const nodeById = (id: string): GraphNode | undefined => nodeIndex.get(id);

	// "Not accessed in N days" (SPEC.md "Last accessed"): the graph view shows
	// only concepts nobody has read since then (never-accessed included).
	let notAccessedDays = $state<number | null>(null);
	/** The filter's "now", re-read every minute so the cutoff doesn't go stale (Date.now() alone isn't reactive). */
	let clockNow = $state(Date.now());
	onMount(() => {
		const tick = setInterval(() => (clockNow = Date.now()), 60_000);
		return () => clearInterval(tick);
	});
	// "Show orphans" (SPEC.md "Orphan guard"): only the concepts linked to
	// nothing (the server flags them `orphan: true`), so they stand out.
	// "Show done": done tasks are left out of the graph payload unless asked
	// for. Both are account view preferences, per vault.
	const prefs = usePrefs();
	// svelte-ignore state_referenced_locally
	let showOrphans = $state(prefs.get("graph.showOrphans", vault.id) === true);
	// svelte-ignore state_referenced_locally
	let showDone = $state(prefs.get("graph.showDone", vault.id) === true);
	$effect.pre(() => {
		// Re-read on a vault switch (the stored value is per vault).
		showOrphans = prefs.get("graph.showOrphans", vault.id) === true;
		showDone = prefs.get("graph.showDone", vault.id) === true;
	});
	function toggleOrphans() {
		showOrphans = !showOrphans;
		if (showOrphans) prefs.set("graph.showOrphans", true, vault.id);
		else prefs.remove("graph.showOrphans", vault.id);
	}
	function toggleDone() {
		showDone = !showDone;
		if (showDone) prefs.set("graph.showDone", true, vault.id);
		else prefs.remove("graph.showDone", vault.id);
		void refresh();
	}

	let lastShown: GraphPayload | null = null;
	const shownGraph = $derived.by(() => {
		const next = filterGraphOrphans(
			filterGraphNotAccessed(graph, notAccessedDays, notAccessedDays === null ? 0 : clockNow),
			showOrphans,
		);
		// The minute tick only matters when it changes which concepts pass:
		// otherwise keep the same object so the graph doesn't re-lay out.
		const prev = lastShown;
		if (prev && next !== graph && prev.nodes.length === next.nodes.length && prev.nodes.every((n, i) => n === next.nodes[i])) return prev;
		lastShown = next;
		return next;
	});
	const shownIndex = $derived(new Map(shownGraph.nodes.map((n) => [n.id, n])));
	const titleFor = (id: string): string => nodeById(id)?.title ?? id;

	// -------------------------------------------------- concept-type registry
	// The graph payload carries the vault's type registry (Wave TR): the chips,
	// palette, and default-visible set all read it, so custom types get chips +
	// colors + a place in the zoom progression, and re-weighting/hiding in
	// settings shows up here on the next refresh.
	const registry = $derived<ConceptTypeEntry[]>(graph.types ?? []);
	/** Chip source: non-hidden types in registry order, else built-in palette. */
	const chipTypes = $derived(registry.filter((t) => !t.hidden).map((t) => t.key));
	/** All registry keys (for validating persisted filters). */
	const registryKeys = $derived(registry.map((t) => t.key));
	const typeColors = $derived(typeColorsFromRegistry(registry));
	const labelFor = (key: string): string =>
		registry.find((t) => t.key === key)?.label ?? key;

	// -------------------------------------------------------------- filters
	// First load shows only the high-signal structural types (domain/feature/
	// spec/story/task) so the initial graph is small and paints fast; the rest
	// are toggled on demand. Off types are NOT rendered into the DOM at all
	// (the Graph sim only includes enabled-type nodes) — this is a perf win, not
	// a CSS hide. State is an account view preference, per vault (see #lib/prefs).
	function loadEnabledTypes(vaultId: string): string[] {
		const fallback = defaultVisibleTypes(registry);
		const stored = prefs.get("graph.typeFilters", vaultId);
		if (!stored) return fallback;
		// Keep only keys that still exist in the registry (dropped/removed types
		// fall away); if nothing survives, fall back to the defaults.
		const known = new Set(registryKeys);
		const kept = stored.filter((t) => known.has(t));
		return kept.length > 0 ? kept : fallback;
	}
	// svelte-ignore state_referenced_locally
	let enabledTypes = $state<string[]>(loadEnabledTypes(vault.id));
	let hydrated = false;
	$effect(() => {
		// Re-load when switching vaults; skip the persist on the very first run.
		enabledTypes = loadEnabledTypes(vault.id);
		hydrated = true;
	});
	$effect(() => {
		void enabledTypes;
		if (!hydrated) return;
		const next = $state.snapshot(enabledTypes);
		// Untouched defaults aren't stored (no write per vault visited).
		const stored = prefs.get("graph.typeFilters", vault.id);
		if (!stored && JSON.stringify(next) === JSON.stringify(defaultVisibleTypes(registry))) return;
		prefs.set("graph.typeFilters", next, vault.id);
	});

	// -------------------------------------------------------- LOD filter mode
	// Semantic zoom LOD is the DEFAULT ("auto"): the Graph derives the visible-type
	// set from the zoom scale and progressively reveals lower-signal types as you
	// zoom in. The moment the user toggles a chip we flip to "manual" and the chips
	// take over (today's behaviour). "Reset graph" and the Auto affordance return
	// to "auto". Mode is persisted per-vault alongside the type prefs.
	const loadFilterMode = (vaultId: string): FilterMode => parseFilterMode(prefs.get("graph.filterMode", vaultId));
	// svelte-ignore state_referenced_locally
	let filterMode = $state<FilterMode>(loadFilterMode(vault.id));
	$effect(() => {
		filterMode = loadFilterMode(vault.id);
	});
	$effect(() => {
		void filterMode;
		if (!hydrated) return;
		// "auto" is the default: stored as no preference.
		if (filterMode === "auto") prefs.remove("graph.filterMode", vault.id);
		else prefs.set("graph.filterMode", filterMode, vault.id);
	});

	// The type set the Graph is actually showing right now: in auto mode this is
	// the LOD-driven set the Graph reports via onlodchange; in manual it's the
	// chip selection. Chips render their on/off state against this.
	// svelte-ignore state_referenced_locally
	let lodVisibleTypes = $state<string[]>([...enabledTypes]);
	const activeTypes = $derived(filterMode === "auto" ? lodVisibleTypes : enabledTypes);
	// "Show orphans" reveals every orphan whatever its type or the zoom level:
	// while it is on, the Graph gets every type the orphans have, in manual mode
	// (auto-LOD would hide all but domains at the default zoom).
	const graphEnabledTypes = $derived(showOrphans ? orphanTypesOf(shownGraph) : enabledTypes);
	const graphFilterMode = $derived<FilterMode>(showOrphans ? "manual" : filterMode);
	const isTypeShown = (t: string): boolean => activeTypes.includes(t);

	const allEnabled = $derived(filterMode === "manual" && enabledTypes.length === chipTypes.length);
	function toggleType(t: string) {
		// First manual touch flips out of auto-LOD: seed the manual selection from
		// whatever the LOD is currently showing, then apply the toggle so the click
		// reads naturally (the type you clicked flips relative to the visible set).
		if (filterMode === "auto") {
			const base = new Set(lodVisibleTypes);
			if (base.has(t)) base.delete(t);
			else base.add(t);
			enabledTypes = chipTypes.filter((x) => base.has(x));
			filterMode = "manual";
			return;
		}
		enabledTypes = enabledTypes.includes(t)
			? enabledTypes.filter((x) => x !== t)
			: [...enabledTypes, t];
	}
	function showAllTypes() {
		enabledTypes = [...chipTypes];
		filterMode = "manual";
	}
	/** Return to auto-LOD without a full reset (keeps anchors/focus/positions). */
	function enableAuto() {
		filterMode = "auto";
	}
	// One clear "Reset graph": restore default type filters, return to auto-LOD, AND
	// clear the drag anchors (un-pin + re-layout, handled inside Graph.resetGraph).
	// Confirm first since it discards the user's manual node placements.
	function resetGraph() {
		if (typeof confirm === "function" && !confirm("Reset the graph? This clears pinned node positions and restores the default (auto) zoom view.")) {
			return;
		}
		enabledTypes = defaultVisibleTypes(registry);
		filterMode = "auto";
		graphRef?.resetGraph();
	}

	// ------------------------------------------------------------ layout
	// Radial (vault-centred, domain sectors) is the default; Force and Gource
	// are toggles. The choice is the account's view preference
	// `graph.layoutKind` (account-wide: one choice across vaults), read
	// synchronously from the prefs store so the server render already
	// highlights the right layout. Radial is stored as no row. A shared
	// Gource link (`?view=gource…`) opens Gource without changing the pref.
	// svelte-ignore state_referenced_locally
	let viewKind = $state<ViewKind>(wantsGource(page.url.searchParams) ? "gource" : parseViewKind(prefs.get("graph.layoutKind")));
	function setViewKind(next: ViewKind) {
		viewKind = next;
		// The sphere has its own click view; the flat ego view never sits over it (decision-gource-sphere).
		if (next === "gource") egoTrail = [];
		if (next === "radial") prefs.remove("graph.layoutKind");
		else prefs.set("graph.layoutKind", next);
		if (next !== "gource") clearShareParams();
	}
	/** The Graph component's layout (Gource draws its own scene on the radial layout). */
	const layoutKind = $derived(viewKind === "force" ? "force" : "radial");
	/** Reduced motion: Gource falls back to the static radial view. */
	let reducedMotion = $state(false);
	onMount(() => {
		const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
		reducedMotion = mq.matches;
		const on = () => (reducedMotion = mq.matches);
		mq.addEventListener("change", on);
		return () => mq.removeEventListener("change", on);
	});
	/** The sphere needs WebGL; without it (or with reduced motion) Gource shows the static radial view. */
	let webgl = $state(true);
	onMount(() => (webgl = hasWebGL()));
	const showGource = $derived(viewKind === "gource" && !reducedMotion && webgl);
	/** The sphere's click view (decision-gource-sphere): it turns to face this concept and lights its links as arcs. */
	let sphereFocus = $state<string | null>(null);
	function focusSphere(id: string) {
		if (!shownIndex.has(id)) return;
		sphereFocus = id;
		void select(id);
	}
	// svelte-ignore state_referenced_locally
	let gourceInitial = $state<GourceShare>(parseShare(page.url.searchParams));
	const gourceHistory = $derived.by(() => {
		const id = vault.id;
		return taskFeedSource((since, signal) => api.taskEvents(id, { since, limit: 500 }));
	});
	/** Keep the URL in step with the scene so the address bar is always shareable. */
	function onGourceShare(s: GourceShare) {
		const url = new URL(location.href);
		for (const k of ["view", "mode", "from", "to", "t", "speed", "follow"]) url.searchParams.delete(k);
		const q = new URLSearchParams(shareQuery(s));
		for (const [k, v] of q) url.searchParams.set(k, v);
		replaceState(url, page.state);
	}
	function clearShareParams() {
		const url = new URL(location.href);
		if (!url.searchParams.has("view")) return;
		for (const k of ["view", "mode", "from", "to", "t", "speed", "follow"]) url.searchParams.delete(k);
		replaceState(url, page.state);
	}
	/** The Graph's radial layout (null in Force), for the panel's path to the vault. */
	let graphLayout = $state.raw<RadialLayout | null>(null);
	/** The graph payload `graphLayout` was built from (a refresh replaces `graph` before the Graph re-lays out). */
	let graphLayoutFor = $state.raw<GraphPayload | null>(null);
	/** Only while the graph is mounted: deleting the last concept unmounts it (no onlayout(null) arrives). */
	const radialLayout = $derived(graph.nodes.length > 0 ? graphLayout : null);

	// ------------------------------------------------------------ selection
	let graphRef = $state<ReturnType<typeof Graph>>();
	let selectedId = $state<string | null>(null);
	let focusId = $state<string | null>(null);
	let concept = $state<ApiConcept | null>(null);
	let conceptLoading = $state(false);
	let conceptError = $state<string | null>(null);

	// The panel reads the graph the view shows: a concept (or an edge to one)
	// hidden by the "not accessed" filter isn't listed.
	const selectedNode = $derived(selectedId ? (shownIndex.get(selectedId) ?? null) : null);
	/** Radial: the selection's path to the vault, domain first (null in Force / unplaced → []). */
	const vaultPath = $derived(vaultPathRows(radialLayout, graphLayoutFor, shownGraph, selectedId, nodeIndex));
	const selectedEdges = $derived({
		outgoing: selectedId ? shownGraph.edges.filter((e) => e.from === selectedId && shownIndex.has(e.to)) : [],
		incoming: selectedId ? shownGraph.edges.filter((e) => e.to === selectedId && shownIndex.has(e.from)) : [],
	});

	// The selected task's inherited decisions (SPEC.md "Decision flow"); best-effort.
	let decisions = $state<TaskDecisionsResponse | null>(null);
	async function loadDecisions(id: string) {
		try {
			const loaded = await api.taskDecisions(vault.id, id);
			if (selectedId === id) decisions = loaded;
		} catch {
			if (selectedId === id) decisions = null;
		}
	}
	async function ackDecisions(id: string) {
		try {
			await api.ackDecisions(vault.id, id);
		} catch {
			/* reloading shows the truth */
		}
		await loadDecisions(id);
	}

	// ------------------------------------------------------------- ego view
	// Clicking a concept in any layout re-centres on it (SPEC-CLOUD "Ego
	// view"): neighbours on ring 1 by relation, the second hop on ring 2.
	// Clicking a neighbour walks on; the breadcrumb or Esc returns.
	let egoTrail = $state<string[]>([]);
	let egoHops = $state<Hops>(1);
	const egoCenter = $derived(egoTrail.length > 0 && shownIndex.has(egoTrail[egoTrail.length - 1]!) ? egoTrail[egoTrail.length - 1]! : null);
	const egoIdx = $derived(egoIndex(shownGraph.nodes, shownGraph.edges));
	function openEgo(id: string) {
		if (!shownIndex.has(id)) return;
		egoTrail = nextTrail(egoTrail, id);
		void select(id);
	}
	// Moving to another vault on the same route (a client-side link) keeps
	// this page component: everything that belongs to the old vault goes —
	// the ego walk, the selection and panel, and a shared replay's window
	// (Gource re-reads the new URL; it is keyed per vault, so it remounts).
	// svelte-ignore state_referenced_locally
	let shownVaultId = vault.id;
	$effect.pre(() => {
		const id = vault.id;
		if (id === shownVaultId) return;
		shownVaultId = id;
		egoTrail = [];
		sphereFocus = null;
		selectedId = null;
		concept = null;
		conceptError = null;
		gourceInitial = parseShare(page.url.searchParams);
		// The old vault's ?focus is not this vault's (the Graph is keyed per vault and remounts).
		initialFocus = null;
	});

	/** Leaving the sphere's click view: back out to the whole sphere, and drop ?focus like the ego view does. */
	function exitSphereFocus() {
		sphereFocus = null;
		if (new URL(location.href).searchParams.has("focus")) {
			const url = new URL(location.href);
			url.searchParams.delete("focus");
			replaceState(url, page.state);
		}
	}

	function exitEgo() {
		const last = egoCenter;
		egoTrail = [];
		// A reload shouldn't re-enter the ego view: drop ?focus from the address bar.
		if (new URL(location.href).searchParams.has("focus")) {
			const url = new URL(location.href);
			url.searchParams.delete("focus");
			replaceState(url, page.state);
		}
		// Back on the graph, focused and centred on the concept the walk ended
		// on. Next frame, once the key or click that closed the view has run its
		// course (the graph's own Escape clears focus).
		if (last) requestAnimationFrame(() => graphRef?.focusOn(last));
	}

	async function select(id: string) {
		selectedId = id;
		concept = null;
		decisions = null;
		conceptError = null;
		const node = nodeById(id);
		if (!node || node.pending) return;
		if (node.type === "task") void loadDecisions(id);
		conceptLoading = true;
		try {
			const loaded = await api.getConcept(vault.id, id);
			if (selectedId === id) concept = loaded;
		} catch (err) {
			if (selectedId === id) {
				conceptError = err instanceof ApiError ? err.message : "Failed to load concept.";
			}
		} finally {
			if (selectedId === id) conceptLoading = false;
		}
	}

	function navigate(id: string) {
		if (!nodeById(id)) return;
		// On the sphere a link turns it to face the concept; in the 2D ego view it keeps walking.
		if (showGource) return focusSphere(id);
		if (egoCenter) return openEgo(id);
		graphRef?.panTo(id);
		void select(id);
	}

	function closePanel() {
		selectedId = null;
		concept = null;
		decisions = null;
	}

	// `?focus=<id>` (the feature tree's "Open in graph"): open straight into
	// that concept's ego view, selected. The Graph underneath also focuses and
	// centres it (`initialFocusId`), for when the ego view is closed.
	// svelte-ignore state_referenced_locally
	let initialFocus = $state<string | null>(data.focus && nodeById(data.focus) ? data.focus : null);
	/** The e2e journey's "clicks are live" marker. */
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
		if (initialFocus) {
			// The sphere opens on its own click view; the 2D layouts on the ego view.
			if (viewKind === "gource" && !reducedMotion && hasWebGL()) focusSphere(initialFocus);
			else openEgo(initialFocus);
		}
	});

	// --------------------------------------------------------------- editor
	let editing = $state<"new" | "edit" | null>(null);

	async function saveConcept(body: UpsertConceptBody) {
		const saved = await api.upsertConcept(vault.id, body);
		editing = null;
		// Optimistic-ish: show the saved concept immediately, refresh in background.
		selectedId = saved.id;
		concept = saved;
		conceptError = null;
		await refresh();
		graphRef?.panTo(saved.id);
	}

	// --------------------------------------------------------------- delete
	let confirmingDelete = $state(false);
	let deleting = $state(false);
	let deleteError = $state<string | null>(null);

	async function deleteConcept() {
		if (!selectedId) return;
		deleting = true;
		deleteError = null;
		try {
			await api.deleteConcept(vault.id, selectedId);
			confirmingDelete = false;
			closePanel();
			await refresh();
		} catch (err) {
			deleteError = err instanceof ApiError ? err.message : "Failed to delete concept.";
		} finally {
			deleting = false;
		}
	}
</script>

<svelte:head><title>{vault.name} — Brainz</title></svelte:head>

<div class="workspace" data-hydrated={mounted ? "true" : "false"}>
	<div class="toolbar">
		<div class="left">
			<h1 class="visually-hidden">{vault.name}</h1>
		</div>

		<SearchBox search={(q, mode) => api.search(vault.id, q, mode)} onpick={navigate} colors={typeColors} />

		<div class="layout-toggle" role="group" aria-label="Graph layout" data-testid="layout-toggle">
			<button
				type="button"
				class="chip chip-layout"
				class:active={viewKind === "gource"}
				aria-pressed={viewKind === "gource"}
				onclick={() => setViewKind("gource")}
				title="Gource: the vault as a glowing tree that grows as concepts are created, with agents flying to what they touch. Live, or replay the history."
				data-testid="layout-gource"
			>Gource</button>
			<button
				type="button"
				class="chip chip-layout"
				class:active={viewKind === "radial"}
				aria-pressed={viewKind === "radial"}
				onclick={() => setViewKind("radial")}
				title="Radial: the vault at the centre, domains on ring 1, every concept on the ring for its distance from a domain"
			>Radial</button>
			<button
				type="button"
				class="chip chip-layout"
				class:active={viewKind === "force"}
				aria-pressed={viewKind === "force"}
				onclick={() => setViewKind("force")}
				title="Force: a force-directed layout clustered by link community"
			>Force</button>
		</div>

		<div class="filters" role="group" aria-label="Filter by type">
			<button
				type="button"
				class="chip chip-mode"
				class:active={filterMode === "auto"}
				onclick={enableAuto}
				aria-pressed={filterMode === "auto"}
				title={filterMode === "auto"
					? "Auto (semantic zoom): node types reveal as you zoom in. Toggle a type to switch to manual."
					: "Manual filtering. Click to return to auto — types reveal by zoom level."}
			>
				<span class="mode-dot" class:live={filterMode === "auto"}></span>{filterMode === "auto" ? "Auto zoom" : "Auto"}
			</button>
			{#each chipTypes as t (t)}
				<button
					type="button"
					class="chip"
					class:off={!isTypeShown(t)}
					class:lod={filterMode === "auto"}
					onclick={() => toggleType(t)}
					title={filterMode === "auto"
						? (isTypeShown(t) ? `${labelFor(t)} — shown at this zoom (click to filter manually)` : `${labelFor(t)} — hidden; zoom in to reveal, or click to filter manually`)
						: labelFor(t)}
				>
					<span class="dot" style="background:{colorForType(t, typeColors)}; color:{colorForType(t, typeColors)}"></span>{labelFor(t)}
				</button>
			{/each}
			<button
				type="button"
				class="chip chip-action"
				class:active={showOrphans}
				aria-pressed={showOrphans}
				onclick={toggleOrphans}
				title="Show only orphans: concepts linked to nothing else"
				data-testid="orphans-toggle"
			>
				Show orphans
			</button>
			<button
				type="button"
				class="chip chip-action"
				class:active={showDone}
				aria-pressed={showDone}
				onclick={toggleDone}
				title="Include done tasks (hidden by default)"
				data-testid="show-done-toggle"
			>
				Show done
			</button>
			<label class="chip chip-action not-accessed" title="Show only concepts not accessed in this many days">
				<span>Not accessed in</span>
				<select
					value={notAccessedDays === null ? "" : String(notAccessedDays)}
					onchange={(e) => (notAccessedDays = parseNotAccessedDays(e.currentTarget.value))}
					data-testid="not-accessed-filter"
				>
					<option value="">any time</option>
					{#each NOT_ACCESSED_DAY_OPTIONS as days (days)}
						<option value={String(days)}>{days} days</option>
					{/each}
				</select>
			</label>
			{#if !allEnabled}
				<button
					type="button"
					class="chip chip-action"
					onclick={showAllTypes}
					title="Render every concept type (switches to manual)"
				>
					Show all
				</button>
			{/if}
			<button
				type="button"
				class="chip chip-action"
				onclick={resetGraph}
				title="Restore the default (auto) zoom view and clear pinned node positions"
			>
				Reset graph
			</button>
		</div>

		<div class="right">
			{#if canEdit}
				<button type="button" class="btn btn-primary btn-sm" onclick={() => (editing = "new")}>
					+ New concept
				</button>
			{:else}
				<span class="badge role-viewer" title="You have read-only access to this vault">viewer</span>
			{/if}
		</div>
	</div>

	<div class="stage" class:with-panel={selectedNode !== null}>
		<div class="graph-area">
			{#if graph.nodes.length === 0}
				<div class="graph-empty">
					<div class="mark" aria-hidden="true"><Mark size={40} /></div>
					<h2>An empty brain</h2>
					<p class="muted">
						Create your first concept here, or point your orchestrator at this vault's MCP URL
						(see <a href="/v/{data.vaultRef}/settings">settings</a>) and let your agents fill it.
					</p>
					{#if canEdit}
						<button type="button" class="btn btn-primary" onclick={() => (editing = "new")}>
							+ New concept
						</button>
					{/if}
				</div>
			{:else if showGource}
				<!-- Client-only: the scene lays out and replays the whole vault, which
				     the Worker's server render shouldn't spend CPU on. Keyed per vault
				     so moving between vaults reloads the history. -->
				{#if mounted}
				{#key vault.id}
				<GourceScene
					graph={shownGraph}
					{registry}
					enabledTypes={showOrphans ? graphEnabledTypes : filterMode === "manual" ? enabledTypes : null}
					history={gourceHistory}
					vaultName={vault.name}
					iconUrl={vaultIconUrl}
					{selectedId}
					initial={gourceInitial}
					onselect={focusSphere}
					onsharechange={onGourceShare}
					onstale={() => void refresh()}
					knownIds={nodeIndex}
					focusId={sphereFocus}
					onunfocus={exitSphereFocus}
				/>
				{/key}
				{:else}
					<div class="gource-boot" data-testid="gource-scene" data-loaded="false"></div>
				{/if}
			{:else}
				<!-- Keyed per vault: a same-route vault switch starts a fresh graph (focus, zoom, LOD). -->
				{#key graphVaultId}
				<Graph
					bind:this={graphRef}
					graph={shownGraph}
					enabledTypes={graphEnabledTypes}
					{registry}
					vaultId={vault.id}
					filterMode={graphFilterMode}
					{focusId}
					{selectedId}
					layout={layoutKind}
					vaultName={vault.name}
					vaultIcon={vaultIconUrl}
					initialFocusId={initialFocus}
					onselect={openEgo}
					onlodchange={(types) => (lodVisibleTypes = types)}
					onlayout={(l) => {
						graphLayout = l;
						// The Graph lays out the (possibly "not accessed"-filtered) graph it was given.
						graphLayoutFor = shownGraph;
					}}
				/>
				{/key}
			{/if}

			{#if egoCenter && !showGource}
				<EgoView
					index={egoIdx}
					center={egoCenter}
					trail={egoTrail}
					hops={egoHops}
					{typeColors}
					vaultName={vault.name}
					onrecentre={openEgo}
					onexit={exitEgo}
					onhops={(h) => (egoHops = h)}
				/>
			{/if}

			{#if viewKind === "gource" && (reducedMotion || !webgl)}
				<p class="motion-note" role="status">
					{reducedMotion ? "Reduced motion is on, so Gource shows the static radial view." : "This browser has no WebGL, so Gource shows the static radial view."}
				</p>
			{/if}

			<div class="statsbar" class:hidden={showGource}>
				<span>{stats.concepts} concepts · {stats.edges} edges{pendingCount > 0 ? ` · ${pendingCount} pending` : ""}{radialLayout
						? ` · ${radialLayout.sectors.length} domain${radialLayout.sectors.length === 1 ? "" : "s"} · ${placedRingCount(radialLayout)} rings`
						: ""}{#if stats.orphans > 0}<span data-testid="orphan-count">{` · ${stats.orphans} ${stats.orphans === 1 ? "orphan" : "orphans"}`}</span>{/if}</span>
				{#if stats.embeddings === "unavailable"}
					<span class="badge" title="Embeddings are unavailable — search runs on the keyword index only.">keyword-only</span>
				{:else}
					<span class="badge" title="Hybrid search: keyword index + embeddings.">embeddings ready</span>
				{/if}
				{#if focusId}
					<button type="button" class="badge focus-chip" onclick={() => (focusId = null)}>
						Focused: {titleFor(focusId)} <Icon name="close" size={11} />
					</button>
				{/if}
			</div>

			<!-- SSR-visible concept inventory (screen readers + scripted checks). -->
			<ul class="visually-hidden" aria-label="Concepts in this vault">
				{#each graph.nodes.filter((n) => !n.pending) as n (n.id)}
					<li>{n.title}</li>
				{/each}
			</ul>
		</div>

		{#if selectedNode}
			<ConceptPanel
				node={selectedNode}
				{concept}
				loading={conceptLoading}
				error={conceptError}
				edges={selectedEdges}
				{vaultPath}
				{titleFor}
				colors={typeColors}
				readonly={!canEdit}
				{decisions}
				onackdecisions={canEdit ? () => void ackDecisions(selectedNode.id) : undefined}
				focused={focusId !== null && focusId === selectedId}
				onfocustoggle={() => (focusId = focusId === selectedId ? null : selectedId)}
				onnavigate={navigate}
				onedit={() => (editing = "edit")}
				ondelete={() => {
					deleteError = null;
					confirmingDelete = true;
				}}
				onclose={closePanel}
			/>
		{/if}
	</div>
</div>

{#if editing}
	<Modal title={editing === "new" ? "New concept" : `Edit ${concept?.title ?? ""}`} onclose={() => (editing = null)}>
		<ConceptEditor
			initial={editing === "edit" ? concept : null}
			types={registry}
			onsubmit={saveConcept}
			oncancel={() => (editing = null)}
		/>
	</Modal>
{/if}

{#if confirmingDelete && selectedNode}
	<Modal title="Delete concept" onclose={() => (confirmingDelete = false)}>
		<p>
			Delete <strong>{selectedNode.title}</strong>? Edges pointing at it will show as pending.
			This cannot be undone.
		</p>
		{#if deleteError}<p class="error-text" role="alert">{deleteError}</p>{/if}
		<div class="modal-buttons">
			<button type="button" class="btn btn-danger" onclick={deleteConcept} disabled={deleting}>
				{#if deleting}<span class="spinner"></span>{/if}
				Delete
			</button>
			<button type="button" class="btn" onclick={() => (confirmingDelete = false)} disabled={deleting}>
				Cancel
			</button>
		</div>
	</Modal>
{/if}

<style>
	.workspace {
		display: flex;
		flex-direction: column;
		height: 100%;
	}

	.toolbar {
		flex: none;
		display: flex;
		align-items: center;
		gap: 10px 12px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
		background: var(--bg-raised);
	}
	.left {
		display: contents;
	}
	.toolbar :global(.search) {
		flex: 0 1 300px;
	}
	h1 {
		font-size: 24px;
		margin: 0 10px 0 0;
		max-width: 26ch;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.right {
		margin-left: auto;
		flex: none;
	}

	/* Type chips wrap onto a second row on desktop, so none is clipped under
	   "+ New concept" (with the Gource toggle the row no longer fits at 1440). */
	.filters {
		flex: 1 1 0;
		min-width: 0;
		display: flex;
		gap: 4px;
		flex-wrap: wrap;
	}
	.chip {
		flex: none;
	}
	.chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font: 500 12px/1 var(--font-sans);
		padding: 6px 8px;
		border-radius: var(--radius);
		border: 1px solid var(--border);
		background: var(--bg-deep);
		color: var(--text);
		cursor: pointer;
		transition:
			border-color var(--dur) var(--ease),
			opacity var(--dur) var(--ease);
	}
	.chip .dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
	}
	/* Off: the label keeps full text contrast; the state shows as a hollow dot
	   and a bare chip (opacity would push the 12px label under 4.5:1). */
	.chip.off {
		color: var(--text-dim);
		background: transparent;
	}
	.chip.off .dot {
		background: transparent !important;
		box-shadow: inset 0 0 0 1.5px currentColor;
	}
	.chip:hover {
		border-color: var(--text);
	}
	.not-accessed select {
		font: inherit;
		text-transform: none;
		letter-spacing: 0;
		color: var(--text);
		background: transparent;
		border: none;
		padding: 0;
		cursor: pointer;
	}
	.chip-action {
		color: var(--text-dim);
		font-weight: 700;
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		background: transparent;
	}
	/* An on/off filter (Show orphans / Show done) while on: solid ink, like the layout switch. */
	.chip-action.active {
		border-color: var(--accent-strong);
		color: var(--on-accent);
		background: var(--accent-strong);
	}

	/* Radial / Force: a two-way switch; the current layout in solid ink. */
	.layout-toggle {
		flex: none;
		display: flex;
		gap: 4px;
	}
	.chip-layout {
		font-weight: 700;
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
	}
	.chip-layout.active {
		border-color: var(--accent-strong);
		color: var(--on-accent);
		background: var(--accent-strong);
	}

	/* Auto/LOD mode indicator — reads as a live toggle when active. */
	.chip-mode {
		font-weight: 700;
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
	}
	.chip-mode.active {
		border-color: var(--text);
		color: var(--on-accent);
		background: var(--accent-strong);
	}
	.chip-mode .mode-dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--text-dim);
	}
	.chip-mode .mode-dot.live {
		background: var(--shell);
	}
	/* In auto mode a chip that's off is LOD-hidden (revealed by zoom), not a manual
	   filter: a dashed border on top of the hollow dot says it's zoom-gated. */
	.chip.lod.off {
		border-style: dashed;
	}

	.stage {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: 1fr;
	}
	.stage.with-panel {
		grid-template-columns: 1fr minmax(300px, 380px);
	}

	.graph-area {
		position: relative;
		min-width: 0;
		overflow: hidden;
	}

	.graph-empty {
		height: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		text-align: center;
		padding: 24px;
	}
	.graph-empty .mark {
		display: flex;
		justify-content: center;
		margin-bottom: 8px;
	}
	.graph-empty h2 {
		font-size: 30px;
		margin-top: 8px;
	}
	.graph-empty p {
		max-width: 420px;
	}

	.statsbar {
		position: absolute;
		left: 14px;
		bottom: 12px;
		display: flex;
		align-items: center;
		gap: 8px;
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		font-variant-numeric: tabular-nums;
		color: var(--text-dim);
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 6px 10px;
		pointer-events: auto;
	}
	.gource-boot {
		position: absolute;
		inset: 0;
		background: #070707;
	}
	.statsbar.hidden {
		display: none;
	}
	.focus-chip {
		cursor: pointer;
	}
	.motion-note {
		position: absolute;
		left: 14px;
		top: 12px;
		margin: 0;
		font: 500 11px/1.3 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-dim);
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 6px 10px;
	}

	.modal-buttons {
		display: flex;
		gap: 10px;
	}

	@media (max-width: 640px) {
		.toolbar {
			flex-wrap: wrap;
		}
		.toolbar :global(.search) {
			flex: 1 1 auto;
			max-width: none;
		}
		/* Phone: one row that scrolls sideways (wrapping would stack four rows). */
		.filters {
			order: 3;
			flex: 1 0 100%;
			flex-wrap: nowrap;
			overflow-x: auto;
			scrollbar-width: none;
			mask-image: linear-gradient(90deg, #000 calc(100% - 24px), transparent);
			padding-right: 24px;
		}
	}
	@media (max-width: 860px) {
		.stage.with-panel {
			grid-template-columns: 1fr;
			grid-template-rows: 1fr minmax(220px, 45%);
		}
	}
</style>
