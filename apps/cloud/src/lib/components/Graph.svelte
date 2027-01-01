<script lang="ts">
	// Force-directed graph — a Svelte port of packages/web/frontend/main.ts.
	// The simulation + SVG management stays imperative (d3-force mutates node
	// objects every tick); Svelte owns the chrome around it.
	//
	// Two layouts, picked by vault size (see SPEC-CLOUD "Graph workspace"):
	//  - flat  (<= FLAT_MAX_NODES concepts): one force simulation over the
	//    type-filtered nodes, clustered by type — the original view.
	//  - tree  (larger vaults): concepts are grouped into clusters (their
	//    `part_of` root); only the cluster discs are simulated, each cluster lays
	//    its members out locally (once, cached) and draws as one bubble until it
	//    is big enough on screen and near the viewport centre to expand, within a
	//    hard budget of rendered nodes.
	// Both share the LOD pass (what is rendered, at what detail), the DOM pools
	// and the edge bundling ("ziptie"), which is computed once per settled
	// layout / render-set change and never per frame.
	import {
		forceCenter,
		forceCollide,
		forceLink,
		forceManyBody,
		forceSimulation,
		forceX,
		forceY,
		type Simulation,
		type SimulationLinkDatum,
		type SimulationNodeDatum,
	} from "d3-force";
	import type { ConceptTypeEntry, Edge, GraphNode, GraphPayload } from "@brainz/contracts";
	import { packInputs, transferables, unpackResult } from "#lib/bundle-wire.ts";
	import { EdgeLayer, type EdgeStroke, type SlotItem } from "#lib/edge-gl.ts";
	import { VGroup, VPath } from "#lib/virtual-edge.ts";
	import { memberLayout, type MemberLayoutInput, type MemberLayoutJob, type MemberLayoutReply, type StructureJob, type StructureReply, type BundleJob, type BundleReply } from "#lib/member-layout.ts";
	import { usePrefs } from "#lib/prefs.ts";
	import { untrack } from "svelte";
	import {
		adjacency,
		filterGraph,
		focusRevealSet,
		isDimmed,
		isEdgeDimmed,
		neighborhood,
	} from "@brainz/engine/graph-view";
	import {
		ALL_TYPES,
		RELATION_COLORS,
		colorForRelation,
		colorForType,
		typeColorsFromRegistry,
	} from "#lib/graph-data.ts";
	import {
		anchorStorageKey,
		applyAnchors,
		clearAnchorsFromNodes,
		deserializeAnchors,
		radiusForTypeDegree,
		registryView,
		roundAnchors,
		serializeAnchors,
		setAnchor,
		typesVisibleAtZoom,
		type AnchorMap,
		type FilterMode,
		type TypeRegistryView,
	} from "#lib/graph-view.ts";
	import {
		DEFAULT_NODE_BUDGET,
		FLAT_MAX_NODES,
		MIN_AUTO_MEMBERS,
		MIN_AUTO_SHARE,
		MOUNT_PER_PASS,
		TREE_LOD_BOOST,
		FLAT_LOD_BOOST,
		allocateBudget,
		bubbleRadius,
		buildClusters,
		clusterFootprint,
		clusterLinks,
		expandScaleFor,
		expansionCandidates,
		parseExpandPolicy,
		fullDetailIds,
		labelCollideRadius,
		spiralSeed,
		truncateLabel,
		type ClusterGeom,
		type ClusterIndex,
		type ExpandPolicy,
	} from "#lib/graph-lod.ts";
	import { buildBackbone, bundleEdges, straightPath, type Backbone, type BundleEnd, type BundleInput, type BundleResult } from "#lib/graph-bundle.ts";
	import {
		crossControl,
		curvePath,
		isTreeEdge,
		pathToVault,
		radialLayout,
		trimPath,
		sectorPath,
		treeControl,
		buildWedges,
		RADIAL_LOD_AT_FIT,
		RADIAL_MIN_AUTO_K,
		ROOT_SKELETON_MAX,
		WEDGE_MAX,
		RADIAL_EXPAND_PX,
		radialCentreScale,
		RADIAL_COLLAPSE_PX,
		RING1_MIN_PX,
		VAULT_ID,
		type LayoutKind,
		type RadialLayout,
	} from "#lib/graph-radial.ts";

	interface SimNode extends SimulationNodeDatum {
		id: string;
		data: GraphNode;
		r: number;
		/** collision radius (circle + label) */
		cr: number;
	}
	type SimLink = SimulationLinkDatum<SimNode> & { relation: string };
	/** A cluster disc in the tree layout's top-level simulation. */
	interface Unit extends SimulationNodeDatum {
		id: string;
		R: number;
		size: number;
		/** Radial wedges: the collapsed bubble's radius (fits between its neighbours). */
		br?: number;
		/** Radial wedges: the owning sector's colour. */
		color?: string;
	}
	type UnitLink = SimulationLinkDatum<Unit> & { weight: number };
	type P = { x: number; y: number };

	let {
		graph,
		enabledTypes,
		vaultId,
		registry = [],
		filterMode = "manual",
		focusId = null,
		selectedId = null,
		initialFocusId = null,
		nodeBudget = DEFAULT_NODE_BUDGET,
		flatMaxNodes = FLAT_MAX_NODES,
		bundling = true,
		layout = "force",
		vaultName = "Vault",
		vaultIcon = null,
		onselect,
		onlodchange,
		onlayout,
	}: {
		graph: GraphPayload;
		enabledTypes: string[];
		vaultId: string;
		/** The vault's concept-type registry — drives palette colors, semantic-zoom
		 * LOD tiers, and node sizing from per-type WEIGHTS. Empty → built-in defaults. */
		registry?: readonly ConceptTypeEntry[];
		/** "auto" = LOD drives visible types from the zoom scale; "manual" = the
		 * `enabledTypes` chips do. Defaults to manual so nothing regresses if unset. */
		filterMode?: FilterMode;
		focusId?: string | null;
		selectedId?: string | null;
		/** Read once at mount: open with this concept sticky-focused (its 1-hop
		 * neighbours revealed across the type filter) and centred instead of
		 * fitting the whole graph. Unknown ids are ignored. */
		initialFocusId?: string | null;
		/** Hard cap on individually rendered nodes in the clustered layout. */
		nodeBudget?: number;
		/** Vaults with more concepts than this use the clustered layout (bench override). */
		flatMaxNodes?: number;
		/** Route edges as bundles ("ziptie"); false = plain straight edges. */
		bundling?: boolean;
		/** "radial" = vault-centred rings with domain sectors; "force" = the force layout. */
		layout?: LayoutKind;
		/** The radial view's centre label. */
		vaultName?: string;
		/** The project's favicon for the radial centre; null (or a failed load) shows the vault name alone. */
		vaultIcon?: string | null;
		onselect: (id: string) => void;
		/** Fired (auto mode only) when the zoom-driven visible-type set changes, so
		 * the parent can reflect which types the LOD is currently showing. */
		onlodchange?: (types: string[]) => void;
		/** Fired after each re-index with the radial layout (null in the force layout),
		 * so the parent can list the selection's path to the vault. */
		onlayout?: (layout: RadialLayout | null) => void;
	} = $props();
	/** View preferences (expand policy, anchors): the account's, or local on the public viewer. */
	const prefs = usePrefs();

	// Registry-derived views: `regView` feeds weight-based LOD ranks + node sizing;
	// `colors` maps type key → hex (custom types included). Recomputed only when the
	// registry prop changes. Empty registry → built-in defaults (backward compatible).
	const regView = $derived<TypeRegistryView | null>(
		registry.length > 0 ? registryView(registry as ConceptTypeEntry[]) : null,
	);
	const colors = $derived(typeColorsFromRegistry(registry as ConceptTypeEntry[]));
	/** Type keys the LOD/order logic should iterate (registry order, else palette). */
	const orderedTypes = $derived<readonly string[]>(regView ? [...regView.order, "pending"] : ALL_TYPES);

	const SVG_NS = "http://www.w3.org/2000/svg";
	/** Labels drawn in full for at most this many nodes (nearest the centre). */
	const LABEL_BUDGET = 160;
	/** Edge elements cap (nearest the centre / touching the selection win). */
	const EDGE_BUDGET = 1500;
	/** Radial edges are long chords across the disc (raster-heavy): a tighter cap. */
	const RADIAL_EDGE_BUDGET = 700;
	/** A ring guide bigger than this on screen (px radius) draws solid: thousands of tiny dashes rasterise slowly. */
	const RING_DASH_MAX_PX = 2500;
	/** Render sets with at most this many individual nodes are bundled whole. */
	const WHOLE_BUNDLE_NODES = 120;
	/** An aggregated edge draws at most this many parallel strands. */
	const MAX_STRANDS = 5;
	// Keep off-screen nodes just outside the frame mounted so panning doesn't
	// pop them in at the very edge.
	const CULL_MARGIN = 60;
	/** Minimum ms between LOD passes while panning/zooming/ticking. */
	const LOD_THROTTLE_MS = 100;
	/** Units a hidden fresh map mounts per frame (see mountAllowed). */
	const MOUNT_FRESH_BUDGET = 180;
	/**
	 * Clustered layout: at most this many elements removed per LOD pass, the rest next
	 * frame (a far jump swaps the overview's bubbles and edges for a cluster's nodes:
	 * removing them all at once, and the style recalc after it, was a 60-150ms task).
	 */
	const REMOVE_PER_PASS = 100;
	/** During a view animation, at most one LOD pass per this many ms (see scheduleLod). */
	const LOD_ANIM_MS = 150;
	/** In a zoom's motion, the screen-px units are rewritten only past this drift (see applyView). */
	const MOTION_UNITS_DRIFT = Math.log(16);
	/** Units a pass on a shown map mounts (less than a hidden fresh mount: a jump spreads its mount over more frames). */
	const MOUNT_SHOWN_BUDGET = 90;
	/** Node labels mounted per frame on a shown map (see makeNodeEl). */
	const LABELS_PER_FRAME = 24;
	/** The longest a render waits for the worker's layout structure (see awaitStructure). */
	const STRUCTURE_WAIT_MS = 3000;
	/** The longest a bundle waits for the worker before it is routed here (see bundleLost). */
	const BUNDLE_WAIT_MS = 2000;
	/** Routes a hidden fresh map applies per frame (see drainRoutes). */
	const ROUTES_PER_FRAME = 150;
	/** A big force map's settle runs this long per frame (see buildTree). */
	const SETTLE_SLICE_MS = 6;
	/** LOD passes while dragging the canvas: at most one per this many ms. */
	const LOD_PAN_MS = 250;
	/** A wheel zoom counts as one gesture while its events come less than this apart. */
	const WHEEL_SETTLE_MS = 140;
	/** Time budget per LOD pass for computing new cluster layouts. */
	const LOCAL_MS_PER_PASS = 10;
	/** Queued layouts landing within this long re-route their off-screen edge ends together (see movedLater). */
	const MOVED_COALESCE_MS = 400;
	/** The view still busy (a glide, a mount, routes landing): look again this much later. */
	const MOVED_RETRY_MS = 150;

	let svg: SVGSVGElement;
	let tooltip = $state({ text: "", x: 0, y: 0, visible: false });
	/** relations on screen → strand colour (the edge legend) */
	let legend = $state<Array<{ rel: string; color: string }>>([]);
	let empty = $state(false);

	// ------------------------------------------------------------ graph state
	let mode: "flat" | "tree" = "flat";
	let nodeById = new Map<string, GraphNode>();
	let adj = new Map<string, Set<string>>();
	let index: ClusterIndex = { clusters: new Map(), clusterOf: new Map() };
	let nodeR = new Map<string, number>(); // circle radius
	let nodeCR = new Map<string, number>(); // collision radius (circle + label)
	/** Concepts that pass the type filter / focus / reveal right now (may render individually). */
	let eligible = new Set<string>();
	let eligibleEdges: Edge[] = [];
	/** Concepts a cluster bubble counts: like `eligible`, but in auto mode every
	 * type counts (zooming in reveals them), so bubbles show their real size. */
	let clusterable = new Set<string>();
	let clusterableEdges: Edge[] = [];
	/** cluster id → clusterable member count */
	let clusterCount = new Map<string, number>();
	/** clusters with at least one eligible (type-visible) member */
	let hasEligible = new Set<string>();
	let builtFor: { graph: GraphPayload | null; registry: readonly ConceptTypeEntry[] | null; layout: LayoutKind | null } = {
		graph: null,
		registry: null,
		layout: null,
	};

	// radial layout (positions are fixed: no simulation)
	let radial = false;
	let rl: RadialLayout | null = null;
	/** Ids on the selection's path to the vault (radial only). */
	let pathIds: string[] = [];
	/** The part of the path the graph mounts (trimPath): the domain + the concepts nearest the selection. */
	let pathShown: string[] = [];
	/** The collapsed middle of a long path ("… N hops"), drawn as a dashed pink jump. */
	let pathGap: { from: string; to: string; skipped: number } | null = null;
	/** `a|b` keys of the shown path's consecutive hops (both directions). */
	let pathHops = new Set<string>();
	let pathGapEl: SVGGElement | null = null;
	let pathGapKey = "";
	/** Radial clustered view: ring-1 roots folded into wedges (too many for a skeleton). */
	let rootsGrouped = false;
	/** Smallest zoom the wheel allows (the radial fit of a big vault goes below the force layout's 0.12). */
	let minK = 0.12;
	/** The radial fit's zoom (radial auto LOD is relative to it). */
	let fitK = 1;

	// flat layout
	const simNodes = new Map<string, SimNode>(); // positions survive re-renders
	let sim: Simulation<SimNode, SimLink> | null = null;
	let simNodeList: SimNode[] = [];

	// tree layout
	let units = new Map<string, Unit>();
	let topSim: Simulation<Unit, UnitLink> | null = null;
	/** cluster id → member id → position relative to the cluster centre (lazy, cached). */
	const local = new Map<string, Map<string, P>>();
	/** The force layout's cluster discs, kept while Radial is showing (its `units` are wedges). */
	let forceUnits = new Map<string, Unit>();
	/** The force map is settling in slices (hidden); a new build supersedes the old one's token. */
	let treeSettling = false;
	/** The current force units finished settling (false while a sliced settle is under way). */
	let unitsSettled = true;
	/** The next draw of a fresh force map defers its bundling one frame (see draw()). */
	let firstBundle = false;
	/**
	 * A fresh map mounts hidden over several frames (decision-graph-60fps: one frame of
	 * ~1.7k new SVG objects was 70ms of text layout on a 4-core box). Each pass creates
	 * at most MOUNT_FRESH_BUDGET units (a node 4, a bubble 3, an edge 1); the rest mount
	 * in the next frame's pass, and the bundle and reveal wait until all are in.
	 */
	let mountBudget = Infinity;
	/** A rebuilt clustered map is mounting hidden (see renderGraph). */
	let freshMount = false;
	let mountIncomplete = false;
	/** The draw that bundles a fresh map's first edges asks the worker (see draw()). */
	let bundleViaWorker = false;
	/** A bundle that must be routed here (the worker's reply was lost: see bundleLost). */
	let bundleHere = false;
	let bundlePending: { token: string; whole: boolean; cacheKey: string; t0: number } | null = null;
	let bundleTimer: ReturnType<typeof setTimeout> | null = null;
	type EdgeEntry = { el: EdgeEl; label: SVGTextElement | null; edge: RenderEdge };
	/**
	 * Edge routes over the frame's budget, waiting (latest per edge wins). Every changed
	 * path is a layout of its geometry: ~1000 at once was 100ms on a 4-core box, so at
	 * most ROUTES_PER_FRAME change per frame and the rest follow (decision-graph-60fps).
	 */
	let routeQueue = new Map<EdgeEntry, [string | undefined, P | undefined]>();
	let routeBudget = ROUTES_PER_FRAME;
	let routeRaf = 0;
	function drainRoutes(): void {
		routeRaf = 0;
		routeBudget = ROUTES_PER_FRAME;
		const batch = [...routeQueue];
		routeQueue = new Map();
		for (const [entry, [d, m]] of batch) applyRoute(entry, d, m);
		if (routeQueue.size) {
			svg.dataset["settled"] = "0";
			routeRaf = requestAnimationFrame(drainRoutes);
			return;
		}
		// Mid-glide or mid-mount the current edges' bundle is still owed: keep the old ones until it is in.
		if (!bundleDirty && !bundlePending) dropRetired();
		// A hidden fresh map is all in once its routes are: show it.
		if (freshMount && !firstBundle && !mountIncomplete) {
			freshMount = false;
			reveal();
		}
		svg.dataset["settled"] = settledNow(layoutHot()) ? "1" : "0";
	}
	/** A view animation (a jump, a centring: see animateView) is under way. */
	let animating = false;
	/** A bundle draw() put off (see bundleDeferred) is still owed: the map isn't settled until it is in. */
	let bundleWaiting = false;
	/**
	 * Settled (`data-settled`, which the e2e and the bench wait on): the layout is at
	 * rest and nothing is still coming in over frames (structure, elements, a bundle, routes).
	 */
	function settledNow(hot: boolean): boolean {
		return !hot && !structureWaiting && !freshMount && !mountIncomplete && !bundlePending && routeQueue.size === 0 && labelQueue.length === 0 && !edgeSyncPending && movedTimer === null && !animating && !(bundleWaiting && bundleDirty);
	}
	/** Can reconcile create an element of this weight this pass? (Spends the budget.) */
	/** Per LOD pass, elements it may still remove (see REMOVE_PER_PASS). */
	let removeBudget = Infinity;
	function removeAllowed(): boolean {
		if (removeBudget <= 0) {
			mountIncomplete = true;
			return false;
		}
		removeBudget--;
		return true;
	}
	function mountAllowed(weight: number): boolean {
		if (mountBudget < weight) {
			mountIncomplete = true;
			return false;
		}
		mountBudget -= weight;
		return true;
	}
	let revealTimer: ReturnType<typeof setTimeout> | null = null;
	function reveal(): void {
		if (revealTimer) clearTimeout(revealTimer);
		revealTimer = null;
		viewport?.style.removeProperty("visibility");
		// A pan asked for while the layout was on its way (see panTo).
		if (pendingCenter !== null && !structureWaiting && !treeSettling && fitted) consumeCenter();
	}
	/** Per graph: the radial layout and its wedges, and the force layout's clusters (a layout switch reuses them). */
	let radialMemo: { graph: GraphPayload; rl: RadialLayout; wedges: { skeleton: number; w: ReturnType<typeof buildWedges> } | null } | null = null;
	let clusterMemo: { graph: GraphPayload; index: ReturnType<typeof buildClusters> } | null = null;
	let settleToken = 0;
	let fitted = false;

	let viewport: SVGGElement;
	/** Radial backdrop: sector tints, ring guides, spokes, sector labels and the vault tile. */
	let backG: SVGGElement;
	let hullsG: SVGGElement;
	let edgesG: SVGGElement;
	let tiesG: SVGGElement;
	/** link-count labels on the backbone trunks (rebuilt with the bundles) */
	let trunkLabels: SVGTextElement[] = [];
	let nodesG: SVGGElement;
	let labelsG: SVGGElement;
	const view = { x: 0, y: 0, k: 1 };

	let hovered: string | null = null; // survives LOD passes so re-mounted nodes re-highlight
	// Sticky click-focus (distinct from transient hover): clicking a node dims all
	// non-neighbors and reveals its 1-hop neighbors across the type filter. Cleared
	// by clicking empty canvas, Escape, clicking the focused node again, or Reset.
	// `focusReveal` caches the reveal set so LOD/dim passes don't recompute it.
	// svelte-ignore state_referenced_locally
	const startFocus = initialFocusId && graph.nodes.some((n) => n.id === initialFocusId) ? initialFocusId : null;
	let focused = $state<string | null>(startFocus);
	// svelte-ignore state_referenced_locally
	let focusReveal = focusRevealSet(startFocus, graph.edges);
	/** Centre on this node in place of the first fit (consumed once). */
	let pendingCenter: string | null = startFocus;
	/**
	 * The node to keep centred while the canvas changes size (the parent
	 * opening its concept panel right after mount or after a search, a window
	 * resize) — until the user pans, zooms or clicks. Set by every explicit
	 * navigation (`panTo`: the initial `?focus=`, search, panel links, save), so
	 * the latest one wins: an older target never pulls the view back.
	 */
	let centerHold: string | null = null;
	/** If a centre is pending, pan to it (in place of the first fit). */
	function consumeCenter(): boolean {
		const id = pendingCenter;
		if (id === null) return false;
		pendingCenter = null;
		if (!posOf(id)) return false;
		panTo(id);
		return true;
	}

	// ------------------------------------------------------------ render state
	/** An edge endpoint: a rendered node, a cluster bubble, or a "ghost" — a
	 * concept with a known position whose element isn't mounted (off-screen). */
	type EndRef = { kind: "node" | "ghost" | "bubble"; id: string };
	interface RenderEdge {
		key: string;
		a: EndRef;
		b: EndRef;
		weight: number;
		/** relation for a single concept→concept edge; null when aggregated */
		relation: string | null;
		/** strand colour key: the relation, or an aggregate's most common one */
		rel: string;
		from: string;
		to: string;
	}
	interface Bubble {
		x: number;
		y: number;
		r: number;
		count: number;
		residual: boolean;
	}
	let rNodes = new Set<string>();
	let fullIds = new Set<string>();
	let rBubbles = new Map<string, Bubble>();
	let rHulls = new Map<string, number>(); // expanded cluster id → residual count
	let rEdges = new Map<string, RenderEdge>();
	/** members folded into a partially-expanded cluster's "+N" bubble */
	let residualOf = new Set<string>();
	let expanded = new Set<string>();
	/** clusters the user opened (click) → the zoom they were opened at */
	const manualOpen = new Map<string, number>();
	/** Expand all / Collapse all / auto (size-driven), remembered per vault. */
	let expandPolicy = $state<ExpandPolicy>("auto");
	/** Reactive mirror of `mode === "tree"` (the expand control only shows then). */
	let clustered = $state(false);
	/** Reactive mirror of `radial` (the caption and the radial edge legend). */
	let radialView = $state(false);
	let policyFor = "";
	function loadExpandPolicy(): void {
		if (policyFor === vaultId) return;
		policyFor = vaultId;
		expandPolicy = parseExpandPolicy(prefs.get("graph.expandPolicy", vaultId));
	}
	/**
	 * Set the cluster expansion policy (exported for parents/tests): "all" opens
	 * every on-screen cluster within the node budget, "none" keeps them all
	 * collapsed (click still opens one), "auto" lets on-screen size decide.
	 */
	export function setExpandPolicy(next: ExpandPolicy): void {
		expandPolicy = next;
		policyFor = vaultId;
		if (next !== "none") manualOpen.clear();
		if (next === "auto") prefs.remove("graph.expandPolicy", vaultId);
		else prefs.set("graph.expandPolicy", next, vaultId);
		if (mode === "tree") scheduleLod();
	}
	/** The control's buttons: clicking the active one returns to auto. */
	const togglePolicy = (p: ExpandPolicy): void => setExpandPolicy(expandPolicy === p ? "auto" : p);

	const nodeEls = new Map<string, SVGGElement>();
	const bubbleEls = new Map<string, SVGGElement>();
	const hullEls = new Map<string, SVGGElement>();
	/** An edge as drawn: an SVG path, or (Force with the GPU layer) a virtual one the layer draws. */
	type EdgeEl = SVGPathElement | VPath;
	const edgeEls = new Map<string, { el: EdgeEl; label: SVGTextElement | null; edge: RenderEdge }>();
	/**
	 * Force's edges when the GPU layer draws them: no SVG elements (stage 5). As unpainted
	 * but hit-tested SVG paths, ~1k of them took part in every screen-unit restyle, route
	 * write and LOD reconcile (a far jump's long tasks right after a load); hover is a
	 * hit-test over the layer's segments instead.
	 */
	const vEdges = new VGroup(() => scheduleEdges(true));
	/** Edges are virtual (the GPU layer draws them, Force only). */
	function virtualEdges(): boolean {
		return edgeLayer !== null && !radial;
	}
	/** Raise an edge above the others (DOM order, or the layer's draw order). */
	function appendEdge(el: EdgeEl): void {
		if (el instanceof VPath) vEdges.append(el);
		else edgesG.append(el);
	}
	let bundleDirty = true;
	/** aggregated edges for the last render set (see lodPass) */
	let edgeCache: { sig: string; list: RenderEdge[] } = { sig: "", list: [] };
	/** bumped whenever positions change (ticks, drags, relayout) */
	let posVersion = 0;
	/** zoom scale the current bundles were routed at (lane gaps are screen px) */
	let bundleK = 1;
	/** overview backbone (super-group hubs + trunks) for the posVersion it was built at */
	let backbone: Backbone | null = null;
	let backboneVersion = -1;
	/** routes for the whole render set (overview-sized sets; see draw) */
	let bundleCache: { key: string; res: BundleResult } | null = null;
	let dragging = false;

	// -------------------------------------------------------- semantic zoom LOD
	// In auto mode the visible-type set is DERIVED from the current zoom scale via
	// typesVisibleAtZoom (furthest out = domains only; zoom in unfolds lower-signal
	// tiers). `lodTypes` caches the last-emitted auto set for hysteresis (so a wiggle
	// at a tier boundary doesn't flicker) and to detect when a zoom crosses a tier
	// (which needs a re-render to add/remove nodes from the sim). In manual mode the
	// `enabledTypes` prop drives everything and LOD is dormant.
	let lodTypes = new Set<string>();
	/** The type set the sim/render should filter by right now. */
	function effectiveTypeSet(): Set<string> {
		return filterMode === "auto" ? lodTypes : new Set(enabledTypes);
	}
	/**
	 * Recompute the auto LOD set for the current zoom (with hysteresis off the last
	 * set). Returns true if the visible-type set CHANGED (a tier was crossed) — the
	 * caller re-renders only then, so plain panning/zooming within a tier is free.
	 * No-op (returns false) outside auto mode.
	 */
	function recomputeLod(): boolean {
		if (filterMode !== "auto") return false;
		// Read the zoom boosted (most in the cluster map, which fits far smaller)
		// so the fitted overview already shows domains + features/specs, and the
		// rest reveal while clusters open — not only once zoomed far in.
		// Radial reads the zoom relative to the fitted disc (its fit scale
		// shrinks with the vault, its geometry doesn't).
		const lodScale = radial ? (view.k / fitK) * RADIAL_LOD_AT_FIT : view.k * (mode === "tree" ? TREE_LOD_BOOST : FLAT_LOD_BOOST);
		const next = typesVisibleAtZoom(lodScale, {
			prev: lodTypes,
			view: regView,
			types: orderedTypes,
		});
		const changed = next.size !== lodTypes.size || [...next].some((t) => !lodTypes.has(t));
		if (!changed) return false;
		lodTypes = next;
		onlodchange?.([...next]);
		return true;
	}

	// ------------------------------------------------------------ drag anchors
	// User-dropped nodes are pinned (fx/fy kept) and their position persisted per
	// vault as an account view preference (see #lib/prefs), restored on mount so
	// the layout survives reloads. A map too big for a preference stays in this
	// browser's localStorage instead. Cluster discs anchor under their `@c:` unit
	// id (never a concept slug).
	let anchors: AnchorMap = {};
	function loadAnchors(): AnchorMap {
		const stored = prefs.get("graph.anchors", vaultId);
		if (stored) return { ...stored };
		if (typeof localStorage === "undefined") return {};
		try {
			return deserializeAnchors(localStorage.getItem(anchorStorageKey(vaultId)));
		} catch {
			return {};
		}
	}
	function saveAnchors(): void {
		const rounded = roundAnchors(anchors);
		const empty = Object.keys(rounded).length === 0;
		const inPrefs = !empty && prefs.set("graph.anchors", rounded, vaultId);
		if (!inPrefs) prefs.remove("graph.anchors", vaultId);
		if (typeof localStorage === "undefined") return;
		try {
			if (inPrefs || empty) localStorage.removeItem(anchorStorageKey(vaultId));
			else localStorage.setItem(anchorStorageKey(vaultId), serializeAnchors(rounded));
		} catch {
			/* storage full/disabled — in-memory anchors still hold for this session */
		}
	}

	// Settled cluster positions are cached per vault so a reload re-opens on the
	// same map with a short, gentle settle instead of a full relayout.
	const layoutKey = (): string => `brainz:graph-layout:${vaultId}`;
	function loadLayout(): Record<string, [number, number]> {
		if (typeof localStorage === "undefined") return {};
		try {
			const raw = JSON.parse(localStorage.getItem(layoutKey()) ?? "{}");
			return raw && typeof raw === "object" && raw.units && typeof raw.units === "object" ? raw.units : {};
		} catch {
			return {};
		}
	}
	function saveLayout(): void {
		if (typeof localStorage === "undefined") return;
		const out: Record<string, [number, number]> = {};
		for (const u of units.values()) out[u.id] = [Math.round(u.x ?? 0), Math.round(u.y ?? 0)];
		try {
			localStorage.setItem(layoutKey(), JSON.stringify({ units: out }));
		} catch {
			/* ignore storage errors */
		}
	}

	/**
	 * The canvas size, kept by the ResizeObserver in onMount: reading svg.clientWidth
	 * forces a synchronous layout of the whole SVG, which on a layout switch was the old
	 * layout's ~1.7k objects (decision-graph-60fps). Measured only before the first observation.
	 */
	let size = { w: 0, h: 0 };
	const svgW = (): number => size.w || svg.clientWidth || 900;
	const svgH = (): number => size.h || svg.clientHeight || 600;

	// ------------------------------------------------------------ GPU edges
	// The edges are drawn by a WebGL2 layer under the SVG (edge-gl.ts): the SVG keeps
	// every edge path (hit-testing, tooltips, tests) but doesn't paint it, so a pan or
	// zoom frame redraws one instanced draw call instead of repainting ~1k paths
	// (decision-graph-60fps). The paths stay the source of truth: any change to them,
	// their classes or the view's state classes re-reads them; their look is the
	// computed CSS, so every edge rule (relation colours, hover, focus, radial) applies.
	let edgeCanvas: HTMLCanvasElement;
	/** Under the edge canvas: the backdrop and hulls the edges are drawn over (see the scaffolding). */
	let underSvg: SVGSVGElement;
	let underViewport: SVGGElement | null = null;
	/** Per frame, the most time tessellating new edge paths (the rest go next frame). */
	const EDGE_SYNC_MS = 6;
	let edgeLayer: EdgeLayer | null = null;
	let edgesDirty = true;
	let edgeRaf = 0;
	type EdgeStyle = { rgba: [number, number, number, number]; width: number; widthSw: number; round: boolean };
	const strokeStyles = new Map<string, EdgeStyle | null>();
	/** The theme the edge styles were read under (part of every style and width key). */
	function themeKey(): string {
		const root = document.documentElement;
		const dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
		return `${root.getAttribute("data-theme") ?? ""}|${root.getAttribute("class") ?? ""}|${root.getAttribute("style") ?? ""}|${dark ? "dark" : "light"}`;
	}
	let edgeTheme = typeof document === "undefined" ? "" : themeKey();
	/** Watches the edge paths and the view's classes (set up with the layer). */
	let edgeWatch: MutationObserver | null = null;
	const colours = new Map<string, [number, number, number, number] | null>();
	let colourCtx: CanvasRenderingContext2D | null = null;
	/** A CSS colour as sRGB 0..1 (any syntax the browser computes: rgb(), color(), oklch()…). */
	function colourOf(css: string): [number, number, number, number] | null {
		if (!css || css === "none" || css === "transparent") return null;
		let c = colours.get(css);
		if (c !== undefined) return c;
		colourCtx ??= document.createElement("canvas").getContext("2d");
		c = null;
		if (colourCtx) {
			colourCtx.fillStyle = "#000";
			colourCtx.fillStyle = css;
			const v = String(colourCtx.fillStyle);
			const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
			const rgba = /^rgba?\(([^)]+)\)$/.exec(v);
			if (hex) c = [parseInt(hex[1]!, 16) / 255, parseInt(hex[2]!, 16) / 255, parseInt(hex[3]!, 16) / 255, 1];
			else if (rgba) {
				const [r, g, b, a = "1"] = rgba[1]!.split(/[\s,/]+/).filter(Boolean);
				c = [Number(r) / 255, Number(g) / 255, Number(b) / 255, Number(a)];
			}
		}
		colours.set(css, c);
		return c;
	}
	/** Per width key (classes + the path's own stroke-width): its width as `width + widthSw × sw`. */
	const strokeWidths = new Map<string, { width: number; widthSw: number }>();
	/**
	 * The edge paths as strokes, their look from their computed style, cached per
	 * class/state key. Widths are linear in the view's --sw (1/k: `calc(var(--sw) * c)`, or
	 * fixed), so a new width key's width is read at two --sw values once and drawn as
	 * `width + widthSw × sw`: the zoom is a shader uniform, never a re-read of every path.
	 * New keys are read in batches (all reads, then one --sw write per new width key, the
	 * second reads, then the writes undone), so a sync costs two style recalcs, not two a key.
	 */
	/** The GPU layer still has new path data to tessellate (see syncEdges). */
	let edgeSyncPending = false;
	/** A new map since the last full sync: the old map's edges go at once (else they wait for the new ones). */
	let slotsFresh = true;
	/** The edge (or tie) behind each stroke last passed to the layer, for the hover hit-test. */
	let strokeSources: Array<SVGPathElement | VPath> = [];
	/** Per class/style key, a real (unpainted, unhit) path that virtual edges' looks are read off. */
	const styleProbes = new Map<string, SVGPathElement>();
	function probeFor(key: string, vp: VPath): SVGPathElement {
		let el = styleProbes.get(key);
		if (el) return el;
		el = document.createElementNS(SVG_NS, "path");
		el.setAttribute("class", `${vp.classList.value} probe`);
		const style = vp.getAttribute("style");
		if (style) el.setAttribute("style", style);
		edgesG.append(el);
		styleProbes.set(key, el);
		return el;
	}
	function syncEdges(): void {
		// The theme leads every key: a light/dark switch reads every look afresh.
		const svgClass = `${edgeTheme}|${svg.getAttribute("class") ?? ""}`;
		// Too many probes: start the pool afresh, before this sync's reads (never during them).
		if (styleProbes.size > 400) {
			for (const p of styleProbes.values()) p.remove();
			styleProbes.clear();
		}
		const els: Array<SVGPathElement | VPath> = [];
		const keys: string[] = [];
		const newKeys = new Map<string, SVGPathElement>();
		// Virtual edges (Force) and the ties' two real paths; else the SVG's edge paths.
		const sources: Array<Element | VPath> = virtualEdges() ? [...vEdges, ...tiesG.children] : [...edgesG.children, ...tiesG.children];
		for (const el of sources) {
			if (!(el instanceof VPath) && (el.tagName !== "path" || el.classList.contains("probe"))) continue;
			const key = `${svgClass}|${el.getAttribute("class")}|${el.getAttribute("style") ?? ""}`;
			els.push(el as SVGPathElement | VPath);
			keys.push(key);
			// A virtual edge's look is read off a real probe path with its classes and style.
			if (!strokeStyles.has(key) && !newKeys.has(key)) newKeys.set(key, el instanceof VPath ? probeFor(key, el) : (el as SVGPathElement));
		}
		// The probes' own insertion isn't a change to redraw for.
		edgeWatch?.takeRecords();
		if (newKeys.size) {
			if (strokeStyles.size + newKeys.size > 4000) {
				strokeStyles.clear();
				strokeWidths.clear();
			}
			const sw1 = parseFloat(viewport.style.getPropertyValue("--sw")) || 1 / view.k;
			const sw2 = sw1 * 2 + 1;
			// 1. Reads: colour, opacity, cap and the width at today's --sw (one style recalc).
			const read: Array<{ key: string; el: SVGPathElement; wkey: string; w1: number; st: Omit<EdgeStyle, "width" | "widthSw"> | null }> = [];
			for (const [key, el] of newKeys) {
				const cs = getComputedStyle(el);
				const col = cs.display === "none" ? null : colourOf(cs.stroke);
				const wkey = `${svgClass}|${el.getAttribute("class")}|${el.style.strokeWidth}`;
				read.push({ key, el, wkey, w1: parseFloat(cs.strokeWidth) || 0, st: col ? { rgba: [col[0], col[1], col[2], col[3] * Number(cs.opacity) * Number(cs.strokeOpacity)], round: cs.strokeLinecap === "round" } : null });
			}
			// 2. A width key not seen yet: its width at a second --sw (one write each, one recalc).
			const probes = new Map<string, { el: SVGPathElement; w1: number; own: string }>();
			for (const r of read) {
				if (r.st && !strokeWidths.has(r.wkey) && !probes.has(r.wkey)) probes.set(r.wkey, { el: r.el, w1: r.w1, own: r.el.style.getPropertyValue("--sw") });
			}
			if (probes.size) {
				for (const p of probes.values()) p.el.style.setProperty("--sw", `${sw2}px`);
				for (const [wkey, p] of probes) {
					const w2 = parseFloat(getComputedStyle(p.el).strokeWidth) || 0;
					const widthSw = (w2 - p.w1) / (sw2 - sw1);
					strokeWidths.set(wkey, { width: p.w1 - widthSw * sw1, widthSw });
				}
				for (const p of probes.values()) {
					if (p.own) p.el.style.setProperty("--sw", p.own);
					else p.el.style.removeProperty("--sw");
				}
				// The probe's own style writes aren't changes to redraw for (this sync reads everything).
				edgeWatch?.takeRecords();
			}
			for (const r of read) {
				const w = r.st ? strokeWidths.get(r.wkey) : undefined;
				strokeStyles.set(r.key, r.st && w ? { ...r.st, ...w } : null);
			}
		}
		// Force's virtual edges (and the ties): kept by slot, so only what changed is written.
		if (virtualEdges()) {
			const items: SlotItem[] = [];
			for (let i = 0; i < els.length; i++) {
				const st = strokeStyles.get(keys[i]!);
				const el = els[i]!;
				const d = st ? el.getAttribute("d") : null;
				// The cable ties are drawn, never picked (hover goes through them, as in the SVG).
				if (d && st && st.rgba[3] > 0.003 && (st.width > 0 || st.widthSw > 0)) items.push({ id: el, d, style: st, key: keys[i]!, seq: el instanceof VPath ? el.seq : 0, pickable: el instanceof VPath });
			}
			const wasPending = edgeSyncPending;
			edgeSyncPending = !edgeLayer!.syncSlots(items, EDGE_SYNC_MS, !slotsFresh);
			if (!edgeSyncPending) slotsFresh = false;
			if (edgeSyncPending) scheduleEdges(true);
			// Not settled while edges are still being tessellated over frames.
			else if (wasPending) svg.dataset["settled"] = settledNow(layoutHot()) ? "1" : "0";
			svg.dataset["glEdges"] = String(items.length);
			svg.dataset["glTheme"] = edgeTheme;
			svg.dataset["glSegments"] = String(edgeLayer!.segments);
			return;
		}
		const strokes: EdgeStroke[] = [];
		const drawn: Array<SVGPathElement | VPath> = [];
		for (let i = 0; i < els.length; i++) {
			const st = strokeStyles.get(keys[i]!);
			const d = st ? els[i]!.getAttribute("d") : null;
			if (d && st && st.rgba[3] > 0.003 && (st.width > 0 || st.widthSw > 0)) {
				strokes.push({ d, rgba: st.rgba, width: st.width, widthSw: st.widthSw, round: st.round });
				drawn.push(els[i]!);
			}
		}
		strokeSources = drawn;
		// New paths past the frame's budget are tessellated next frame (a switch: ~1k at once).
		if (!edgeLayer!.setStrokes(strokes, EDGE_SYNC_MS)) scheduleEdges(true);
		svg.dataset["glEdges"] = String(strokes.length);
		// For the e2e: the theme these colours were read under.
		svg.dataset["glTheme"] = edgeTheme;
		svg.dataset["glSegments"] = String(edgeLayer!.segments);
	}
	function edgesFrame(): void {
		edgeRaf = 0;
		if (!edgeLayer || radial) return;
		// Hidden with the map (a fresh mount), shown with it: before any draw below.
		edgeCanvas.style.visibility = viewport.style.visibility;
		// An LOD pass just ran in this frame (it is the frame's heavy task): re-read the paths
		// in the next one, so the two never add up to one long task. The draw still goes now.
		if (edgesDirty && performance.now() - lodRanAt < 8) {
			edgeLayer.draw(view, svgW(), svgH(), Math.min(2, window.devicePixelRatio || 1));
			edgeRaf = requestAnimationFrame(edgesFrame);
			return;
		}
		// A hidden map (mounting over several frames, its routes landing) isn't drawn: only
		// its new paths are tessellated, within the frame budget, and it syncs once it shows.
		if (edgesDirty && viewport.style.visibility === "hidden") {
			const ds: string[] = [];
			const els: Iterable<Element | VPath> = virtualEdges() ? [...vEdges, ...tiesG.children] : [...edgesG.children, ...tiesG.children];
			for (const el of els) {
				const d = el.getAttribute("d");
				if (d) ds.push(d);
			}
			// The virtual edges' geometry goes to the slot buffer the layer draws them from.
			const done = virtualEdges() ? edgeLayer.warmSlots(ds, EDGE_SYNC_MS) : edgeLayer.warm(ds, EDGE_SYNC_MS);
			if (!done) scheduleEdges(true);
			return;
		}
		edgeLayer.draw(view, svgW(), svgH(), Math.min(2, window.devicePixelRatio || 1));
		// Re-read the paths just after this frame has rendered: its styles are then computed,
		// so reading new keys' looks forces no recalc (in the frame, after a mount or a route
		// landing, it forced one of the whole new map: a layout switch's long task).
		if (edgesDirty && !edgeSyncTimer) {
			edgeSyncTimer = setTimeout(() => {
				edgeSyncTimer = null;
				if (!edgeLayer || radial || !edgesDirty) return;
				// Routes still landing over frames (a layout switch, a re-bundle): the layer keeps
				// drawing the last ones and re-reads once they are all in, not after every frame
				// of them (a re-read and upload per frame pushed those frames to 50ms).
				if (routeQueue.size) return;
				edgesDirty = false;
				const syncT0 = performance.now();
				syncEdges();
				edgeCost.sync = Math.max(edgeCost.sync ?? 0, performance.now() - syncT0);
				edgeLayer.draw(view, svgW(), svgH(), Math.min(2, window.devicePixelRatio || 1));
			}, 0);
		}
	}
	let edgeSyncTimer: ReturnType<typeof setTimeout> | null = null;
	/** Redraw the GPU edges next frame; `dirty` re-reads the paths first. */
	function scheduleEdges(dirty: boolean): void {
		if (dirty) edgesDirty = true;
		if (edgeLayer && !edgeRaf) edgeRaf = requestAnimationFrame(edgesFrame);
	}

	function applyView(): void {
		viewport.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);
		// In motion, the screen-px units follow only a 16x drift (see scheduleScreenUnits).
		if (unitsK > 0 && Math.abs(Math.log(view.k / unitsK)) > MOTION_UNITS_DRIFT) {
			applyScreenUnits();
			if (radial) radialScreenUnits(true);
		}
		underViewport?.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);
		scheduleEdges(false);
		svg.classList.toggle("labels-hidden", view.k < 0.45);
		scheduleLod();
	}

	// ------------------------------------------------------------ scheduling
	// Pan/zoom and sim ticks both want a fresh LOD pass, but running one on every
	// raw event thrashes: passes are throttled (leading + trailing) to one per
	// LOD_THROTTLE_MS, and position-only redraws are coalesced to one per frame.
	// Each schedule cancels any stale handle (a backgrounded tab pauses rAF — a
	// dropped frame must not wedge scheduling forever).
	let lodRaf = 0;
	let lodTimer: ReturnType<typeof setTimeout> | null = null;
	let lastLod = 0;
	/**
	 * While a wheel zoom is under way (events less than WHEEL_SETTLE_MS apart) the
	 * zoom is a transform only: a LOD pass at 5k concepts (mounting, re-bundling,
	 * restyling) cost 50-130ms, so one every LOD_THROTTLE_MS stalled the gesture
	 * (decision-graph-60fps). The pass runs once the wheel pauses.
	 */
	let wheelUntil = 0;
	function scheduleLod(): void {
		if (lodTimer) return;
		const now = performance.now();
		// Mid-drag a pass mounts and unmounts at the edges only: fewer of them, each a
		// stall on a slow CPU (decision-graph-60fps; the margin keeps the edges filled).
		const throttle = svg?.classList.contains("panning") ? LOD_PAN_MS : LOD_THROTTLE_MS;
		const wait = Math.max(0, lastLod + throttle - now, wheelUntil - now);
		lodTimer = setTimeout(() => {
			lodTimer = null;
			// A view animation (a jump, a centring) runs at most one pass per LOD_ANIM_MS: the
			// clicked or searched cluster opens during the glide (as fast as before), but its
			// render sets don't re-aggregate the vault's edges every 100ms (a far jump's long
			// tasks). A pass held back waits (it is never dropped).
			if (animating && performance.now() - lastLod < LOD_ANIM_MS) {
				lodTimer = setTimeout(() => {
					lodTimer = null;
					scheduleLod();
				}, 50);
				return;
			}
			// The wheel moved again while waiting: wait for it to settle.
			if (performance.now() < wheelUntil) return scheduleLod();
			if (lodRaf) cancelAnimationFrame(lodRaf);
			lodRaf = requestAnimationFrame(() => {
				lodRaf = 0;
				lastLod = performance.now();
				lodPass();
			});
		}, wait);
	}
	/** A LOD pass in the next frame (a hidden fresh mount continuing), sharing the throttle's handle. */
	function lodNextFrame(): void {
		// Mid wheel-zoom, or a view animation's pass too soon: wait, like every other pass.
		if ((animating && performance.now() - lastLod < LOD_ANIM_MS) || performance.now() < wheelUntil) return scheduleLod();
		if (lodRaf) return;
		lodRaf = requestAnimationFrame(() => {
			lodRaf = 0;
			lastLod = performance.now();
			lodPass();
		});
	}
	let drawRaf = 0;
	function scheduleDraw(): void {
		if (drawRaf) cancelAnimationFrame(drawRaf);
		drawRaf = requestAnimationFrame(() => {
			drawRaf = 0;
			draw();
		});
	}

	const toGraphCoords = (cx: number, cy: number): [number, number] => {
		const rect = svg.getBoundingClientRect();
		return [(cx - rect.left - view.x) / view.k, (cy - rect.top - view.y) / view.k];
	};

	const layoutHot = (): boolean =>
		dragging ||
		(radial
			? false
			: mode === "flat" ? (sim?.alpha() ?? 0) > (sim?.alphaMin() ?? 0) : (topSim?.alpha() ?? 0) > (topSim?.alphaMin() ?? 0));

	// ------------------------------------------------------------ data
	/** (Re)index the graph: lookups, radii, clusters and the layout mode. */
	function rebuild(): void {
		nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
		adj = adjacency(graph.edges);
		nodeR = new Map();
		nodeCR = new Map();
		for (const n of graph.nodes) {
			const r = radiusForTypeDegree(n.type, n.degree, regView);
			nodeR.set(n.id, r);
			nodeCR.set(n.id, labelCollideRadius(n.title, r));
		}
		const nextMode = graph.nodes.length > flatMaxNodes ? "tree" : "flat";
		const nextRadial = layout === "radial";
		if (nextMode !== mode || nextRadial !== radial) fitted = false;
		// Switching layouts: the old camera means nothing in the new layout's
		// coordinates (radial centres the vault on 0,0; the force sims centre on
		// the canvas), so start from the identity view and let the fit place it.
		if (builtFor.layout !== null && nextRadial !== radial) {
			view.x = 0;
			view.y = 0;
			view.k = 1;
			centerHold = null;
			// Cancel an in-flight pan (a search in Force, then a switch): its next
			// frame would write the old layout's camera over the new fit.
			animation++;
			animating = false;
			if (viewport) applyView();
		}
		// Radial rebuilds its wedge units from the layout; Force keeps its
		// in-memory cluster positions across data refreshes (a concept save)
		// and drops them only when switching layouts.
		if (nextRadial || (builtFor.layout !== null && builtFor.layout !== layout)) units = new Map();
		mode = nextMode;
		radial = nextRadial;
		rootsGrouped = false;
		if (radial) {
			// Positions come from the pure radial layout; large vaults group each
			// sector's concepts into wedges that collapse to counted bubbles.
			// Both layouts' structure depends only on the graph: kept across layout switches.
			const skeleton = Math.min(ROOT_SKELETON_MAX, Math.floor(nodeBudget / 2));
			if (radialMemo?.graph !== graph) radialMemo = { graph, rl: radialLayout(graph.nodes, graph.edges), wedges: null };
			rl = radialMemo.rl;
			if (mode === "tree") {
				if (radialMemo.wedges?.skeleton !== skeleton) radialMemo.wedges = { skeleton, w: buildWedges(rl, (id) => nodeById.get(id)?.title ?? id, WEDGE_MAX, skeleton) };
				const w = radialMemo.wedges.w;
				index = w.index;
				rootsGrouped = w.rootsGrouped;
				for (const [id, g] of w.geom) units.set(id, { id, x: g.x, y: g.y, R: g.R, size: index.clusters.get(id)!.members.length, br: g.br, color: g.color });
			} else index = { clusters: new Map(), clusterOf: new Map() };
		} else {
			rl = null;
			if (clusterMemo?.graph !== graph) clusterMemo = { graph, index: buildClusters(graph.nodes, graph.edges) };
			index = clusterMemo.index;
		}
		clustered = mode === "tree";
		radialView = radial;
		loadExpandPolicy();
		clearLocal();
		builtFor = { graph, registry, layout };
		onlayout?.(rl);
	}

	/** Recompute which concepts/edges pass the type filter, focus and reveal. */
	function refilter(): void {
		const focus = focusId ? neighborhood(graph.edges, focusId, 2) : null;
		// LOD (auto) or the chips (manual) decide the ELIGIBLE type set; the LOD pass
		// then picks which of those eligible nodes are actually in the DOM.
		const filtered = filterGraph(graph, { types: effectiveTypeSet(), focus });
		eligible = new Set(filtered.nodes.map((n) => n.id));
		// Sticky click-focus reveals the focused node's 1-hop neighbors even if
		// their type is toggled off — union those revealed nodes back in.
		let extra = false;
		// Radial: the selection and its path to the vault show whatever their
		// types (an unplaced or type-filtered search hit appears on its ring).
		const sel = untrack(() => selectedId);
		pathIds = radial && rl && sel ? pathToVault(rl, sel) : [];
		const trimmed = trimPath(pathIds);
		pathShown = trimmed.shown;
		pathGap = trimmed.skipped > 0 ? { from: trimmed.gapFrom!, to: trimmed.gapTo!, skipped: trimmed.skipped } : null;
		pathHops = new Set();
		for (let i = 1; i < pathShown.length; i++) pathHops.add(`${pathShown[i - 1]}|${pathShown[i]}`).add(`${pathShown[i]}|${pathShown[i - 1]}`);
		const revealSel = radial && sel ? [sel] : [];
		for (const id of [...focusReveal, ...pathShown, ...revealSel]) {
			if (nodeById.has(id) && !eligible.has(id)) {
				eligible.add(id);
				extra = true;
			}
		}
		eligibleEdges = extra ? graph.edges.filter((e) => eligible.has(e.from) && eligible.has(e.to)) : filtered.edges;
		if (filterMode === "auto") {
			const all = filterGraph(graph, { focus });
			clusterable = new Set(all.nodes.map((n) => n.id));
			for (const id of eligible) clusterable.add(id);
			clusterableEdges = graph.edges.filter((e) => clusterable.has(e.from) && clusterable.has(e.to));
		} else {
			clusterable = eligible;
			clusterableEdges = eligibleEdges;
		}
		empty = (mode === "tree" ? clusterable : eligible).size === 0;
		clusterCount = new Map();
		hasEligible = new Set();
		for (const id of eligible) {
			const c = index.clusterOf.get(id);
			if (c) hasEligible.add(c);
		}
		for (const id of clusterable) {
			const c = index.clusterOf.get(id);
			if (c) clusterCount.set(c, (clusterCount.get(c) ?? 0) + 1);
		}
	}

	/** Full re-render: re-index if the data changed, refilter, (re)build the layout. */
	function renderGraph(gentle = false): void {
		const rebuilt = builtFor.graph !== graph || builtFor.registry !== registry || builtFor.layout !== layout;
		// A big graph's structure (Force's clusters: ~50ms of community detection on a
		// 4-core box; Radial's layout and wedges) comes from the worker: wait for it hidden.
		// A first build or a layout switch (not a data refresh of the same layout).
		const layoutChanged = builtFor.layout !== layout || builtFor.graph === null;
		if (rebuilt && awaitStructure(layoutChanged)) return;
		if (rebuilt) rebuild();
		refilter();
		// Drop hover state that references now-gone nodes.
		if (hovered && !nodeById.has(hovered)) hovered = null;
		// Drop sticky focus if its node vanished from the data (e.g. deleted).
		if (focused && !nodeById.has(focused)) {
			focused = null;
			focusReveal = new Set();
		}
		const nextAnchors = loadAnchors();
		// Only a real change invalidates the member layouts in flight.
		if (JSON.stringify(nextAnchors) !== JSON.stringify(anchors)) anchorsVersion++;
		anchors = nextAnchors;
		// A force map still settling from the last build is superseded.
		settleToken++;
		treeSettling = false;
		// A rebuilt clustered map (Force or Radial) mounts hidden over a few frames and shows
		// once it is all in; Force also draws its first bundle before showing (see draw()).
		// A re-render that doesn't rebuild (a filter, a refresh) carries a mount in progress on.
		if (rebuilt) {
			// A data refresh (same layout) keeps the map on screen and mounts in place.
			freshMount = mode === "tree" && layoutChanged;
			firstBundle = freshMount && !radial;
		} else if (freshMount && mode !== "tree") freshMount = firstBundle = false;
		// Not yet built: a pan waiting for this render goes once it is (below, or on settle).
		const held = pendingCenter;
		pendingCenter = null;
		if (!freshMount) reveal();
		else {
			viewport.style.visibility = "hidden";
			// Never left hidden: a pass that never reaches draw() still shows the map.
			if (revealTimer) clearTimeout(revealTimer);
			revealTimer = setTimeout(reveal, 1500);
		}
		if (radial) buildRadial();
		else if (mode === "flat") buildFlat(gentle);
		else buildTree();
		clearDom();
		if (radial) drawBackdrop();
		// A fresh map is hidden: its first pass goes in the next frame, so the rebuild and the
		// first mount are two tasks, not one (a layout switch was one ~55ms task here).
		if (freshMount) lodNextFrame();
		else lodPass();
		pendingCenter ??= held;
		if (pendingCenter !== null && !freshMount && !treeSettling && fitted) consumeCenter();
		prewarmOtherLayout();
	}

	/**
	 * Is this graph's structure for the layout about to show still to come from the
	 * worker? Then ask for it (once), hide the view, and let the reply re-render. If the
	 * worker can't take it or doesn't answer in STRUCTURE_WAIT_MS, rebuild() computes it here.
	 */
	let structureWaiting = false;
	let structureGaveUp: GraphPayload | null = null;
	let structureTimer: ReturnType<typeof setTimeout> | null = null;
	function awaitStructure(hide: boolean): boolean {
		if (graph.nodes.length <= flatMaxNodes || structureGaveUp === graph) return false;
		const skeleton = Math.min(ROOT_SKELETON_MAX, Math.floor(nodeBudget / 2));
		const ready = layout === "radial" ? radialMemo?.graph === graph && radialMemo.wedges?.skeleton === skeleton : clusterMemo?.graph === graph;
		if (ready || !askStructure(layout === "radial" ? "radial" : "clusters", skeleton)) return false;
		// A refresh keeps the current map on screen while the new structure comes.
		if (hide) viewport.style.visibility = "hidden";
		// Nothing laid out yet: not settled (the e2e and the bench wait on this).
		svg.dataset["settled"] = "0";
		// Already waiting for this graph (a re-render meanwhile): keep the first deadline.
		if (structureWaiting && structureTimer) return true;
		structureWaiting = true;
		if (structureTimer) clearTimeout(structureTimer);
		structureTimer = setTimeout(() => {
			if (!structureWaiting) return;
			structureWaiting = false;
			structureGaveUp = graph;
			renderGraph();
		}, STRUCTURE_WAIT_MS);
		return true;
	}

	/**
	 * When the browser is idle, build the other layout's structure (Radial's layout
	 * and wedges, or Force's clusters) for this graph, so a first layout switch
	 * finds it ready instead of computing it inside the click (decision-graph-60fps).
	 */
	let prewarmHandle = 0;
	function prewarmOtherLayout(): void {
		if (prewarmHandle || typeof requestIdleCallback !== "function" || mode !== "tree") return;
		prewarmHandle = requestIdleCallback(() => {
			prewarmHandle = 0;
			const skeleton = Math.min(ROOT_SKELETON_MAX, Math.floor(nodeBudget / 2));
			const ready = radial ? clusterMemo?.graph === graph : radialMemo?.graph === graph && radialMemo.wedges?.skeleton === skeleton;
			if (ready) return;
			// Off the main thread (75ms here on a 4-core box): the worker builds the other layout's.
			if (askStructure(radial ? "clusters" : "radial", skeleton)) return;
			if (radial) {
				if (clusterMemo?.graph !== graph) clusterMemo = { graph, index: buildClusters(graph.nodes, graph.edges) };
			} else {
				if (radialMemo?.graph !== graph) radialMemo = { graph, rl: radialLayout(graph.nodes, graph.edges), wedges: null };
				if (radialMemo.wedges?.skeleton !== skeleton) {
					const rlm = radialMemo.rl;
					radialMemo.wedges = { skeleton, w: buildWedges(rlm, (id) => nodeById.get(id)?.title ?? id, WEDGE_MAX, skeleton) };
				}
			}
		});
	}

	function clearDom(): void {
		cancelEdgeHalf();
		labelQueue = [];
		// A new map's ring room: --r1s is worked out afresh.
		r1sK = 0;
		posVersion++;
		routeQueue = new Map();
		bundlePending = null;
		earlyPending = null;
		earlyDrawn = false;
		for (const g of [backG, hullsG, edgesG, tiesG, nodesG, labelsG]) g.innerHTML = "";
		vaultEl = null;
		pathGapEl = null;
		spokeEls.clear();
		sectorLabels = [];
		ringEls = [];
		trunkLabels = [];
		nodeEls.clear();
		bubbleEls.clear();
		hullEls.clear();
		edgeEls.clear();
		vEdges.clear();
		retiredEdges.clear();
		slotsFresh = true;
		styleProbes.clear();
		rNodes = new Set();
		rBubbles = new Map();
		rHulls = new Map();
		rEdges = new Map();
		bundleDirty = true;
	}

	// ------------------------------------------------------------ flat layout
	/**
	 * (Re)build the flat sim over the currently-visible (LOD/manual-filtered) set.
	 * `gentle` = a soft reheat (low alpha) used when a zoom tier crossing adds or
	 * removes a few nodes: kept nodes hold their positions and the layout eases to
	 * a new settle instead of the jarring full relayout a fresh load / Reset does.
	 */
	function buildFlat(gentle: boolean): void {
		topSim?.stop();
		topSim = null;
		units = new Map();
		const width = svgW();
		const height = svgH();
		// Community centres: each link community (the same clusters the large-vault
		// layout uses) gets a spot on a phyllotaxis spiral sized from its members'
		// collision radii, largest at the centre, so linked concepts pull together
		// whatever their type.
		const commList = [...index.clusters.values()];
		const commSeed = spiralSeed(commList.map((c) => clusterFootprint(c.members.map((m) => nodeCR.get(m) ?? 20))), 60);
		// Squeezed to ~0.6× the viewport (like the old type ring): they are only
		// gentle targets — charge + collision do the real spacing.
		const spread = Math.max(1, ...commSeed.map((p) => Math.hypot(p.x, p.y)));
		const fit = Math.min(1, (Math.min(width, height) * 0.6) / spread);
		const commCentre = new Map<string, P>(commList.map((c, i) => [c.id, { x: width / 2 + commSeed[i]!.x * fit, y: height / 2 + commSeed[i]!.y * fit }]));
		const centreOf = (d: SimNode): P => commCentre.get(index.clusterOf.get(d.id) ?? "") ?? { x: width / 2, y: height / 2 };

		// New nodes entering on a tier crossing: seed them near the canvas center
		// (with a tiny jitter) so they ease in from the middle rather than flying
		// in from (0,0). Kept nodes already carry their settled positions.
		const nodeList: SimNode[] = [];
		for (const id of eligible) {
			const n = nodeById.get(id)!;
			const r = nodeR.get(id)!;
			let sn = simNodes.get(id);
			if (!sn) {
				sn = { id, data: n, r, cr: nodeCR.get(id)! };
				if (gentle) {
					sn.x = width / 2 + (Math.random() - 0.5) * 40;
					sn.y = height / 2 + (Math.random() - 0.5) * 40;
				}
				simNodes.set(id, sn);
			}
			sn.data = n;
			sn.r = r;
			sn.cr = nodeCR.get(id)!;
			nodeList.push(sn);
		}
		const links: SimLink[] = eligibleEdges.map((e) => ({ source: e.from, target: e.to, relation: e.relation }));

		// Restore saved anchors: pin dropped nodes to their remembered spots so the
		// free nodes lay out around them. Runs before the sim starts.
		applyAnchors(nodeList, anchors);

		sim?.stop();
		simNodeList = nodeList;
		// Layout tuning for visible separation without jitter or blow-up:
		//  - link distance 170, charge -800: edges hold nodes well apart and the
		//    repulsion opens clusters up (room for bundled edges between them).
		//  - collide sized to circle AND label (labelCollideRadius), strength 0.9,
		//    2 iterations: neither circles nor labels overlap at the default zoom.
		// Centering/x-y gravity kept gentle so small graphs don't collapse or fly.
		sim = forceSimulation<SimNode, SimLink>(nodeList)
			.force(
				"link",
				forceLink<SimNode, SimLink>(links)
					.id((d) => d.id)
					.distance(170)
					.strength(0.35),
			)
			.force("charge", forceManyBody().strength(-800).distanceMax(1000))
			.force("center", forceCenter(width / 2, height / 2).strength(0.02))
			// Community clustering: each node is pulled toward its link community's
			// centre, so concepts that link to each other form one cloud regardless
			// of type; edges between communities pull neighbouring clouds together.
			.force("x", forceX<SimNode>((d) => centreOf(d).x).strength(0.07))
			.force("y", forceY<SimNode>((d) => centreOf(d).y).strength(0.07))
			.force(
				"collide",
				forceCollide<SimNode>()
					.radius((d) => d.cr)
					.strength(0.9)
					.iterations(2),
			)
			// Gentle reheat on a tier crossing so anchored/settled nodes barely move;
			// full reheat on a fresh load / Reset.
			.alpha(gentle ? 0.3 : 0.9)
			.alphaDecay(0.035)
			.on("tick", onTick)
			.on("end", onSettled);
	}

	// ------------------------------------------------------------ tree layout
	/** Build (or refresh) the top-level cluster simulation. */
	function buildTree(): void {
		sim?.stop();
		sim = null;
		simNodeList = [];
		const cached = loadLayout();
		// The last build's settle was superseded before it finished: its discs are only
		// part-way spread, and where they'd end would depend on when it was cut. Start again
		// from where a clean load starts (the cached map, else the seeds), so it settles to
		// the same arrangement as a clean load.
		const resume = !unitsSettled;
		const prev = resume ? new Map<string, Unit>() : units;
		// Back from Radial (whose units are its wedges): the force map as it was left, so a
		// layout switch reopens it settled instead of settling it again.
		const memo = resume ? new Map<string, Unit>() : forceUnits;
		const list = [...index.clusters.values()];
		const radii = list.map((c) => clusterFootprint(c.members.map((m) => nodeCR.get(m) ?? 20)));
		const seeds = spiralSeed(radii);
		let fresh = 0;
		/** discs carried over from the in-memory map (a data refresh, not a load) */
		let kept = 0;
		/** a carried-over disc whose footprint grew (concepts added, longer titles): it may now overlap */
		let grew = false;
		const next = new Map<string, Unit>();
		list.forEach((c, i) => {
			const old = prev.get(c.id) ?? memo.get(c.id);
			const hit = cached[c.id];
			const u: Unit = { id: c.id, R: radii[i]!, size: c.members.length };
			if (old) {
				u.x = old.x;
				u.y = old.y;
				kept++;
				if (u.R > old.R + 0.5) grew = true;
			} else if (hit) {
				u.x = hit[0];
				u.y = hit[1];
			} else {
				u.x = seeds[i]!.x;
				u.y = seeds[i]!.y;
				fresh++;
			}
			next.set(c.id, u);
		});
		units = next;
		const unitList = [...units.values()];
		applyAnchors(unitList, anchors);
		const links: UnitLink[] = clusterLinks(index, graph.edges).map((l) => ({ source: l.a, target: l.b, weight: l.weight }));
		topSim?.stop();
		// Discs never overlap (collide = footprint + a gap wide enough for cable
		// runs to pass between them), linked clusters attract
		// in proportion to how many edges join them, mild repulsion spreads the map.
		topSim = forceSimulation<Unit, UnitLink>(unitList)
			.force(
				"link",
				forceLink<Unit, UnitLink>(links)
					.id((d) => d.id)
					.distance((l) => (l.source as Unit).R + (l.target as Unit).R + 180)
					.strength((l) => Math.min(0.5, 0.03 + 0.025 * Math.sqrt(l.weight))),
			)
			.force("charge", forceManyBody<Unit>().strength((d) => -40 * Math.sqrt(d.size)).distanceMax(3000))
			.force("x", forceX<Unit>(0).strength(0.03))
			.force("y", forceY<Unit>(0).strength(0.03))
			.force(
				"collide",
				forceCollide<Unit>()
					.radius((d) => d.R + 80)
					.strength(1)
					.iterations(3),
			)
			// A map restored from the cache only needs a short, gentle settle.
			.alpha(fresh > unitList.length / 2 ? 1 : 0.15)
			.alphaDecay(0.03)
			.stop();
		// Settle synchronously: a few hundred discs settle in a few ms, so the map
		// opens already laid out (no animated relayout frames). Only a disc drag
		// reheats it live, via the tick/end handlers.
		// A refresh where every disc is already on the settled map (same clusters,
		// none grown, e.g. a concept save) keeps it as is; a new or grown cluster
		// gets the gentle settle, which pushes overlapping discs apart.
		// A big map (5k concepts: ~140ms of ticks) settles in slices of SETTLE_SLICE_MS
		// over the next frames, hidden until it is laid out, so a load or a layout
		// switch never blocks the page (decision-graph-60fps); a small one is done
		// within the first slice, here, as before.
		const settling = topSim;
		const token = ++settleToken;
		let ticks = 0;
		const needed = kept < unitList.length || grew || resume;
		unitsSettled = false;
		const slice = (): boolean => {
			const t0 = performance.now();
			while (ticks < 400 && settling.alpha() > settling.alphaMin() && performance.now() - t0 < SETTLE_SLICE_MS) (settling.tick(), ticks++);
			return ticks >= 400 || settling.alpha() <= settling.alphaMin();
		};
		const finish = (): void => {
			// Only a settled map is kept for a later switch back (a superseded settle never is).
			forceUnits = next;
			unitsSettled = true;
			treeSettling = false;
			if (!firstBundle) reveal();
			settling.alpha(0);
			backboneVersion = -1;
			settling.on("tick", onTick).on("end", () => {
				saveLayout();
				onSettled();
			});
			if (fresh > 0) saveLayout();
			if (!fitted) {
				fitView(unitList);
				consumeCenter();
			}
		};
		if (!needed || slice()) return finish();
		treeSettling = true;
		viewport.style.visibility = "hidden";
		const step = (): void => {
			if (token !== settleToken) return;
			if (!slice()) return void requestAnimationFrame(step);
			finish();
			posVersion++;
			bundleDirty = true;
			scheduleLod();
		};
		requestAnimationFrame(step);
	}

	/** Fit the whole cluster map in the viewport (first open of a large vault). */
	function fitView(list: Unit[]): void {
		if (list.length === 0) return;
		let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const u of list) {
			x0 = Math.min(x0, (u.x ?? 0) - u.R);
			y0 = Math.min(y0, (u.y ?? 0) - u.R);
			x1 = Math.max(x1, (u.x ?? 0) + u.R);
			y1 = Math.max(y1, (u.y ?? 0) + u.R);
		}
		const w = svgW();
		const h = svgH();
		const k = Math.min(1, Math.max(0.12, Math.min(w / (x1 - x0), h / (y1 - y0)) * 0.95));
		view.k = k;
		view.x = w / 2 - ((x0 + x1) / 2) * k;
		view.y = h / 2 - ((y0 + y1) / 2) * k;
		fitted = true;
		recomputeLod();
		refilter();
		applyView();
	}

	// ------------------------------------------------------------ radial layout
	/** Radial: positions are fixed by the layout, so there is nothing to simulate. */
	function buildRadial(): void {
		sim?.stop();
		sim = null;
		simNodeList = [];
		topSim?.stop();
		topSim = null;
		if (!fitted) fitRadial();
		else refreshRadialFit();
	}

	/**
	 * A refresh that resized the disc, or a resized canvas: the auto LOD
	 * (relative to the fit) and the wheel's floor follow the new fit; the
	 * camera stays put.
	 */
	function refreshRadialFit(): void {
		fitK = radialFitScale();
		minK = Math.min(0.12, fitK * 0.7);
		if (recomputeLod()) refilter();
	}

	/** The zoom that fits the whole disc in the canvas. */
	function radialFitScale(): number {
		const w = svgW();
		const h = svgH();
		const R = Math.max(120, radialExtent());
		// Sector labels keep their screen size: on a narrow canvas (a phone),
		// leave room beside the disc for the widest one set at the side.
		const side = Math.min(w * 0.3, sideLabelPx());
		return Math.min(1.4, (Math.min(w - 2 * side, h) / (2 * R)) * 0.96);
	}
	/** Screen width of the widest sector label that sits left or right of the disc (estimate, px). */
	function sideLabelPx(): number {
		if (!rl) return 0;
		let px = 0;
		for (const sct of rl.sectors) {
			const mid = (sct.a0 + sct.a1) / 2;
			if (Math.abs(Math.cos(mid)) < 0.3) continue;
			const title = nodeById.get(sct.id)?.title ?? sct.id;
			px = Math.max(px, Math.min(title.length, 26) * 8.5 * Math.abs(Math.cos(mid)));
		}
		return px;
	}

	/** Outermost radius worth framing: the last ring plus room for sector labels. */
	const radialExtent = (): number => {
		if (!rl) return 0;
		const last = rl.ringRadii[rl.ringRadii.length - 1] ?? 0;
		return last + rl.gap * 0.9 + 40;
	};

	/** Fit the whole disc in the viewport, the vault at the centre. */
	function fitRadial(): void {
		const w = svgW();
		const h = svgH();
		const k = radialFitScale();
		minK = Math.min(0.12, k * 0.7);
		fitK = k;
		view.k = k;
		view.x = w / 2;
		view.y = h / 2;
		fitted = true;
		recomputeLod();
		refilter();
		applyView();
		consumeCenter();
	}

	let vaultEl: SVGGElement | null = null;
	/** domain id → its spoke from the vault */
	const spokeEls = new Map<string, SVGLineElement>();
	/** sector labels, hidden when their wedge is too narrow on screen */
	let sectorLabels: Array<{ el: SVGTextElement; arc: number; w: number }> = [];
	let ringEls: Array<{ el: SVGCircleElement; r: number }> = [];

	/** The radial backdrop: tinted domain sectors, ring guides, spokes, labels and the vault tile. */
	function drawBackdrop(): void {
		if (!rl) return;
		const mk = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string): SVGElementTagNameMap[K] => {
			const el = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
			el.setAttribute("class", cls);
			return el;
		};
		const outer = rl.ringRadii[rl.maxDepth] ?? 0;
		const r0 = (rl.ringRadii[1] ?? rl.gap) * 0.45;
		const r1 = outer + rl.gap * 0.45;
		const sectors = mk("g", "sectors");
		const labels = mk("g", "sector-labels");
		for (const sct of rl.sectors) {
			const path = mk("path", "sector");
			path.setAttribute("d", sectorPath(r0, r1, sct.a0, sct.a1));
			path.style.fill = sct.color;
			path.dataset["id"] = sct.id;
			sectors.append(path);
			const title = nodeById.get(sct.id)?.title ?? sct.id;
			const mid = (sct.a0 + sct.a1) / 2;
			const lr = r1 + rl.gap * 0.35;
			const label = mk("text", "sector-label");
			label.textContent = truncateLabel(title);
			label.setAttribute("x", String(lr * Math.cos(mid)));
			label.setAttribute("y", String(lr * Math.sin(mid)));
			label.setAttribute("text-anchor", Math.abs(Math.cos(mid)) < 0.3 ? "middle" : Math.cos(mid) > 0 ? "start" : "end");
			label.style.fill = sct.color;
			labels.append(label);
			sectorLabels.push({ el: label, arc: (sct.a1 - sct.a0) * lr, w: Math.min(title.length, 26) * 8.5 });
		}
		const rings = mk("g", "rings");
		for (let d = 1; d < rl.ringRadii.length; d++) {
			const c = mk("circle", d === rl.unplacedRing ? "ring unplaced" : "ring");
			c.setAttribute("r", String(rl.ringRadii[d]));
			rings.append(c);
			ringEls.push({ el: c, r: rl.ringRadii[d]! });
		}
		if (rl.unplacedRing !== null) {
			const t = mk("text", "ring-label");
			t.textContent = `Unplaced · ${rl.unplaced.length}`;
			t.setAttribute("y", String(-(rl.ringRadii[rl.unplacedRing] ?? 0)));
			t.setAttribute("dy", "-0.5em");
			rings.append(t);
		}
		const spokes = mk("g", "spokes");
		for (const id of rl.children.get(VAULT_ID) ?? []) {
			const p = rl.pos.get(id)!;
			const line = mk("line", "spoke");
			line.setAttribute("x2", String(p.x));
			line.setAttribute("y2", String(p.y));
			line.dataset["id"] = id;
			spokes.append(line);
			spokeEls.set(id, line);
		}
		// The vault is its project (decision-vault-core-favicon-or-name): the project's
		// favicon on a dark disc with the vault name beneath, else the name alone, centred.
		const vault = mk("g", "vault");
		const disc = mk("circle", "core");
		disc.setAttribute("r", "26");
		const name = mk("text", "vault-name");
		name.textContent = truncateLabel(vaultName);
		const nameOnly = () => {
			vault.classList.add("name-only");
			vault.querySelector("image")?.remove();
			name.setAttribute("y", "0");
		};
		vault.append(disc);
		if (vaultIcon) {
			const img = mk("image", "core-icon");
			img.setAttribute("href", vaultIcon);
			img.setAttribute("x", "-17");
			img.setAttribute("y", "-17");
			img.setAttribute("width", "34");
			img.setAttribute("height", "34");
			img.setAttribute("preserveAspectRatio", "xMidYMid meet");
			img.addEventListener("error", nameOnly, { once: true });
			vault.append(img);
			name.setAttribute("y", "44");
		} else nameOnly();
		vault.append(name);
		const tip = mk("title", "");
		tip.textContent = `${vaultName} — the vault`;
		vault.append(tip);
		vaultEl = vault;
		backG.append(sectors, rings, spokes, labels, vault);
		backG.dataset["sectors"] = String(rl.sectors.length);
		backG.dataset["rings"] = String(rl.ringRadii.length - 1);
	}

	/** The zoom --r1s was last written for. */
	let r1sK = 0;
	/** Radial chrome sized in screen px: the vault tile and sector labels hold their size as you zoom out. */
	function radialScreenUnits(now = false): void {
		if (!vaultEl) return;
		vaultEl.setAttribute("transform", `scale(${Math.max(1, 1 / view.k)})`);
		// Domain marks keep a readable screen size far out, as far as ring 1 has room. Like
		// --sw, a write restyles the whole graph: written in its own frame at rest (see
		// scheduleScreenUnits), or here when that frame asks (`now`) or on a first build.
		if (r1sK !== view.k && (now || r1sK === 0)) {
			r1sK = view.k;
			const room = rl ? (rl.ringArc[1] ?? 0) * 0.42 / 14 : 1;
			viewport.style.setProperty("--r1s", String(Math.max(1, Math.min(RING1_MIN_PX / (14 * view.k), room))));
		}
		for (const l of sectorLabels) l.el.style.display = l.arc * view.k >= l.w * 0.8 ? "" : "none";
		for (const r of ringEls) r.el.classList.toggle("solid", r.r * view.k > RING_DASH_MAX_PX);
	}

	/**
	 * A cluster's member layout, relative to its centre: computed once on first
	 * need (expansion, a jump to a hidden member) with a short static d3 run over
	 * ALL its members (every type — so type filters never re-layout), then cached.
	 */
	function ensureLocal(cid: string): Map<string, P> {
		let pos = local.get(cid);
		if (pos) return pos;
		// Not delivered by the worker yet: lay it out here (the same deterministic run).
		pos = toPositions(memberLayout(memberInput(cid)));
		local.set(cid, pos);
		return pos;
	}

	/** The member-layout run for a cluster (member-layout.ts), from the current graph and anchors. */
	function memberInput(cid: string, edges: readonly Edge[] = graph.edges): MemberLayoutInput {
		const c = index.clusters.get(cid)!;
		const u = units.get(cid);
		const at = new Map(c.members.map((id, i) => [id, i]));
		const fixed: Record<string, { x: number; y: number }> = {};
		if (u) for (const id of c.members) {
			const a = anchors[id];
			if (a && id !== c.head) fixed[id] = { x: a.x - (u.x ?? 0), y: a.y - (u.y ?? 0) };
		}
		const links: Array<[number, number]> = [];
		for (const e of edges) {
			if (e.from === e.to) continue;
			const a = at.get(e.from), b = at.get(e.to);
			if (a !== undefined && b !== undefined) links.push([a, b]);
		}
		return {
			members: c.members,
			head: c.head,
			R: u?.R ?? 200,
			cr: c.members.map((id) => nodeCR.get(id)!),
			degree: c.members.map((id) => nodeById.get(id)?.degree ?? 0),
			fixed,
			links,
		};
	}
	function toPositions(l: { ids: string[]; xy: Float64Array }): Map<string, P> {
		const pos = new Map<string, P>();
		l.ids.forEach((id, i) => pos.set(id, { x: l.xy[i * 2]!, y: l.xy[i * 2 + 1]! }));
		return pos;
	}

	// The member layouts, computed in a Web Worker ahead of need (decision-graph-60fps:
	// at 5k concepts the main-thread runs were the force view's long tasks). Every
	// cluster is queued once per layout, nearest the viewport first; a reply fills
	// the cache unless the layout, or an anchor, changed since it was asked for.
	let memberWorker: Worker | null | undefined;
	/** The worker for structure and first-bundle jobs (see startMemberWorker). */
	let fastWorker: Worker | null = null;
	/**
	 * A third worker for the clusters the user is waiting on (askNow): right after a load the
	 * fast worker is still busy with the layouts' structure and bundles, and a jump queued
	 * behind them expanded 2-3x later than one laid out inline. Falls back to the fast one.
	 */
	let urgentWorker: Worker | null = null;
	/** The layout generation the worker's jobs belong to (bumped whenever `local` is cleared). */
	let memberGen = 0;
	/** The generation whose jobs are queued. */
	let memberQueued = -1;
	/** Bumped on every anchor change: a reply computed from older anchors is dropped. */
	let anchorsVersion = 0;
	const memberAsked = new Map<string, number>();
	/** Each cluster's internal edges, from the current generation's queueing pass. */
	let memberEdges = new Map<string, Edge[]>();
	/** The member-layout generation memberEdges was built for. */
	let memberEdgesGen = -1;
	/** A cluster's internal edges for a layout job: the cached list if it is this generation's, else the graph's (read whole). */
	function memberEdgesOf(cid: string): readonly Edge[] | undefined {
		return memberEdgesGen === memberGen ? (memberEdges.get(cid) ?? []) : undefined;
	}
	/** Per structure kind: the graph the worker was last asked about, and that job's number. */
	const structureFor: Record<"radial" | "clusters", GraphPayload | null> = { radial: null, clusters: null };
	const structureSeq: Record<"radial" | "clusters", number> = { radial: 0, clusters: 0 };
	/** The wedge skeleton the last Radial structure job was asked for. */
	let structureSkeleton = -1;
	let structureNext = 0;
	/** Ask the worker for one kind of structure for the current graph (once); false if it can't take it. */
	function askStructure(want: "radial" | "clusters", skeleton: number): boolean {
		// Asked already for this graph, and (Radial) for this skeleton: a wedge budget that
		// changed since the idle prewarm asked needs its own reply, or the render waiting for
		// it would sit hidden until STRUCTURE_WAIT_MS.
		if (structureFor[want] === graph && (want !== "radial" || structureSkeleton === skeleton)) return true;
		if (!startMemberWorker() || !memberWorker) return false;
		const worker = fastWorker ?? memberWorker;
		const job: StructureJob = { structure: ++structureNext, want, nodes: graph.nodes, edges: graph.edges, wedgeMax: WEDGE_MAX, skeleton };
		try {
			worker.postMessage(job);
		} catch {
			// The workspace's graph is reactive state (a proxy postMessage refuses): send a plain copy.
			try {
				worker.postMessage({ ...job, nodes: $state.snapshot(graph.nodes), edges: $state.snapshot(graph.edges) } as StructureJob);
			} catch {
				return false; // still not cloneable: built on the main thread instead
			}
		}
		structureFor[want] = graph;
		structureSeq[want] = job.structure;
		if (want === "radial") structureSkeleton = skeleton;
		return true;
	}
	/** Is this the cluster of the selected, centred or about-to-be-centred concept? */
	function targetedCluster(cid: string): boolean {
		for (const id of [selectedId, centerHold, pendingCenter]) if (id && index.clusterOf.get(id) === cid) return true;
		return false;
	}
	/** Clusters whose members posOf placed at the centre while the worker lays them out. */
	const provisional = new Set<string>();
	/** Clusters the last LOD pass kept shut because their layout is still queued in the worker. */
	let awaitingLayout = new Set<string>();
	/** Does this cluster have a member mounted as a node (a forced neighbour at its centre)? */
	function mountedIn(cid: string): boolean {
		for (const m of index.clusters.get(cid)?.members ?? []) if (nodeEls.has(m)) return true;
		return false;
	}
	/**
	 * Off-screen edge ends that moved off their cluster's centre (a queued layout landed):
	 * one re-route for all of them, once the view has stopped gliding, mounting and routing.
	 */
	let movedTimer: ReturnType<typeof setTimeout> | null = null;
	function movedLater(): void {
		if (movedTimer) return;
		const fire = (): void => {
			if (animating || mountIncomplete || labelQueue.length || routeQueue.size || bundlePending) {
				movedTimer = setTimeout(fire, MOVED_RETRY_MS);
				return;
			}
			movedTimer = null;
			posVersion++;
			// (The map read as unsettled from the moment this was armed: see settledNow.)
			bundleDirty = true;
			scheduleDraw();
		};
		movedTimer = setTimeout(fire, MOVED_COALESCE_MS);
		svg.dataset["settled"] = "0";
	}
	/** Clusters asked of the fast worker ahead of the queue (see askNow), per generation. */
	const memberUrgent = new Set<string>();
	/** Ask the fast worker to lay this cluster out next; false when there is none (lay it out here). */
	function askNow(cid: string): boolean {
		const worker = urgentWorker ?? fastWorker;
		if (!worker || !index.clusters.has(cid)) return false;
		if (memberUrgent.has(cid)) return true;
		memberUrgent.add(cid);
		memberAsked.set(cid, anchorsVersion);
		try {
			worker.postMessage({ gen: memberGen, cid, input: memberInput(cid, memberEdgesOf(cid)) } satisfies MemberLayoutJob);
		} catch {
			memberUrgent.delete(cid);
			return false;
		}
		return true;
	}
	function clearLocal(): void {
		memberUrgent.clear();
		provisional.clear();
		local.clear();
		memberGen++;
		memberAsked.clear();
		memberWorker?.postMessage({ gen: memberGen, cancel: true });
	}
	function startMemberWorker(): boolean {
		if (memberWorker === undefined) {
			try {
				memberWorker = typeof Worker === "function" ? new Worker(new URL("../member-layout.worker.ts", import.meta.url), { type: "module" }) : null;
			} catch {
				memberWorker = null;
			}
			if (memberWorker) {
				memberWorker.onmessage = (ev: MessageEvent<MemberLayoutReply | StructureReply | BundleReply>) => {
					if ("bundle" in ev.data) {
						const { bundle, wire } = ev.data;
						// A glide's early routes: for this glide, still under way, and nothing has moved since.
						if (earlyPending?.token === bundle) {
							const e = earlyPending;
							earlyPending = null;
							if (animating && e.run === animation && e.posVersion === posVersion && mode === "tree" && !radial) {
								const earlyT0 = performance.now();
								applyEarly(unpackResult(wire));
								edgeCost.apply = performance.now() - earlyT0;
							}
							return;
						}
						const p = bundlePending;
						if (!p || p.token !== bundle) return;
						const applyT0 = performance.now();
						const res = unpackResult(wire);
						bundlePending = null;
						if (bundleTimer) clearTimeout(bundleTimer);
						bundleTimer = null;
						// The map moved on since (a newer pass, zoom or render set): bundle afresh here.
						if (`${p.cacheKey}#${view.k}#${edgeEls.size}` !== bundle || `${edgeCache.sig}#${posVersion}#${mode}` !== p.cacheKey) {
							bundleDirty = true;
							// Mid-glide or mid-mount: the pass at its end bundles (see draw).
							if (!bundleDeferred()) draw();
						} else {
							routeBudget = ROUTES_PER_FRAME;
							applyBundle(res, p.whole, p.cacheKey, p.t0);
							edgeCost.apply = performance.now() - applyT0;
							edgeCost.sync = null;
						}
						if (!routeQueue.size) drainRoutes();
						return;
					}
					if ("structure" in ev.data) {
						const s = ev.data;
						// Only for the graph still showing (a newer graph's job supersedes it).
						if (structureFor[s.want] !== graph || structureSeq[s.want] !== s.structure) return;
						if (s.rl && s.wedges) {
							if (radialMemo?.graph !== graph) radialMemo = { graph, rl: s.rl, wedges: { skeleton: s.skeleton, w: s.wedges } };
							else if (radialMemo.wedges?.skeleton !== s.skeleton) radialMemo.wedges = { skeleton: s.skeleton, w: s.wedges };
						}
						if (s.clusters && clusterMemo?.graph !== graph) clusterMemo = { graph, index: s.clusters };
						// For the e2e: the layout structure in use came from the worker.
						svg.dataset["structureFrom"] = "worker";
						// A render was waiting for it: go on, in the next frame (receiving the reply,
						// a structured clone of the whole layout, is a task of its own).
						if (structureWaiting) {
							if (structureTimer) clearTimeout(structureTimer);
							structureTimer = null;
							requestAnimationFrame(() => {
								structureWaiting = false;
								renderGraph();
							});
						}
						return;
					}
					const r = ev.data;
					if (r.gen !== memberGen || local.has(r.cid)) return;
					// Laid out from anchors that have since moved: ask again with today's.
					if (memberAsked.get(r.cid) !== anchorsVersion) {
						if (!index.clusters.has(r.cid)) return;
						memberAsked.set(r.cid, anchorsVersion);
						// One the user is waiting on goes back to the front of the queue.
						(memberUrgent.has(r.cid) ? (urgentWorker ?? fastWorker ?? memberWorker) : memberWorker)?.postMessage({ gen: memberGen, cid: r.cid, input: memberInput(r.cid, memberEdgesOf(r.cid)) } satisfies MemberLayoutJob);
						return;
					}
					local.set(r.cid, toPositions(r));
					const urgent = memberUrgent.delete(r.cid);
					// Only a cluster the last pass held shut for want of this layout needs a pass now.
					// Right after a load the queue's replies land ~15 a second: a full pass for each
					// (20ms once a jump has opened a cluster) was the far jump's long task on a 4-core box.
					let pass = awaitingLayout.has(r.cid);
					// Its members were at the centre meanwhile: positions moved (bundles, backbone), and
					// a view held on one of them goes to where it really is.
					if (provisional.delete(r.cid)) {
						// One the user is looking at moves now; one that is only off-screen edge ends
						// moves with the others in one re-bundle, once the view is at rest (each of them
						// re-bundled every edge, and dropped the bundle still in flight).
						if (urgent || targetedCluster(r.cid) || mountedIn(r.cid)) {
							posVersion++;
							// Its edges were routed to the centre: route them again.
							bundleDirty = true;
							pass = true;
							if (centerHold !== null && index.clusterOf.get(centerHold) === r.cid) centreOn(centerHold);
						} else movedLater();
					}
					// For the e2e: member layouts the worker delivered.
					svg.dataset["workerLayouts"] = String(Number(svg.dataset["workerLayouts"] ?? 0) + 1);
					// A cluster the LOD pass deferred for want of its layout can open now; one the user
					// is waiting on (a jump, a click-open) in the very next frame, mid-glide or not.
					if (mode === "tree") {
						if (urgent) {
							lastLod = -Infinity;
							lodNextFrame();
						} else if (pass) scheduleLod();
					}
				};
				memberWorker.onerror = () => {
					memberWorker?.terminate();
					memberWorker = null;
				};
				// A second worker for the jobs a render waits on (structure, a first bundle), so
				// they never queue behind the member layouts.
				try {
					fastWorker = new Worker(new URL("../member-layout.worker.ts", import.meta.url), { type: "module" });
					fastWorker.onmessage = memberWorker.onmessage;
					fastWorker.onerror = () => {
						fastWorker?.terminate();
						fastWorker = null;
						// Clusters it was laying out ahead of the queue: laid out here from now on, and
						// whatever was routed against their provisional centres is stale.
						if (memberUrgent.size || provisional.size) {
							memberUrgent.clear();
							provisional.clear();
							posVersion++;
							if (centerHold !== null) centreOn(centerHold);
							scheduleLod();
						}
						bundleLost();
						// A render waiting on its structure: build it here instead.
						if (structureWaiting) {
							structureWaiting = false;
							structureGaveUp = graph;
							renderGraph();
						}
					};
				} catch {
					fastWorker = null;
				}
				try {
					urgentWorker = new Worker(new URL("../member-layout.worker.ts", import.meta.url), { type: "module" });
					urgentWorker.onmessage = memberWorker.onmessage;
					urgentWorker.onerror = () => {
						urgentWorker?.terminate();
						urgentWorker = null;
						// Its clusters go to the fast worker (or here) when next asked.
						memberUrgent.clear();
						provisional.clear();
						posVersion++;
						scheduleLod();
					};
				} catch {
					urgentWorker = null;
				}
			}
		}
		if (!memberWorker) return false;
		if (memberQueued === memberGen || mode !== "tree" || radial) return true;
		memberQueued = memberGen;
		const gen = memberGen;
		// Queue the jobs in small slices after this task, so a layout switch or a load
		// never carries them: each slice spends at most a few ms building and posting.
		setTimeout(() => {
			if (gen !== memberGen || !memberWorker) return;
			const w = svgW();
			const h = svgH();
			const near = [...units.values()]
				.filter((u) => u.size >= 2 && !local.has(u.id) && index.clusters.has(u.id))
				.map((u) => ({ id: u.id, d: Math.hypot((u.x ?? 0) * view.k + view.x - w / 2, (u.y ?? 0) * view.k + view.y - h / 2) - u.R * view.k }))
				.sort((a, b) => a.d - b.d);
			// Each cluster's internal edges, in one pass (in graph order, as the layout reads them).
			// Kept for re-asks after an anchor moves (no full edge scan per reply).
			const edgesOf = (memberEdges = new Map<string, Edge[]>());
			memberEdgesGen = gen;
			for (const e of graph.edges) {
				const ca = index.clusterOf.get(e.from);
				if (!ca || ca !== index.clusterOf.get(e.to)) continue;
				let l = edgesOf.get(ca);
				if (!l) edgesOf.set(ca, (l = []));
				l.push(e);
			}
			let next = 0;
			const pump = (): void => {
				if (gen !== memberGen || !memberWorker) return;
				const t0 = performance.now();
				while (next < near.length && performance.now() - t0 < 4) {
					const id = near[next++]!.id;
					if (local.has(id)) continue;
					memberAsked.set(id, anchorsVersion);
					const job: MemberLayoutJob = { gen, cid: id, input: memberInput(id, edgesOf.get(id) ?? []) };
					memberWorker.postMessage(job);
				}
				if (next < near.length) setTimeout(pump, 0);
			};
			pump();
		}, 0);
		return true;
	}

	/** A concept's current position in graph coords (null when unknown). */
	function posOf(id: string): P | null {
		if (radial) return rl?.pos.get(id) ?? null;
		if (mode === "flat") {
			const sn = simNodes.get(id);
			return sn ? { x: sn.x ?? 0, y: sn.y ?? 0 } : null;
		}
		const cid = index.clusterOf.get(id);
		const u = cid ? units.get(cid) : undefined;
		if (!cid || !u) return null;
		// A cluster not laid out yet is laid out by a worker, not here (one big cluster was a
		// 60-110ms task on a 4-core box): until it lands its members sit at the cluster's
		// centre, and the reply moves them (and re-centres a view held on one).
		// Only a cluster the user is going to (a jump, a click-open, the selection's) jumps the
		// queue; any other (an off-screen edge end, a neighbour) waits for its queued reply.
		if (!local.has(cid) && u.size > 1 && (targetedCluster(cid) || manualOpen.has(cid) ? askNow(cid) : memberWorker !== null && memberWorker !== undefined && memberAsked.has(cid))) {
			provisional.add(cid);
			return { x: u.x ?? 0, y: u.y ?? 0 };
		}
		const p = ensureLocal(cid).get(id);
		return p ? { x: (u.x ?? 0) + p.x, y: (u.y ?? 0) + p.y } : null;
	}

	// ------------------------------------------------------------ LOD pass
	/**
	 * Decide what is rendered and at what detail for the current view, then
	 * reconcile the DOM to it. Runs throttled on pan/zoom, on sim ticks, and on
	 * selection / filter / focus changes.
	 *  - Forced: the selected node, its neighbours and the focus reveal set always
	 *    render individually.
	 *  - flat: every eligible node inside the (margined) viewport renders.
	 *  - tree: clusters compete for the node budget (expansionCandidates →
	 *    allocateBudget); the rest draw as bubbles; a partially-opened cluster
	 *    folds its leftovers into a "+N" bubble.
	 *  - Edges map their endpoints to whatever represents them (node, bubble or
	 *    an off-screen ghost) and aggregate duplicates with a weight.
	 */
	/**
	 * The force layout's edge aggregate, kept across passes (decision-graph-60fps stage 5).
	 * Mapping every vault edge to its ends' representatives on every render-set change was a
	 * far jump's long task right after a load; an edge's representative only changes when one
	 * of its ends joins or leaves the rendered nodes or a "+N" bubble, or its cluster folds
	 * or opens, so only those edges are moved from their old aggregate to their new one.
	 */
	let agg: {
		list: readonly Edge[];
		eligible: ReadonlySet<string>;
		index: unknown;
		/** Per edge (list index): its aggregate key now ("" when it isn't drawn). */
		keyOf: string[];
		all: Map<string, RenderEdge>;
		/** Per aggregate key: its edges' relations, counted (an aggregate's colour is the commonest). */
		rels: Map<string, Map<string, number>>;
		/** Per single (concept-to-concept) key: how many edges share it. */
		singles: Map<string, number>;
		/** Per aggregate key: its edges (list indexes), for its from/to when one leaves. */
		members: Map<string, Set<number>>;
		byNode: Map<string, number[]>;
		byCluster: Map<string, number[]>;
		nodes: Set<string>;
		residual: Set<string>;
		folded: Set<string>;
	} | null = null;
	function aggregateIncremental(
		repOf: (id: string) => EndRef | null,
		nodes: Set<string>,
		residual: Set<string>,
		expanded: ReadonlySet<string>,
		bubbles: ReadonlyMap<string, unknown>,
	): RenderEdge[] {
		const list = clusterableEdges;
		const folded = new Set<string>();
		for (const c of bubbles.keys()) if (!expanded.has(c)) folded.add(c);
		const pairs = bubblePairKeys(list);
		const touched = new Set<string>();
		const keyFor = (i: number): { key: string; a: EndRef; b: EndRef; single: boolean } | null => {
			const e = list[i]!;
			const a = repOf(e.from);
			const b = repOf(e.to);
			if (!a || !b) return null;
			if (a.kind === "ghost" && b.kind === "ghost") return null;
			if (a.kind === b.kind && a.id === b.id) return null;
			const single = a.kind !== "bubble" && b.kind !== "bubble";
			if (single) return { key: `${e.from}|${e.relation}|${e.to}`, a, b, single };
			let key = a.kind === "bubble" && b.kind === "bubble" ? pairs[i]! : "";
			if (!key) {
				const ka = `${a.kind}:${a.id}`;
				const kb = `${b.kind}:${b.id}`;
				key = ka < kb ? `~${ka}|${kb}` : `~${kb}|${ka}`;
			}
			return { key, a, b, single };
		};
		const st = agg;
		const fresh = !st || st.list !== list || st.eligible !== eligible || st.index !== index;
		const s2 = fresh
			? {
					list,
					eligible,
					index,
					keyOf: new Array<string>(list.length).fill(""),
					all: new Map<string, RenderEdge>(),
					rels: new Map<string, Map<string, number>>(),
					singles: new Map<string, number>(),
					members: new Map<string, Set<number>>(),
					byNode: new Map<string, number[]>(),
					byCluster: new Map<string, number[]>(),
					nodes,
					residual,
					folded,
				}
			: st!;
		const remove = (i: number): void => {
			const key = s2.keyOf[i]!;
			if (!key) return;
			s2.keyOf[i] = "";
			const e = list[i]!;
			const cur = s2.all.get(key);
			if (!cur) return;
			if (cur.relation !== null) {
				const n = (s2.singles.get(key) ?? 1) - 1;
				if (n <= 0) {
					s2.singles.delete(key);
					s2.all.delete(key);
				} else s2.singles.set(key, n);
				return;
			}
			const rc = s2.rels.get(key)!;
			const rn = (rc.get(e.relation) ?? 1) - 1;
			if (rn <= 0) rc.delete(e.relation);
			else rc.set(e.relation, rn);
			const mem = s2.members.get(key);
			mem?.delete(i);
			if (cur.weight <= 1) {
				s2.all.delete(key);
				s2.rels.delete(key);
				s2.members.delete(key);
				touched.delete(key);
			} else {
				// It named the edge that left: name one still in it (the selection scorer reads these).
				let { from, to } = cur;
				if (from === e.from && to === e.to && mem && mem.size) {
					const other = list[mem.values().next().value!]!;
					from = other.from;
					to = other.to;
				}
				s2.all.set(key, { ...cur, from, to, weight: cur.weight - 1 });
				touched.add(key);
			}
		};
		const add = (i: number): void => {
			const k = keyFor(i);
			if (!k) return;
			const e = list[i]!;
			s2.keyOf[i] = k.key;
			if (k.single) {
				s2.singles.set(k.key, (s2.singles.get(k.key) ?? 0) + 1);
				s2.all.set(k.key, { key: k.key, a: k.a, b: k.b, weight: 1, relation: e.relation, rel: e.relation, from: e.from, to: e.to });
				return;
			}
			const cur = s2.all.get(k.key);
			s2.all.set(k.key, cur ? { ...cur, a: k.a, b: k.b, weight: cur.weight + 1 } : { key: k.key, a: k.a, b: k.b, weight: 1, relation: null, rel: e.relation, from: e.from, to: e.to });
			let rc = s2.rels.get(k.key);
			if (!rc) s2.rels.set(k.key, (rc = new Map()));
			rc.set(e.relation, (rc.get(e.relation) ?? 0) + 1);
			let mem = s2.members.get(k.key);
			if (!mem) s2.members.set(k.key, (mem = new Set()));
			mem.add(i);
			touched.add(k.key);
		};
		if (fresh) {
			for (let i = 0; i < list.length; i++) {
				const e = list[i]!;
				for (const id of [e.from, e.to]) {
					let l = s2.byNode.get(id);
					if (!l) s2.byNode.set(id, (l = []));
					l.push(i);
				}
				const ca = index.clusterOf.get(e.from);
				const cb = index.clusterOf.get(e.to);
				for (const c of ca === cb ? [ca] : [ca, cb]) {
					if (!c) continue;
					let l = s2.byCluster.get(c);
					if (!l) s2.byCluster.set(c, (l = []));
					l.push(i);
				}
				add(i);
			}
		} else {
			// The edges whose ends may have changed representative.
			const redo = new Set<number>();
			const diff = (prev: Set<string>, next: Set<string>, byId: Map<string, number[]>): void => {
				for (const id of prev) if (!next.has(id)) for (const i of byId.get(id) ?? []) redo.add(i);
				for (const id of next) if (!prev.has(id)) for (const i of byId.get(id) ?? []) redo.add(i);
			};
			diff(s2.nodes, nodes, s2.byNode);
			diff(s2.residual, residual, s2.byNode);
			diff(s2.folded, folded, s2.byCluster);
			for (const i of redo) {
				remove(i);
				add(i);
			}
			s2.nodes = nodes;
			s2.residual = residual;
			s2.folded = folded;
		}
		// An aggregate whose edges changed: its colour is its commonest relation again.
		for (const key of touched) {
			const cur = s2.all.get(key);
			const rc = s2.rels.get(key);
			if (!cur || !rc) continue;
			let best = "";
			let bn = 0;
			for (const [r, n] of rc) if (n > bn || (n === bn && r < best)) [best, bn] = [r, n];
			if (cur.rel !== best) s2.all.set(key, { ...cur, rel: best });
		}
		agg = s2;
		return [...s2.all.values()];
	}
	/** Per edge list: each edge's key as a bubble-to-bubble aggregate of its two clusters ("" if none). */
	let pairKeyCache: { list: readonly Edge[]; index: unknown; keys: string[] } | null = null;
	function bubblePairKeys(list: readonly Edge[]): string[] {
		if (pairKeyCache?.list === list && pairKeyCache.index === index) return pairKeyCache.keys;
		const keys = list.map((e) => {
			const a = index.clusterOf.get(e.from);
			const b = index.clusterOf.get(e.to);
			if (!a || !b || a === b) return "";
			const ka = `bubble:${a}`;
			const kb = `bubble:${b}`;
			return ka < kb ? `~${ka}|${kb}` : `~${kb}|${ka}`;
		});
		pairKeyCache = { list, index, keys };
		return keys;
	}
	/**
	 * One LOD pass. The edge layer's observer is off while it runs: a pass that swaps the
	 * render set removes and adds hundreds of paths, one mutation record each (garbage, and
	 * a far jump's long task); the pass marks the edges dirty once instead.
	 * Force's edges are virtual (they report their own changes) and its few real paths are
	 * the ties: the observer stays on, and only a pass that changed something re-reads them
	 * (a re-read after every pass, ~5ms at 5k, added up with the passes right after a load).
	 */
	/** When the last LOD pass ended (see edgesFrame). */
	let lodRanAt = -Infinity;
	function lodPass(body: () => void = lodPassBody): void {
		// The exact screen-px units once a zoom has come to rest, in a frame of their own.
		if (viewport && !inMotion()) scheduleScreenUnits();
		if (!edgeWatch) return body();
		if (virtualEdges()) {
			const dirty = edgesDirty;
			edgesDirty = false;
			try {
				body();
			} finally {
				lodRanAt = performance.now();
				// Virtual edges that changed set edgesDirty again (see vEdges); the observer has the rest.
				if (edgeWatch.takeRecords().length || dirty || edgesDirty) scheduleEdges(true);
			}
			return;
		}
		edgeWatch.disconnect();
		try {
			body();
		} finally {
			lodRanAt = performance.now();
			watchEdges();
			scheduleEdges(true);
		}
	}
	/** Watch the edge paths and the view's classes for changes the GPU layer must re-read. */
	function watchEdges(): void {
		if (!edgeWatch) return;
		edgeWatch.observe(edgesG, { childList: true, subtree: true, attributes: true, attributeFilter: ["d", "class", "style"] });
		edgeWatch.observe(tiesG, { childList: true, subtree: true, attributes: true, attributeFilter: ["d", "class", "style"] });
		// The view's state classes (hovering, focusing, radial) restyle every edge.
		edgeWatch.observe(svg, { attributes: true, attributeFilter: ["class"] });
	}
	/**
	 * The edge half of a pass made mid-glide, run in the frame after it. Opening a far cluster
	 * mounts its nodes and re-aggregates, diffs and re-labels the map's edges: in one task that
	 * was the jump's longest (most of a 50ms budget on a 4-core box, and past it on a bad frame).
	 * Edges new to the view are routed when the glide ends, so nothing shows a frame late.
	 */
	let edgeHalfRaf = 0;
	/** A pass's nodes are in, its edges not yet: nothing to route. */
	let edgeHalfDue = false;
	/** Whether the mount was still going on when that half was put off. */
	let edgeHalfIncomplete = false;
	function cancelEdgeHalf(): void {
		if (edgeHalfRaf) cancelAnimationFrame(edgeHalfRaf);
		edgeHalfRaf = 0;
		if (edgeHalfDue) mountIncomplete = edgeHalfIncomplete;
		edgeHalfDue = false;
	}
	function lodPassBody(): void {
		// This pass does all of what a waiting half would.
		cancelEdgeHalf();
		// The force map is still settling (hidden): the pass after it settles mounts it.
		if (!nodesG || treeSettling) return;
		// The clustered layout is budgeted: a pass that would mount more goes on next frame
		// (a flat vault, at most FLAT_MAX_NODES concepts, mounts in one pass as before).
		mountBudget = mode !== "tree" ? Infinity : freshMount ? MOUNT_FRESH_BUDGET : MOUNT_SHOWN_BUDGET;
		removeBudget = mode === "tree" ? REMOVE_PER_PASS : Infinity;
		mountIncomplete = false;
		const t0 = performance.now();
		const width = svgW();
		const height = svgH();
		const vs = { ...view, width, height };
		const toS = (p: P): P => ({ x: p.x * view.k + view.x, y: p.y * view.k + view.y });
		const onScreen = (p: P, r: number, m = CULL_MARGIN): boolean => {
			const s = toS(p);
			const rad = r * view.k + m;
			return s.x + rad >= 0 && s.x - rad <= width && s.y + rad >= 0 && s.y - rad <= height;
		};

		const forced = new Set<string>();
		if (selectedId && eligible.has(selectedId)) {
			forced.add(selectedId);
			for (const n of adj.get(selectedId) ?? []) if (eligible.has(n)) forced.add(n);
		}
		for (const id of focusReveal) if (eligible.has(id)) forced.add(id);
		// The path to the vault mounts only its trimmed part (the domain + the
		// concepts nearest the selection) and only what's on screen, inside the budget.
		for (const id of pathShown) {
			if (forced.size >= nodeBudget) break;
			const p = posOf(id);
			if (eligible.has(id) && p && onScreen(p, nodeR.get(id) ?? 8)) forced.add(id);
		}
		// Radial clustered view: the domains on ring 1 are the skeleton every
		// wedge hangs off, so they render whenever on screen (within the budget).
		// (Too many roots for that — rootsGrouped — and they sit in wedges instead.)
		if (radial && mode === "tree" && rl && !rootsGrouped) {
			for (const id of rl.children.get(VAULT_ID) ?? []) {
				if (forced.size >= nodeBudget) break;
				if (eligible.has(id) && onScreen(rl.pos.get(id)!, nodeR.get(id)!)) forced.add(id);
			}
		}

		const nodes = new Set<string>(forced);
		const bubbles = new Map<string, Bubble>();
		const hulls = new Map<string, number>();
		const residual = new Set<string>();
		const nextExpanded = new Set<string>();

		if (mode === "flat" && radial) {
			for (const id of eligible) {
				const p = rl?.pos.get(id);
				if (p && onScreen(p, nodeR.get(id)!)) nodes.add(id);
			}
		} else if (mode === "flat") {
			for (const sn of simNodeList) {
				if (onScreen({ x: sn.x ?? 0, y: sn.y ?? 0 }, sn.r)) nodes.add(sn.id);
			}
		} else {
			const geoms: ClusterGeom[] = [];
			for (const [cid, n] of clusterCount) {
				const u = units.get(cid);
				if (u && n > 0) geoms.push({ id: cid, x: u.x ?? 0, y: u.y ?? 0, R: u.R, size: u.size });
			}
			// New local layouts cost a few ms each: cap them per pass so a big zoom
			// never janks — clusters over the cap stay bubbles until the next pass.
			let deferred = false;
			// A clicked-open cluster lapses once the user zooms well back out.
			// (Not mid-animation: the jump that opened it starts zoomed out.)
			if (!animating) for (const [id, k] of manualOpen) if (view.k < k * 0.6) manualOpen.delete(id);
			const manualIds = new Set(manualOpen.keys());
			// The clusters this pass would open but for their queued layout (a reply for one runs a pass).
			const waiting = (awaitingLayout = new Set<string>());
			const cands = expansionCandidates(
				geoms,
				vs,
				expanded,
				manualIds,
				undefined,
				expandPolicy,
				radial ? { minAutoK: RADIAL_MIN_AUTO_K, expandPx: RADIAL_EXPAND_PX, collapsePx: RADIAL_COLLAPSE_PX } : undefined,
			).filter((c) => {
				// Radial wedges have fixed positions: nothing to lay out or wait for.
				if (radial || local.has(c.id)) return true;
				// Queued in the worker: a cluster that only opens because it scrolled or zoomed into
				// view waits for its reply (the reply schedules a pass; one big cluster's run was
				// 50-160ms on a 4-core box). One the user targeted (clicked open, or holding the
				// selected or centred concept) jumps the queue: the fast worker lays it out next,
				// and it opens when that lands (a frame or two). Without a worker, here, as before.
				const targeted = manualOpen.has(c.id) || targetedCluster(c.id);
				if (memberWorker && memberAsked.has(c.id) && !targeted) {
					waiting.add(c.id);
					return false;
				}
				if (targeted && askNow(c.id)) return false;
				if (performance.now() - t0 < LOCAL_MS_PER_PASS) return true;
				deferred = true;
				return false;
			});
			if (deferred) scheduleLod();
			// For each candidate: its eligible, on-screen, not-forced members, nearest first.
			const inView = new Map<string, string[]>();
			const counts = new Map<string, number>();
			const cx = width / 2;
			const cy = height / 2;
			for (const cand of cands) {
				const c = index.clusters.get(cand.id)!;
				const list: Array<{ id: string; d: number }> = [];
				// A radial wedge the user clicked open shows every member the bubble
				// counted, even types the auto zoom still hides: a wedge already big
				// on screen at the fit never zooms in, so it could otherwise open empty.
				const showAll = radial && manualIds.has(cand.id);
				for (const m of c.members) {
					if (!(eligible.has(m) || (showAll && clusterable.has(m))) || forced.has(m)) continue;
					const p = posOf(m)!;
					if (!onScreen(p, nodeR.get(m)!)) continue;
					const s = toS(p);
					list.push({ id: m, d: Math.hypot(s.x - cx, s.y - cy) });
				}
				list.sort((a, b) => a.d - b.d);
				inView.set(cand.id, list.map((x) => x.id));
				counts.set(cand.id, list.length);
			}
			// Size-driven opening only pays off when it shows something: a cluster
			// whose members on screen are fewer than MIN_AUTO_MEMBERS or
			// MIN_AUTO_SHARE of its counted size (e.g. just its domains, zoomed far
			// out in auto mode) stays a bubble that shows its size. Expand all / a
			// click still opens it.
			const showsEnough = (cid: string): boolean => {
				const size = clusterCount.get(cid) ?? 0;
				return size <= 1 || (counts.get(cid) ?? 0) >= Math.max(MIN_AUTO_MEMBERS, Math.ceil(size * MIN_AUTO_SHARE));
			};
			const eligibleOpen = expandPolicy === "auto" ? cands.filter((c) => manualIds.has(c.id) || showsEnough(c.id)) : cands;
			// Spread a big reveal over passes: newly opening clusters may add at most
			// MOUNT_PER_PASS nodes per pass (the first always opens); the rest open on
			// the next throttled pass, so zooming past the threshold never mounts
			// ~400 nodes in one frame.
			let fresh = 0;
			let held = false;
			const open = eligibleOpen.filter((c) => {
				if (expanded.has(c.id) || manualIds.has(c.id)) return true;
				const n = counts.get(c.id) ?? 0;
				if (fresh > 0 && fresh + n > MOUNT_PER_PASS) {
					held = true;
					return false;
				}
				fresh += n;
				return true;
			});
			if (held) scheduleLod();
			const alloc = allocateBudget(open, counts, nodeBudget - forced.size);
			for (const [cid, n] of clusterCount) {
				const u = units.get(cid)!;
				const centre = { x: u.x ?? 0, y: u.y ?? 0 };
				// A cluster whose members are all hidden by the type LOD stays a bubble.
				const allowed = hasEligible.has(cid) || (radial && manualIds.has(cid)) ? alloc.get(cid) : undefined;
				if (u.size === 1) {
					const only = index.clusters.get(cid)!.members[0]!;
					if (allowed && eligible.has(only)) nodes.add(only);
					continue;
				}
				if (allowed === undefined) {
					// Collapsed: one bubble (members not forced out are folded into it).
					bubbles.set(cid, { ...centre, r: u.br ?? bubbleRadius(u.R), count: n, residual: false });
					continue;
				}
				nextExpanded.add(cid);
				const list = inView.get(cid) ?? [];
				for (let i = 0; i < list.length; i++) {
					if (i < allowed) nodes.add(list[i]!);
					else residual.add(list[i]!);
				}
				const left = list.length - allowed;
				hulls.set(cid, Math.max(0, left));
				if (left > 0) {
					// Radial: the "+N" sits at the wedge's centre (inside its sector);
					// force: on the hull's rim.
					if (u.br !== undefined) bubbles.set(cid, { ...centre, r: Math.max(16, u.br * 0.6), count: left, residual: true });
					else bubbles.set(cid, { x: centre.x, y: centre.y - u.R, r: Math.max(16, bubbleRadius(u.R) * 0.5), count: left, residual: true });
				}
			}
			if (!animating) for (const id of manualOpen.keys()) if (!nextExpanded.has(id)) manualOpen.delete(id);
		}

		// --- detail tiers: labels + glow for the nodes nearest the centre.
		const always = new Set<string>(forced);
		if (hovered) always.add(hovered);
		const pts: Array<{ id: string; sx: number; sy: number }> = [];
		for (const id of nodes) {
			const p = posOf(id);
			if (!p) continue;
			const s = toS(p);
			pts.push({ id, sx: s.x, sy: s.y });
		}
		fullIds = nodes.size <= LABEL_BUDGET ? new Set(nodes) : fullDetailIds(pts, vs, LABEL_BUDGET, always);

		expanded = nextExpanded;
		residualOf = residual;
		// Strand gaps and weight labels are sized in screen px: re-route only when
		// the zoom drifted noticeably since the last bundling (not per frame).
		if (Math.abs(Math.log(view.k / bundleK)) > Math.log(1.4)) bundleDirty = true;
		const nodesChanged = reconcileNodes(nodes, bubbles, hulls);
		svg.dataset["mode"] = mode;
		svg.dataset["layout"] = radial ? "radial" : "force";
		svg.classList.toggle("radial", radial);
		// The GPU edge layer draws the force layout's edges (~1k bundled paths: its pans and
		// zooms were the SVG repaint cost); Radial's ~250 chords paint in the SVG as before
		// (a third full-screen layer cost more than it saved there: 50ms pan frames).
		const gl = edgeLayer !== null && !radial;
		if (svg.classList.contains("gl-edges") !== gl) {
			svg.classList.toggle("gl-edges", gl);
			edgeCanvas.style.display = gl ? "" : "none";
			if (gl) scheduleEdges(true);
		}
		if (radial) radialScreenUnits();
		svg.dataset["rendered"] = String(nodeEls.size);
		svg.dataset["bubbles"] = String(bubbleEls.size);
		svg.dataset["expanded"] = [...expanded].sort().join(",");
		svg.dataset["expandPolicy"] = expandPolicy;
		svg.dataset["clusters"] = String(mode === "tree" ? index.clusters.size : 0);
		const edgeHalf = (): void => {
			// --- edges: endpoints → representative, aggregated by rep pair.
			// Per pass, each concept's representative is worked out once, and a bubble is one
			// object (the aggregation below asks for both ends of every vault edge: at 5k
			// that was ~20k fresh objects a pass, and a far jump's long task).
			const reps = new Map<string, EndRef | null>();
			const bubbleRefs = new Map<string, EndRef>();
			const repOf = (id: string): EndRef | null => {
				let r = reps.get(id);
				if (r !== undefined) return r;
				const cid = mode === "tree" && !nodes.has(id) ? index.clusterOf.get(id)! : null;
				if (nodes.has(id)) r = { kind: "node", id };
				// Folded into a "+N" bubble, or inside a collapsed cluster's bubble.
				else if (cid !== null && (residual.has(id) || (!nextExpanded.has(cid) && bubbles.has(cid)))) {
					r = bubbleRefs.get(cid);
					if (!r) bubbleRefs.set(cid, (r = { kind: "bubble", id: cid }));
				}
				// Off-screen (known position), unless the type LOD hides it outright.
				else r = eligible.has(id) ? { kind: "ghost", id } : null;
				reps.set(id, r);
				return r;
			};
			const endPos = (r: EndRef): P | null => (r.kind === "bubble" ? bubbles.get(r.id) ?? null : posOf(r.id));
			// Map every edge to its endpoints' representatives and aggregate — only
			// when the render set changed (panning within it reuses the list, so a pass
			// costs O(rendered edges), not O(vault edges)).
			const sig = `${[...nodes].join(",")}#${[...bubbles.keys()].join(",")}#${[...residual].join(",")}#${eligibleEdges.length}#${clusterableEdges.length}`;
			// Force: kept up to date incrementally (only the edges whose ends changed representative).
			if (sig !== edgeCache.sig && mode === "tree" && !radial) {
				edgeCache = { sig, list: aggregateIncremental(repOf, nodes, residual, nextExpanded, bubbles) };
			} else if (sig !== edgeCache.sig) {
				const all = new Map<string, RenderEdge>();
				const relCounts = new Map<string, Map<string, number>>();
				const list = mode === "tree" ? clusterableEdges : eligibleEdges;
				const pairs = mode === "tree" ? bubblePairKeys(list) : null;
				for (let i = 0; i < list.length; i++) {
					const e = list[i]!;
					const a = repOf(e.from);
					const b = repOf(e.to);
					if (!a || !b) continue;
					if (a.kind === "ghost" && b.kind === "ghost") continue;
					if (a.kind === b.kind && a.id === b.id) continue;
					const single = a.kind !== "bubble" && b.kind !== "bubble";
					if (single) {
						const key = `${e.from}|${e.relation}|${e.to}`;
						all.set(key, { key, a, b, weight: 1, relation: e.relation, rel: e.relation, from: e.from, to: e.to });
					} else {
						// Two collapsed clusters (the overview's usual case): the pair's key, made once per edge list.
						let key = a.kind === "bubble" && b.kind === "bubble" && pairs ? pairs[i]! : "";
						if (!key) {
							const ka = `${a.kind}:${a.id}`;
							const kb = `${b.kind}:${b.id}`;
							key = ka < kb ? `~${ka}|${kb}` : `~${kb}|${ka}`;
						}
						const agg = all.get(key);
						if (agg) agg.weight++;
						else all.set(key, { key, a, b, weight: 1, relation: null, rel: e.relation, from: e.from, to: e.to });
						let rc = relCounts.get(key);
						if (!rc) relCounts.set(key, (rc = new Map()));
						rc.set(e.relation, (rc.get(e.relation) ?? 0) + 1);
					}
				}
				for (const [key, rc] of relCounts) {
					let best = "";
					let bn = 0;
					for (const [r, n] of rc) if (n > bn || (n === bn && r < best)) [best, bn] = [r, n];
					all.get(key)!.rel = best;
				}
				// Radial overview: a lone link between two collapsed wedges is noise
				// (and a long chord across the disc to rasterise).
				if (radial) for (const [key, e] of all) if (e.weight < 2 && e.a.kind === "bubble" && e.b.kind === "bubble") all.delete(key);
				edgeCache = { sig, list: [...all.values()] };
			}
			// At least one drawn end must be on screen.
			const vis = (r: EndRef): boolean => {
				if (r.kind === "ghost") return false;
				const p = endPos(r);
				return p !== null && onScreen(p, r.kind === "bubble" ? bubbles.get(r.id)!.r : nodeR.get(r.id)!);
			};
			const edges = new Map<string, RenderEdge>();
			for (const e of edgeCache.list) if (vis(e.a) || vis(e.b)) edges.set(e.key, e);
			// Edge budget: keep edges touching the selection, then those nearest the centre.
			const edgeBudget = radial ? RADIAL_EDGE_BUDGET : EDGE_BUDGET;
			if (edges.size > edgeBudget) {
				const cx = width / 2;
				const cy = height / 2;
				const scored = [...edges.values()].map((e) => {
					const pa = endPos(e.a) ?? { x: 0, y: 0 };
					const pb = endPos(e.b) ?? { x: 0, y: 0 };
					const m = toS({ x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 });
					// The selection's path edges first, then edges between forced nodes, then nearest the centre.
					const onPath = e.relation !== null && pathHops.has(`${e.from}|${e.to}`) ? -2e9 : 0;
					const sel = onPath || (forced.has(e.from) && forced.has(e.to) ? -1e9 : 0);
					return { e, s: sel + Math.hypot(m.x - cx, m.y - cy) };
				});
				scored.sort((x, y) => x.s - y.s);
				edges.clear();
				for (const { e } of scored.slice(0, edgeBudget)) edges.set(e.key, e);
			}

			reconcileEdges(edges, nodesChanged);
			svg.dataset["edges"] = String(edgeEls.size);
			draw();
			// More to mount than one frame's budget: the next frame's pass goes on.
			if (mountIncomplete) lodNextFrame();
			if (mode === "tree") schedulePrefetch();
		};
		// (A sticky focus dims by both halves: whole passes there.)
		if (animating && nodesChanged && mode === "tree" && !radial && !freshMount && focused === null && virtualEdges()) {
			// Place what was just mounted; its edges next frame. Until then the mount isn't done.
			edgeHalfIncomplete = mountIncomplete;
			mountIncomplete = true;
			edgeHalfDue = true;
			draw();
			const forIndex = index;
			const forEligible = eligible;
			edgeHalfRaf = requestAnimationFrame(() => {
				edgeHalfRaf = 0;
				edgeHalfDue = false;
				// The graph or its filter moved on: a whole pass.
				if (index !== forIndex || eligible !== forEligible) return scheduleLod();
				mountIncomplete = edgeHalfIncomplete;
				lodPass(edgeHalf);
			});
		} else edgeHalf();
		svg.dataset["lodMs"] = (performance.now() - t0).toFixed(1);
	}

	// Idle-time prefetch: lay out the clusters nearest the viewport centre ahead
	// of need (one per idle slot), so zooming in rarely waits on ensureLocal.
	let prefetchHandle = 0;
	function schedulePrefetch(): void {
		// Radial wedges have fixed positions: no member layouts to compute.
		if (prefetchHandle || radial) return;
		// The worker lays every cluster out off the main thread; idle-time runs here are the fallback.
		if (startMemberWorker()) return;
		const idle = (cb: () => void): number =>
			typeof requestIdleCallback === "function" ? requestIdleCallback(cb, { timeout: 500 }) : (setTimeout(cb, 50) as unknown as number);
		prefetchHandle = idle(() => {
			prefetchHandle = 0;
			if (mode !== "tree" || radial || layoutHot()) return;
			const w = svgW();
			const h = svgH();
			let best: Unit | null = null;
			let bestD = Infinity;
			for (const u of units.values()) {
				if (u.size < 2 || local.has(u.id)) continue;
				const sx = (u.x ?? 0) * view.k + view.x - w / 2;
				const sy = (u.y ?? 0) * view.k + view.y - h / 2;
				const d = Math.hypot(sx, sy) - u.R * view.k;
				if (d < bestD) {
					bestD = d;
					best = u;
				}
			}
			// Only what could open soon: within a screen of the viewport.
			if (!best || bestD > Math.max(w, h)) return;
			ensureLocal(best.id);
			schedulePrefetch();
		});
	}

	// ------------------------------------------------------------ DOM pools
	/** Mount and unmount the nodes, bubbles and hulls of a pass; true when any changed. */
	function reconcileNodes(nodes: Set<string>, bubbles: Map<string, Bubble>, hulls: Map<string, number>): boolean {
		let changed = false;
		// nodes
		for (const [id, el] of nodeEls) {
			if (!nodes.has(id) && removeAllowed()) {
				el.remove();
				nodeEls.delete(id);
				changed = true;
			}
		}
		for (const id of nodes) {
			let el = nodeEls.get(id);
			if (!el) {
				if (!mountAllowed(4)) continue;
				el = makeNodeEl(id);
				nodesG.append(el);
				nodeEls.set(id, el);
				changed = true;
			}
			el.classList.toggle("far", !fullIds.has(id));
		}
		// bubbles
		for (const [cid, el] of bubbleEls) {
			const b = bubbles.get(cid);
			if ((!b || b.residual !== el.classList.contains("residual")) && removeAllowed()) {
				el.remove();
				bubbleEls.delete(cid);
				changed = true;
			}
		}
		for (const [cid, b] of bubbles) {
			let el = bubbleEls.get(cid);
			if (!el) {
				if (!mountAllowed(3)) continue;
				el = makeBubbleEl(cid, b);
				nodesG.prepend(el);
				bubbleEls.set(cid, el);
				changed = true;
			}
			const prevCount = el.dataset["count"];
			if (prevCount !== String(b.count)) {
				el.dataset["count"] = String(b.count);
				const t = el.querySelector("text.count");
				if (t) t.textContent = b.residual ? `+${b.count}` : String(b.count);
				const title = el.querySelector("title");
				const c = index.clusters.get(cid)!;
				if (title) title.textContent = b.residual ? `${b.count} more in ${c.title} — zoom in` : `${c.title}: ${b.count} concepts — click to expand`;
			}
		}
		// hulls
		for (const [cid, el] of hullEls) {
			if (!hulls.has(cid)) {
				el.remove();
				hullEls.delete(cid);
			}
		}
		for (const cid of hulls.keys()) {
			// Radial wedges sit inside their tinted sector: no hull ring.
			if (!radial && !hullEls.has(cid)) {
				const el = makeHullEl(cid);
				hullsG.append(el);
				hullEls.set(cid, el);
			}
		}
		rNodes = nodes;
		rBubbles = bubbles;
		rHulls = hulls;
		if (changed) bundleDirty = true;
		return changed;
	}
	/** Swap in a pass's edges, then re-apply the hover, focus and selection to all it mounted. */
	function reconcileEdges(edges: Map<string, RenderEdge>, nodesChanged: boolean): void {
		let changed = nodesChanged;
		for (const [key, entry] of edgeEls) {
			const next = edges.get(key);
			if (!next) {
				if (!removeAllowed()) continue;
				retireEdge(entry.el);
				entry.label?.remove();
				edgeEls.delete(key);
				changed = true;
			} else if (next.weight !== entry.edge.weight || next.rel !== entry.edge.rel || next.a.kind !== entry.edge.a.kind || next.b.kind !== entry.edge.b.kind) {
				if (next.rel !== entry.edge.rel) entry.el.style.setProperty("--ec", colorForRelation(next.rel));
				entry.edge = next;
				if (entry.label) {
					entry.label.textContent = String(next.weight);
					entry.label.style.display = next.weight >= 2 ? "" : "none";
				}
				changed = true;
			}
		}
		for (const [key, e] of edges) {
			if (edgeEls.has(key)) continue;
			// A virtual edge is no DOM: free against the mount budget, but an aggregate's weight
			// label is a real text element and is charged.
			if (!mountAllowed(virtualEdges() && e.relation !== null ? 0 : 1)) continue;
			const el = makeEdgeEl(e);
			appendEdge(el);
			let label: SVGTextElement | null = null;
			if (e.relation === null) {
				label = document.createElementNS(SVG_NS, "text");
				label.classList.add("weight");
				label.textContent = String(e.weight);
				// Weight shown from 2 links up (a lone link reads as a plain strand).
				label.style.display = e.weight >= 2 ? "" : "none";
				labelsG.append(label);
			}
			edgeEls.set(key, { el, label, edge: e });
			changed = true;
		}
		rEdges = edges;
		if (changed) {
			bundleDirty = true;
			updateLegend();
		}
		reapplyHover();
		reapplyFocus();
		reapplySelected();
	}

	// ------------------------------------------------------------ node/edge factories
	function makeNodeEl(id: string): SVGGElement {
		const n = nodeById.get(id)!;
		const r = nodeR.get(id)!;
		const g = document.createElementNS(SVG_NS, "g");
		g.classList.add("node");
		if (n.pending) g.classList.add("pending");
		if (id === selectedId) g.classList.add("selected");
		if (anchors[id]) g.classList.add("pinned");
		g.dataset["id"] = id;

		// Soft halo: a larger translucent disc behind the mark (the selection ring when selected)
		// without a per-node SVG filter (filters made every pan frame re-raster).
		const halo = document.createElementNS(SVG_NS, "circle");
		halo.classList.add("halo");
		halo.setAttribute("r", String(r + 3.5));
		halo.style.fill = colorForType(n.type, colors);

		const circle = document.createElementNS(SVG_NS, "circle");
		circle.classList.add("mark");
		circle.setAttribute("r", String(r));
		circle.style.fill = colorForType(n.type, colors);

		const label = document.createElementNS(SVG_NS, "text");
		// Its own class: the view's state rules (labels-hidden, hovering, focusing) then restyle
		// node labels only, not every text in the graph (weight, bubble and sector labels).
		label.classList.add("lbl");
		label.textContent = truncateLabel(n.title);
		const t = radial ? rl?.angle.get(id) : undefined;
		if (t !== undefined) {
			// Radial: the label sits just outside the mark, reading away from the vault.
			if (rl?.depth.get(id) === 1) g.classList.add("ring1");
			label.setAttribute("x", String((r + 5) * Math.cos(t)));
			label.setAttribute("y", String((r + 5) * Math.sin(t)));
			label.setAttribute("dy", "0.35em");
			label.style.textAnchor = Math.cos(t) >= 0 ? "start" : "end";
			label.classList.add("radial");
		} else label.setAttribute("dy", String(r + 13));

		const title = document.createElementNS(SVG_NS, "title");
		title.textContent = `${n.title} (${n.type}${n.pending ? ", pending" : ""})`;

		// On a shown force map (a jump, a pan) the label comes a frame or two later: its text
		// layout is the costly part of a mount, and a jump mounts dozens at once.
		if (!radial && !freshMount) {
			g.append(halo, circle, title);
			queueLabel(g, label);
		} else g.append(halo, circle, label, title);
		attachNodeEvents(g, id);
		return g;
	}
	/** Node labels waiting to be mounted (see makeNodeEl), drained LABELS_PER_FRAME a frame. */
	let labelQueue: Array<[SVGGElement, SVGTextElement]> = [];
	let labelRaf = 0;
	function queueLabel(g: SVGGElement, label: SVGTextElement): void {
		labelQueue.push([g, label]);
		if (!labelRaf) labelRaf = requestAnimationFrame(drainLabels);
	}
	function drainLabels(): void {
		labelRaf = 0;
		const batch = labelQueue.splice(0, LABELS_PER_FRAME);
		for (const [g, label] of batch) if (g.isConnected) g.insertBefore(label, g.lastChild);
		if (labelQueue.length) labelRaf = requestAnimationFrame(drainLabels);
		else svg.dataset["settled"] = settledNow(layoutHot()) ? "1" : "0";
	}

	/**
	 * A label size on a few whole-pixel steps: every distinct size is a fresh font
	 * shaping run, so a fractional size per bubble made the first mount's text
	 * layout cost scale with the clusters (decision-graph-60fps).
	 */
	const fontPx = (px: number): number => (px < 24 ? Math.round(px) : Math.round(px / 4) * 4);

	function makeBubbleEl(cid: string, b: Bubble): SVGGElement {
		const c = index.clusters.get(cid)!;
		const g = document.createElementNS(SVG_NS, "g");
		g.classList.add("cluster");
		if (b.residual) g.classList.add("residual");
		g.dataset["cluster"] = cid;
		g.dataset["count"] = String(b.count);
		const color = units.get(cid)?.color ?? colorForType(c.type, colors);
		const circle = document.createElementNS(SVG_NS, "circle");
		circle.setAttribute("r", String(b.r));
		circle.style.fill = color;
		circle.style.stroke = color;
		const count = document.createElementNS(SVG_NS, "text");
		count.classList.add("count");
		count.textContent = b.residual ? `+${b.count}` : String(b.count);
		count.setAttribute("font-size", String(fontPx(Math.max(10, b.r * 0.55))));
		count.setAttribute("dy", "0.35em");
		g.append(circle, count);
		// Radial wedges sit in their sector, whose label already names them.
		if (!b.residual && !radial) {
			const label = document.createElementNS(SVG_NS, "text");
			label.classList.add("ctitle");
			label.textContent = truncateLabel(c.title);
			label.setAttribute("font-size", String(fontPx(Math.max(11, b.r * 0.42))));
			label.setAttribute("dy", String(b.r + Math.max(11, b.r * 0.42) + 4));
			g.append(label);
		}
		const title = document.createElementNS(SVG_NS, "title");
		title.textContent = b.residual ? `${b.count} more in ${c.title} — zoom in` : `${c.title}: ${b.count} concepts — click to expand`;
		g.append(title);
		attachBubbleEvents(g, cid);
		return g;
	}

	function makeHullEl(cid: string): SVGGElement {
		const c = index.clusters.get(cid)!;
		const u = units.get(cid)!;
		const g = document.createElementNS(SVG_NS, "g");
		g.classList.add("hull");
		g.dataset["cluster"] = cid;
		const circle = document.createElementNS(SVG_NS, "circle");
		circle.setAttribute("r", String(u.R));
		circle.style.stroke = colorForType(c.type, colors);
		const label = document.createElementNS(SVG_NS, "text");
		label.textContent = truncateLabel(c.title);
		label.setAttribute("font-size", String(fontPx(Math.max(12, u.R * 0.035))));
		label.setAttribute("y", String(-u.R - 8));
		g.append(circle, label);
		return g;
	}

	function makeEdgeEl(e: RenderEdge): EdgeEl {
		const path: EdgeEl = virtualEdges() ? new VPath() : document.createElementNS(SVG_NS, "path");
		path.classList.add("edge");
		if (e.relation === null) path.classList.add("agg");
		else if (e.relation !== "references") path.classList.add("typed");
		if (radial && rl) path.classList.add(radialTree(e) ? "tree" : "cross");
		path.dataset["key"] = e.key;
		path.style.setProperty("--ec", colorForRelation(e.rel));
		const text = (): string => {
			const cur = edgeEls.get(e.key)?.edge ?? e;
			return cur.relation ?? `${cur.weight} link${cur.weight === 1 ? "" : "s"}`;
		};
		path.addEventListener("pointerenter", (ev) => {
			path.classList.add("hl");
			appendEdge(path); // raise the hovered strand above its bundle
			showTooltip(ev, text());
		});
		path.addEventListener("pointermove", (ev) => showTooltip(ev, text()));
		path.addEventListener("pointerleave", () => {
			if (!(hovered && (e.from === hovered || e.to === hovered))) path.classList.remove("hl");
			hideTooltip();
		});
		return path;
	}

	// ------------------------------------------------------------ positions + edges
	/** Endpoint geometry for bundling: position, radius and gate group. */
	function bundleEnd(r: EndRef, groupCentres: Map<string, { x: number; y: number; R: number }> | null): BundleEnd | null {
		const end = bundleEndGeom(r, groupCentres);
		if (end && backbone) end.hub = backbone.hubOf.get(r.kind === "bubble" ? r.id : index.clusterOf.get(r.id)!);
		return end;
	}

	function bundleEndGeom(r: EndRef, groupCentres: Map<string, { x: number; y: number; R: number }> | null): BundleEnd | null {
		if (r.kind === "bubble") {
			const b = rBubbles.get(r.id);
			if (!b) return null;
			const u = units.get(r.id)!;
			if (b.residual) return { x: b.x, y: b.y, r: b.r, group: r.id, gx: u.x ?? 0, gy: u.y ?? 0, gR: u.R };
			return { x: b.x, y: b.y, r: b.r, group: r.id, gx: b.x, gy: b.y, gR: b.r + 10 };
		}
		const p = posOf(r.id);
		if (!p) return null;
		const rad = (nodeR.get(r.id) ?? 6) * (rNodes.has(r.id) && !fullIds.has(r.id) ? 0.7 : 1);
		const cid = index.clusterOf.get(r.id)!;
		if (mode === "flat") {
			const gc = groupCentres?.get(cid);
			if (gc) return { ...p, r: rad, group: cid, gx: gc.x, gy: gc.y, gR: gc.R };
			return { ...p, r: rad, group: r.id, gx: p.x, gy: p.y, gR: rad + 8 };
		}
		const u = units.get(cid)!;
		if (u.size > 1 && expanded.has(cid)) return { ...p, r: rad, group: cid, gx: u.x ?? 0, gy: u.y ?? 0, gR: u.R };
		return { ...p, r: rad, group: r.id, gx: p.x, gy: p.y, gR: rad + 8 };
	}

	/** Flat mode gates: each cluster's member centroid + spread (lone nodes gate on themselves). */
	function flatGroupCentres(): Map<string, { x: number; y: number; R: number }> {
		const acc = new Map<string, { x: number; y: number; n: number; pts: P[] }>();
		for (const sn of simNodeList) {
			const t = index.clusterOf.get(sn.id)!;
			let a = acc.get(t);
			if (!a) acc.set(t, (a = { x: 0, y: 0, n: 0, pts: [] }));
			a.x += sn.x ?? 0;
			a.y += sn.y ?? 0;
			a.n++;
			a.pts.push({ x: sn.x ?? 0, y: sn.y ?? 0 });
		}
		const out = new Map<string, { x: number; y: number; R: number }>();
		for (const [t, a] of acc) {
			if (a.n < 2) continue;
			const cx = a.x / a.n;
			const cy = a.y / a.n;
			let ss = 0;
			for (const p of a.pts) ss += (p.x - cx) ** 2 + (p.y - cy) ** 2;
			out.set(t, { x: cx, y: cy, R: Math.sqrt(ss / a.n) * 0.9 + 10 });
		}
		return out;
	}

	/**
	 * Position every mounted element. Edges draw straight while the layout is
	 * still moving (or a node is being dragged) and are re-routed as bundles once
	 * it settles — bundling runs only when the render set or layout changed.
	 */
	/**
	 * Write an attribute / a style property only when it changes: every write is a
	 * style + layout invalidation even with the same value, and draw() runs per frame over
	 * every bubble, node and edge (a far jump's long tasks were partly ~1k such no-op writes).
	 */
	function setAttr(el: { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void }, name: string, value: string): void {
		if (el.getAttribute(name) !== value) el.setAttribute(name, value);
	}
	function setStyle(el: { style: { getPropertyValue(p: string): string; setProperty(p: string, v: string): void; removeProperty(p: string): string } }, prop: string, value: string): void {
		if (el.style.getPropertyValue(prop) === value) return;
		if (value) el.style.setProperty(prop, value);
		else el.style.removeProperty(prop);
	}
	function draw(): void {
		routeBudget = ROUTES_PER_FRAME;
		for (const [id, g] of nodeEls) {
			const p = posOf(id);
			if (p) setAttr(g, "transform", `translate(${p.x},${p.y})`);
		}
		for (const [cid, g] of bubbleEls) {
			const b = rBubbles.get(cid);
			if (b) setAttr(g, "transform", `translate(${b.x},${b.y})`);
		}
		for (const [cid, g] of hullEls) {
			const u = units.get(cid);
			if (u) setAttr(g, "transform", `translate(${u.x ?? 0},${u.y ?? 0})`);
		}
		if (radial) {
			// Radial's chords aren't bundled: nothing owed from a Force deferral.
			bundleWaiting = false;
			drawRadialEdges();
			if (freshMount && !mountIncomplete) {
				freshMount = false;
				reveal();
				svg.dataset["settled"] = settledNow(false) ? "1" : "0";
			}
			return;
		}
		// A fresh force map (a load or a layout switch): this task mounted it (hidden);
		// its edges bundle in the next frame, which then shows it, so neither task is long.
		if (firstBundle) {
			// Still mounting (hidden): lodPass schedules the next frame's pass, which comes back here.
			if (mountIncomplete) return;
			firstBundle = false;
			requestAnimationFrame(() => {
				routeBudget = ROUTES_PER_FRAME;
				// Its bundle comes from the worker when it can (the reply shows the map).
				bundleViaWorker = true;
				draw();
				bundleViaWorker = false;
				// Bundled here, nothing queued past the budget: show it now (else drainRoutes does).
				if (!bundlePending && !routeQueue.size) drainRoutes();
			});
			return;
		}
		const hot = layoutHot();
		// Not settled while elements or routes are still on their way in over frames.
		svg.dataset["settled"] = settledNow(hot) ? "1" : "0";
		if (!hot && !bundleDirty) return;
		// Bundle once the render set and the zoom hold still. Mid-glide (a jump, a centring)
		// the zoom changes every frame and a bundle is routed for one zoom; while a mount goes
		// on over frames, every pass changes the render set. Each time, the bundle in flight was
		// dropped and every edge packed here again (~5-20ms a time on a 4-core box: a far jump's
		// long tasks right after a load). The edges keep their routes until the glide's last
		// pass, or the mount's, bundles them.
		if (!hot && bundling && bundleDeferred()) {
			bundleDirty = true;
			bundleWaiting = true;
			routeEarly();
			return;
		}
		bundleWaiting = false;
		const groupCentres = mode === "flat" ? flatGroupCentres() : null;
		if (mode !== "tree" || !bundling || hot) backbone = null;
		else freshBackbone();
		// Overview-sized render sets are bundled whole (mounted or not) and cached
		// per render set + layout + zoom bucket, so panning — which only mounts and
		// unmounts edges — reuses the routes instead of re-bundling.
		const whole = !hot && bundling && edgeCache.list.length <= EDGE_BUDGET && rNodes.size <= WHOLE_BUNDLE_NODES;
		const cacheKey = `${edgeCache.sig}#${posVersion}#${mode}`;
		if (whole && bundleCache?.key === cacheKey && Math.abs(Math.log(view.k / bundleK)) <= Math.log(1.4)) {
			for (const [key, entry] of edgeEls) applyRoute(entry, bundleCache.res.paths.get(key), bundleCache.res.mids.get(key));
			earlyPending = null;
			if (earlyDrawn) drawMarks(bundleCache.res);
			if (!routeQueue.size) dropRetired();
			bundleDirty = false;
			return;
		}
		bundleCache = null;
		const packT0 = performance.now();
		const inputs = bundleInputs(whole ? edgeCache.list : [...edgeEls.values()].map((e) => e.edge), groupCentres);
		if (hot || !bundling) {
			clearTies();
			dropRetired();
			// Straight lines drawn now win over any bundled route still queued.
			routeQueue.clear();
			for (const inp of inputs) {
				const entry = edgeEls.get(inp.key)!;
				if (!entry) continue;
				setAttr(entry.el, "d", straightPath(inp.a, inp.b, !hot && inp.arrow ? 6 / view.k : 0));
				setStyle(entry.el, "stroke-width", inp.strands > 1 ? `calc(var(--sw, 1px) * ${1 + Math.log2(inp.strands)})` : "");
				if (entry.label) {
					setStyle(entry.label, "display", entry.edge.weight >= 2 ? "" : "none");
					setAttr(entry.label, "x", String((inp.a.x + inp.b.x) / 2));
					setAttr(entry.label, "y", String((inp.a.y + inp.b.y) / 2));
				}
			}
			svg.dataset["bundles"] = "0";
			setScreenUnits();
			if (!hot) bundleDirty = false;
			return;
		}
		const t0 = performance.now();
		setScreenUnits();
		const opts = bundleOpts(view.k);
		// A fresh map's first bundle (~30ms of routing at 5k) is computed in the worker.
		// Every bundle goes to the worker when there is one (a re-bundle mid zoomed-pan was
		// ~60ms of routing at 5k on a 4-core box); the edges keep their routes until it lands.
		if (!bundleHere && startMemberWorker() && memberWorker) {
			const token = `${cacheKey}#${view.k}#${edgeEls.size}`;
			try {
				const wire = packInputs(inputs);
				(fastWorker ?? memberWorker).postMessage({ bundle: token, wire, opts } satisfies BundleJob, transferables(wire));
				edgeCost.pack = performance.now() - packT0;
				bundlePending = { token, whole, cacheKey, t0 };
				bundleDirty = false;
				if (bundleTimer) clearTimeout(bundleTimer);
				bundleTimer = setTimeout(bundleLost, BUNDLE_WAIT_MS);
				return;
			} catch {
				/* not cloneable: bundle here */
			}
		}
		applyBundle(bundleEdges(inputs, opts), whole, cacheKey, t0);
	}

	/** The backbone over the cluster discs, rebuilt only when they moved. */
	function freshBackbone(): void {
		if (backbone && backboneVersion === posVersion) return;
		backbone = buildBackbone([...units.values()].map((u) => ({ id: u.id, x: u.x ?? 0, y: u.y ?? 0, R: u.R })));
		backboneVersion = posVersion;
	}
	function bundleInputs(edges: readonly RenderEdge[], groupCentres: Map<string, { x: number; y: number; R: number }> | null): BundleInput[] {
		const inputs: BundleInput[] = [];
		for (const edge of edges) {
			const a = bundleEnd(edge.a, groupCentres);
			const b = bundleEnd(edge.b, groupCentres);
			const arrow = edge.relation !== null && edge.relation !== "references";
			// Overview bubble ↔ bubble edges converge on their super-group's hub.
			const viaHub = edge.a.kind === "bubble" && edge.b.kind === "bubble";
			if (a && b) inputs.push({ key: edge.key, a, b, strands: Math.min(edge.weight, MAX_STRANDS), arrow, weight: edge.weight, viaHub });
		}
		return inputs;
	}
	/** Lane gaps, arrowheads and ties are sized in screen px at zoom k. */
	function bundleOpts(k: number): BundleJob["opts"] {
		return { gap: 3.2 / k, arrowSize: 6 / k, trunkWidth: 18 / k, tiePad: 3.5 / k, backbone };
	}

	/**
	 * What routing has cost the main thread here, in ms: packing the last bundle, applying it, and
	 * the longest GPU sync slice since (null until one has been measured). A load measures all three.
	 */
	const edgeCost: { pack: number | null; apply: number | null; sync: number | null } = { pack: null, apply: null, sync: null };
	/** Early edges only where each of those steps fits in a 60fps frame. */
	const EARLY_STEP_MS = 16;
	/** This glide's choice: made once, when it first has edges to route and all costs are known, and kept to its end. */
	let glideEarly: boolean | null = null;
	let glideK = 1;
	let glideUntil = 0;
	/** For the e2e and the bench: force the choice (null: decide by cost). */
	let forceEarly: boolean | null = null;
	/** For the e2e: glides this long, so what happens during one doesn't hang on the box's load. */
	let forceGlideMs: number | null = null;
	/** Can this machine route mid-glide without a stall? null while a step has not been measured. */
	function earlyAffordable(): boolean | null {
		// (SVG-painted edges, on a software rasteriser: never. Each route there is a DOM path.)
		if (!virtualEdges()) return false;
		const { pack, apply, sync } = edgeCost;
		if (pack === null || apply === null || sync === null) return null;
		return Math.max(pack, apply, sync) <= EARLY_STEP_MS;
	}
	/** Less of the glide left than this: the bundle at its end is as soon. */
	const EARLY_MIN_LEFT_MS = 60;
	let earlyRaf = 0;
	let earlySeq = 0;
	let earlyPending: { token: string; run: number; posVersion: number } | null = null;
	/** The ties on show are early routes' (no trunk counts), not the last whole bundle's. */
	let earlyDrawn = false;
	/**
	 * Edges during a glide. The bundle at its end is the one that counts (see draw); on top
	 * of it, a glide may route the edges a pass just added once, in the worker and for the
	 * zoom it will END at, so an opened cluster shows its edges while the view still moves.
	 * (Routed for the zoom of the moment, the routes were stale a frame later.) It touches
	 * routes and ties only: labels are DOM, and wait for the end like the final bundle.
	 */
	function routeEarly(): void {
		if (!animating || earlyRaf || edgeHalfDue || radial || mode !== "tree") return;
		if (glideEarly === null) {
			glideEarly = forceEarly ?? earlyAffordable();
			if (glideEarly !== null) svg.dataset["glideEdges"] = glideEarly ? "early" : "late";
		}
		if (glideEarly === false) return;
		// In a frame of its own: the pass that added the edges was this frame's work.
		earlyRaf = requestAnimationFrame(() => {
			earlyRaf = 0;
			if (!animating || edgeHalfDue || radial || mode !== "tree" || glideUntil - performance.now() < EARLY_MIN_LEFT_MS) return;
			// Not known yet what it costs here: ask again next frame (until then, as if late).
			if (glideEarly === null) return routeEarly();
			if (earlyPending?.posVersion === posVersion && earlyPending.run === animation) return;
			let missing = false;
			for (const { el } of edgeEls.values()) if (!el.getAttribute("d")) missing = true;
			const worker = fastWorker ?? memberWorker;
			if (!missing || !worker) return;
			const packT0 = performance.now();
			freshBackbone();
			const token = `early#${++earlySeq}`;
			try {
				const wire = packInputs(bundleInputs([...edgeEls.values()].map((e) => e.edge), null));
				worker.postMessage({ bundle: token, wire, opts: bundleOpts(glideK) } satisfies BundleJob, transferables(wire));
				edgeCost.pack = performance.now() - packT0;
				earlyPending = { token, run: animation, posVersion };
			} catch {
				/* not cloneable: the bundle at the glide's end routes them */
			}
		});
	}
	function applyEarly(res: BundleResult): void {
		clearTies();
		earlyDrawn = true;
		let missing = false;
		for (const [key, { el }] of edgeEls) {
			const d = res.paths.get(key);
			if (d) setAttr(el, "d", d);
			else if (!el.getAttribute("d")) missing = true;
		}
		drawTies(res);
		// The layer itself keeps the old strokes until the new ones are uploaded.
		if (!missing) dropRetired();
		else routeEarly();
		svg.dataset["earlyRoutes"] = String(Number(svg.dataset["earlyRoutes"] ?? 0) + 1);
	}

	/** A bundle now would be superseded by the next pass's (a view glide, a mount over frames): see draw. */
	function bundleDeferred(): boolean {
		return animating || mountIncomplete;
	}

	/**
	 * Edges that left the render set but are still drawn: the ones replacing them have no
	 * route until their bundle is in, so taking these away at once left the view with no
	 * edges for a frame or more at a jump's end. They go when the new routes land.
	 */
	const retiredEdges = new Set<EdgeEl>();
	function retireEdge(el: EdgeEl): void {
		// Radial routes its edges in the same task, and a hidden map has nothing to keep on show.
		if (radial || freshMount || !el.getAttribute("d")) el.remove();
		else retiredEdges.add(el);
	}
	function dropRetired(): void {
		for (const el of retiredEdges) el.remove();
		retiredEdges.clear();
	}
	/** The last bundle's cable-ties and trunk counts, kept until the next one's replace them. */
	function clearTies(): void {
		tiesG.innerHTML = "";
		for (const t of trunkLabels) t.remove();
		trunkLabels = [];
	}

	/** A worker bundle that never came back: route the edges here. */
	function bundleLost(): void {
		if (bundleTimer) clearTimeout(bundleTimer);
		bundleTimer = null;
		if (!bundlePending) return;
		bundlePending = null;
		bundleDirty = true;
		bundleViaWorker = false;
		bundleHere = true;
		draw();
		bundleHere = false;
		if (!routeQueue.size) drainRoutes();
	}

	/** Cable-ties: every tie in two paths (dark band + light core), not one element per tie. */
	function drawTies(res: BundleResult): void {
		if (res.ties.length === 0) return;
		const seg = res.ties.map((t) => `M${t.x1.toFixed(1)},${t.y1.toFixed(1)}L${t.x2.toFixed(1)},${t.y2.toFixed(1)}`).join("");
		for (const cls of ["tie", "tie-core"]) {
			const path = document.createElementNS(SVG_NS, "path");
			path.classList.add(cls);
			path.setAttribute("d", seg);
			tiesG.append(path);
		}
	}

	/** A whole bundle's cable-ties and trunk counts, in place of those on show. */
	function drawMarks(res: BundleResult): void {
		clearTies();
		drawTies(res);
		for (const t of res.trunks) {
			const label = document.createElementNS(SVG_NS, "text");
			label.classList.add("weight", "trunk");
			label.textContent = String(t.count);
			label.setAttribute("x", String(t.x));
			label.setAttribute("y", String(t.y));
			labelsG.append(label);
			trunkLabels.push(label);
		}
		earlyDrawn = false;
	}

	/** Apply a bundle's routes, cable-ties and trunk counts (drawn here or by the worker). */
	function applyBundle(res: BundleResult, whole: boolean, cacheKey: string, t0: number): void {
		earlyPending = null;
		for (const [key, entry] of edgeEls) applyRoute(entry, res.paths.get(key), res.mids.get(key));
		// Routes over this frame's budget are still queued: drainRoutes drops them after the last.
		if (!routeQueue.size) dropRetired();
		if (whole) bundleCache = { key: cacheKey, res };
		drawMarks(res);
		svg.dataset["bundles"] = String(res.bundles);
		svg.dataset["bundleMs"] = (performance.now() - t0).toFixed(1);
		bundleDirty = false;
	}

	/**
	 * Radial edges: positions are fixed, so routes change only with the render
	 * set. Tree edges curve outward from the parent along the child's angle;
	 * cross links (and aggregated edges to wedge bubbles) bow toward the vault.
	 */
	/**
	 * A radial tree edge: a concept and its tree parent, or (aggregated) a
	 * domain and a collapsed wedge of its own sector.
	 */
	function radialTree(e: RenderEdge): boolean {
		if (!rl) return false;
		if (e.relation !== null) return isTreeEdge(rl, e.from, e.to);
		const [n, w] = e.a.kind === "bubble" ? [e.b, e.a] : [e.a, e.b];
		return n.kind !== "bubble" && w.kind === "bubble" && rl.depth.get(n.id) === 1 && w.id.startsWith(`@w:${n.id}:`);
	}

	function drawRadialEdges(): void {
		// Settled once a fresh map has mounted every element (it mounts hidden over a few frames).
		svg.dataset["settled"] = settledNow(false) ? "1" : "0";
		svg.dataset["bundles"] = "0";
		if (Math.abs(Math.log(view.k / bundleK)) > Math.log(1.4)) bundleDirty = true;
		if (!bundleDirty || !rl) return;
		setScreenUnits();
		tiesG.innerHTML = "";
		for (const t of trunkLabels) t.remove();
		trunkLabels = [];
		const end = (r: EndRef): P | null => (r.kind === "bubble" ? (rBubbles.get(r.id) ?? null) : (rl!.pos.get(r.id) ?? null));
		for (const entry of edgeEls.values()) {
			const e = entry.edge;
			const a = end(e.a);
			const b = end(e.b);
			if (!a || !b) continue;
			let d: string;
			entry.el.classList.toggle("tree", radialTree(e));
			entry.el.classList.toggle("cross", !radialTree(e));
			if (e.relation !== null && isTreeEdge(rl, e.from, e.to)) {
				const child = rl.parent.get(e.to) === e.from ? e.to : e.from;
				const [pa, pb] = child === e.to ? [a, b] : [b, a];
				d = curvePath(pa, treeControl(rl, child), pb);
			} else d = curvePath(a, crossControl(a, b), b);
			entry.el.setAttribute("d", d);
			entry.el.style.removeProperty("stroke-width");
			if (entry.label) {
				const m = crossControl(a, b, 1);
				const c = crossControl(a, b);
				// The quadratic's midpoint: halfway between the chord's midpoint and the control point.
				entry.label.setAttribute("x", String((m.x + c.x) / 2));
				entry.label.setAttribute("y", String((m.y + c.y) / 2));
				// Radial: counts sit on the wedge bubbles, not on every chord.
				entry.label.style.display = "none";
			}
		}
		bundleDirty = false;
	}

	function applyRoute(entry: { el: EdgeEl; label: SVGTextElement | null; edge: RenderEdge }, d: string | undefined, m: P | undefined): void {
		routeQueue.delete(entry);
		// Over this frame's budget: queued for the next (see drainRoutes).
		if (d && d !== entry.el.getAttribute("d")) {
			if (routeBudget <= 0) {
				routeQueue.set(entry, [d, m]);
				svg.dataset["settled"] = "0";
				if (!routeRaf) routeRaf = requestAnimationFrame(drainRoutes);
				return;
			}
			routeBudget--;
			entry.el.setAttribute("d", d);
		}
		setStyle(entry.el, "stroke-width", "");
		if (entry.label) {
			// Edges riding a backbone trunk are counted on the trunk instead.
			setStyle(entry.label, "display", m && entry.edge.weight >= 2 ? "" : "none");
			if (m) {
				setAttr(entry.label, "x", String(m.x));
				setAttr(entry.label, "y", String(m.y));
			}
		}
	}

	/** Screen-px sizing for strokes + weight labels at the current zoom. */
	function setScreenUnits(): void {
		bundleK = view.k;
		scheduleScreenUnits();
	}
	/** The zoom the screen-px units (--sw, the weight labels' font size) were last written for. */
	let unitsK = 0;
	/** A zoom animation or wheel gesture is under way. */
	function inMotion(): boolean {
		return animating || performance.now() < wheelUntil;
	}
	let unitsRaf = 0;
	/**
	 * Write the screen-px units for the current zoom (--sw, the weight labels' font size,
	 * Radial's --r1s). They are inherited by every element of the graph, so each write
	 * restyles all of them (~2.9k elements, 22-36ms on a 4-core box), which on top of an LOD
	 * pass was a far jump's long task. So: at rest, in a frame of their own; in a zoom's
	 * motion, only once the zoom has drifted 16x (see applyView: a far jump's ~12x glide
	 * writes none; units 200x stale on a deep zoom drew strokes hundreds of px wide and
	 * stalled a software rasteriser); a first write at once. The GPU edges use the exact zoom.
	 */
	function scheduleScreenUnits(): void {
		if (unitsK === 0) {
			applyScreenUnits();
			if (radial) radialScreenUnits(true);
			return;
		}
		if (unitsRaf || (unitsK === view.k && (!radial || r1sK === view.k))) return;
		unitsRaf = requestAnimationFrame(() => {
			unitsRaf = 0;
			if (inMotion() || !viewport) return;
			applyScreenUnits();
			if (radial) radialScreenUnits(true);
		});
	}
	function applyScreenUnits(): void {
		if (unitsK === view.k) return;
		unitsK = view.k;
		viewport.style.setProperty("--sw", `${1 / view.k}px`);
		labelsG.setAttribute("font-size", String(10 / view.k));
	}

	/** Edge legend: the relations of the rendered strands, canonical order first. */
	function updateLegend(): void {
		const rels = new Set<string>();
		for (const e of rEdges.values()) rels.add(e.rel);
		const order = Object.keys(RELATION_COLORS);
		const list = [...rels].sort((a, b) => {
			const ia = order.indexOf(a);
			const ib = order.indexOf(b);
			return (ia < 0 ? 1e3 : ia) - (ib < 0 ? 1e3 : ib) || a.localeCompare(b);
		});
		if (list.join("|") !== legend.map((l) => l.rel).join("|")) legend = list.map((rel) => ({ rel, color: colorForRelation(rel) }));
	}

	function onTick(): void {
		posVersion++;
		bundleDirty = true;
		scheduleDraw();
		// Nodes drift across the viewport boundary as the layout settles — keep the
		// rendered set in sync (throttled).
		scheduleLod();
	}

	function onSettled(): void {
		bundleDirty = true;
		if (mode === "flat" && !fitted) fitFlat();
		scheduleLod();
	}

	/** After the first flat settle: zoom out (not below 0.5, labels stay legible)
	 * if the spread-out layout overflows the viewport. */
	function fitFlat(): void {
		fitted = true;
		if (consumeCenter()) return;
		if (simNodeList.length === 0) return;
		let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const sn of simNodeList) {
			x0 = Math.min(x0, (sn.x ?? 0) - sn.cr);
			y0 = Math.min(y0, (sn.y ?? 0) - sn.cr);
			x1 = Math.max(x1, (sn.x ?? 0) + sn.cr);
			y1 = Math.max(y1, (sn.y ?? 0) + sn.cr);
		}
		const w = svgW();
		const h = svgH();
		const fit = Math.min(w / (x1 - x0), h / (y1 - y0)) * 0.95;
		if (fit >= view.k) return;
		const k = Math.max(0.5, fit);
		animateView(w / 2 - ((x0 + x1) / 2) * k, h / 2 - ((y0 + y1) / 2) * k, k);
	}

	// ----------------------------------------------------- hover / tooltip

	function showTooltip(ev: PointerEvent, text: string): void {
		tooltip = { text, x: ev.clientX + 12, y: ev.clientY + 12, visible: true };
	}
	function hideTooltip(): void {
		tooltip = { ...tooltip, visible: false };
	}

	function setHover(id: string | null): void {
		hovered = id;
		reapplyHover();
	}

	// Apply the current `hovered` highlight to whatever elements are mounted now
	// (called on hover changes AND after each LOD pass, so re-mounted neighbours
	// pick up their highlight classes).
	function reapplyHover(): void {
		if (hovered === null) {
			svg.classList.remove("hovering");
			for (const g of nodeEls.values()) g.classList.remove("active", "nbr");
			for (const { el } of edgeEls.values()) el.classList.remove("hl");
			return;
		}
		svg.classList.add("hovering");
		const nbrs = adj.get(hovered) ?? new Set<string>();
		for (const [nid, g] of nodeEls) {
			g.classList.toggle("active", nid === hovered);
			g.classList.toggle("nbr", nid !== hovered && nbrs.has(nid));
		}
		for (const { el, edge } of edgeEls.values()) {
			const on = edge.relation !== null && (edge.from === hovered || edge.to === hovered);
			el.classList.toggle("hl", on);
			if (on) appendEdge(el);
		}
	}

	// Selected node: its edges trace through their bundles in the accent colour.
	function reapplySelected(): void {
		for (const [nid, g] of nodeEls) {
			g.classList.toggle("selected", nid === selectedId);
			g.classList.toggle("on-path", pathShown.includes(nid) && nid !== selectedId);
		}
		// Radial: the selection's path to the vault (tree edges between
		// consecutive path concepts, the domain's spoke, the vault tile) in pink.
		for (const { el, edge } of edgeEls.values()) {
			const on = selectedId !== null && edge.relation !== null && (edge.from === selectedId || edge.to === selectedId);
			const onPath = edge.relation !== null && pathHops.has(`${edge.from}|${edge.to}`) && rl !== null && isTreeEdge(rl, edge.from, edge.to);
			el.classList.toggle("sel", on);
			el.classList.toggle("path", onPath);
			if (on || onPath) appendEdge(el);
		}
		for (const [id, line] of spokeEls) line.classList.toggle("path", pathIds[0] === id);
		vaultEl?.classList.toggle("path", pathIds.length > 0);
		svg.dataset["path"] = pathIds.join(",");
		drawPathGap();
	}

	/** A long path's collapsed middle: a dashed pink jump from the domain to the first shown concept, labelled "… N hops". */
	function drawPathGap(): void {
		const key = pathGap && rl ? `${pathGap.from}|${pathGap.to}|${pathGap.skipped}` : "";
		// Only when the gap changed (or its element was cleared with the DOM), not on every LOD pass.
		if (key === pathGapKey && (key === "" || pathGapEl?.isConnected)) return;
		pathGapKey = key;
		pathGapEl?.remove();
		pathGapEl = null;
		svg.dataset["pathGap"] = pathGap ? String(pathGap.skipped) : "";
		if (!pathGap || !rl) return;
		const a = rl.pos.get(pathGap.from);
		const b = rl.pos.get(pathGap.to);
		if (!a || !b) return;
		const g = document.createElementNS(SVG_NS, "g");
		g.classList.add("path-gap");
		const line = document.createElementNS(SVG_NS, "path");
		line.setAttribute("d", curvePath(a, crossControl(a, b, 0.9), b));
		const label = document.createElementNS(SVG_NS, "text");
		const m = crossControl(a, b, 0.95);
		label.setAttribute("x", String(m.x));
		label.setAttribute("y", String(m.y));
		label.textContent = `… ${pathGap.skipped} hops`;
		g.append(line, label);
		edgesG.append(g);
		pathGapEl = g;
	}

	// ----------------------------------------------------- sticky click focus

	// Apply the sticky-focus dim to whatever elements are mounted now (called on
	// focus changes AND after each LOD pass, so re-mounted neighbours keep the
	// right opacity). Independent of hover — both can be active at once.
	function reapplyFocus(): void {
		if (focused === null) {
			svg.classList.remove("focusing");
			for (const g of nodeEls.values()) g.classList.remove("dim", "focused");
			for (const g of bubbleEls.values()) g.classList.remove("dim");
			for (const { el } of edgeEls.values()) el.classList.remove("dim");
			return;
		}
		svg.classList.add("focusing");
		for (const [nid, g] of nodeEls) {
			g.classList.toggle("dim", isDimmed(nid, focusReveal));
			g.classList.toggle("focused", nid === focused);
		}
		for (const g of bubbleEls.values()) g.classList.add("dim");
		for (const { el, edge } of edgeEls.values()) {
			el.classList.toggle("dim", edge.relation === null || isEdgeDimmed(edge.from, edge.to, focused));
		}
	}

	// Set (or clear) the sticky focus. Recomputes the reveal set, then refilters
	// so newly-revealed off-type neighbors appear, and re-applies the dim.
	// Clicking the already-focused node clears it.
	function setFocus(id: string | null): void {
		const next = id !== null && id === focused ? null : id;
		if (next === focused) return;
		focused = next;
		focusReveal = focusRevealSet(next, graph.edges);
		// Flat: the reveal set changes which nodes belong in the sim, so relayout.
		// Tree: positions are independent of the filter — just refilter + LOD.
		if (mode === "flat" && !radial) renderGraph();
		else {
			refilter();
			lodPass();
		}
	}

	// ------------------------------------------------- node drag + click

	function attachNodeEvents(g: SVGGElement, id: string): void {
		g.addEventListener("pointerenter", () => setHover(id));
		g.addEventListener("pointerleave", () => setHover(null));

		g.addEventListener("pointerdown", (ev) => {
			ev.stopPropagation();
			g.setPointerCapture(ev.pointerId);
			const start = [ev.clientX, ev.clientY];
			let moved = false;
			let last: P | null = null;

			const onMove = (mv: PointerEvent): void => {
				if (!moved && Math.hypot(mv.clientX - start[0]!, mv.clientY - start[1]!) < 4) return;
				// Radial positions are the layout itself: a drag doesn't move (or pin) a node.
				if (radial) {
					moved = true;
					return;
				}
				if (!moved) {
					moved = true;
					dragging = true;
					if (mode === "flat") sim?.alphaTarget(0.3).restart();
				}
				const [gx, gy] = toGraphCoords(mv.clientX, mv.clientY);
				last = { x: gx, y: gy };
				if (mode === "flat") {
					const sn = simNodes.get(id);
					if (sn) {
						sn.fx = gx;
						sn.fy = gy;
					}
				} else {
					// Tree: members aren't simulated — move the cached local position.
					const cid = index.clusterOf.get(id)!;
					const u = units.get(cid)!;
					ensureLocal(cid).set(id, { x: gx - (u.x ?? 0), y: gy - (u.y ?? 0) });
					posVersion++;
					bundleDirty = true;
					scheduleDraw();
				}
			};
			const onUp = (): void => {
				g.removeEventListener("pointermove", onMove);
				g.removeEventListener("pointerup", onUp);
				g.removeEventListener("pointercancel", onUp);
				if (moved && radial) return;
				if (moved) {
					dragging = false;
					// ANCHOR: keep the node at its drop point and persist it per-vault.
					let ax = last?.x ?? 0;
					let ay = last?.y ?? 0;
					if (mode === "flat") {
						sim?.alphaTarget(0);
						const sn = simNodes.get(id);
						if (sn) {
							ax = sn.fx ?? sn.x ?? 0;
							ay = sn.fy ?? sn.y ?? 0;
							sn.fx = ax;
							sn.fy = ay;
						}
					}
					anchors = setAnchor(anchors, id, { x: ax, y: ay });
					anchorsVersion++;
					saveAnchors();
					g.classList.add("pinned");
					bundleDirty = true;
					scheduleDraw();
				} else {
					// A click (no drag): open the concept panel AND toggle sticky focus
					// on this node (clicking the focused node again clears it).
					setFocus(id);
					onselect(id);
				}
			};
			g.addEventListener("pointermove", onMove);
			g.addEventListener("pointerup", onUp);
			g.addEventListener("pointercancel", onUp);
		});
	}

	// A bubble: click expands (zooms in so the cluster opens); drag moves the
	// whole cluster disc (pinned + persisted like a node anchor).
	function attachBubbleEvents(g: SVGGElement, cid: string): void {
		g.addEventListener("pointerdown", (ev) => {
			ev.stopPropagation();
			g.setPointerCapture(ev.pointerId);
			const start = [ev.clientX, ev.clientY];
			const u = units.get(cid)!;
			let moved = false;
			const onMove = (mv: PointerEvent): void => {
				if (!moved && Math.hypot(mv.clientX - start[0]!, mv.clientY - start[1]!) < 4) return;
				if (radial) {
					moved = true;
					return;
				}
				if (!moved) {
					moved = true;
					dragging = true;
					topSim?.alphaTarget(0.3).restart();
				}
				const [gx, gy] = toGraphCoords(mv.clientX, mv.clientY);
				const isResidual = rBubbles.get(cid)?.residual ?? false;
				u.fx = gx;
				u.fy = isResidual ? gy + u.R : gy;
			};
			const onUp = (): void => {
				g.removeEventListener("pointermove", onMove);
				g.removeEventListener("pointerup", onUp);
				g.removeEventListener("pointercancel", onUp);
				if (moved && radial) return;
				if (moved) {
					dragging = false;
					topSim?.alphaTarget(0);
					anchors = setAnchor(anchors, cid, { x: u.fx ?? u.x ?? 0, y: u.fy ?? u.y ?? 0 });
					anchorsVersion++;
					saveAnchors();
				} else {
					expandCluster(cid);
				}
			};
			g.addEventListener("pointermove", onMove);
			g.addEventListener("pointerup", onUp);
			g.addEventListener("pointercancel", onUp);
		});
	}

	/** Open a cluster: it jumps the budget queue and the view zooms in on it. */
	export function expandCluster(cid: string): void {
		const u = units.get(cid);
		if (!u) return;
		const rect = svg.getBoundingClientRect();
		const k = expandScaleFor(u.R, view.k);
		manualOpen.set(cid, k);
		animateView(rect.width / 2 - (u.x ?? 0) * k, rect.height / 2 - (u.y ?? 0) * k, k);
		// Its pass goes in the next frame, not after the glide's throttle: it asks for the
		// cluster's layout (when not cached) and opens it as soon as that can be.
		lastLod = -Infinity;
		lodNextFrame();
	}

	// ------------------------------------------------------------ pan + zoom

	function onSvgPointerDown(ev: PointerEvent): void {
		if (ev.button !== 0) return;
		svg.classList.add("panning");
		svg.setPointerCapture(ev.pointerId);
		const [sx, sy] = [ev.clientX, ev.clientY];
		let [px, py] = [ev.clientX, ev.clientY];
		let moved = false;
		const onMove = (mv: PointerEvent): void => {
			if (!moved && Math.hypot(mv.clientX - sx, mv.clientY - sy) >= 4) moved = true;
			view.x += mv.clientX - px;
			view.y += mv.clientY - py;
			[px, py] = [mv.clientX, mv.clientY];
			applyView();
		};
		const onUp = (): void => {
			svg.classList.remove("panning");
			svg.removeEventListener("pointermove", onMove);
			svg.removeEventListener("pointerup", onUp);
			svg.removeEventListener("pointercancel", onUp);
			// A click on empty canvas (no pan) clears any sticky focus. Node clicks
			// stopPropagation on pointerdown, so this only fires for the background.
			if (!moved && focused !== null) setFocus(null);
		};
		svg.addEventListener("pointermove", onMove);
		svg.addEventListener("pointerup", onUp);
		svg.addEventListener("pointercancel", onUp);
	}

	function onWheel(ev: WheelEvent): void {
		ev.preventDefault();
		const rect = svg.getBoundingClientRect();
		const cx = ev.clientX - rect.left;
		const cy = ev.clientY - rect.top;
		const k = Math.min(8, Math.max(radial ? minK : 0.12, view.k * Math.exp(-ev.deltaY * 0.0022)));
		// Keep the point under the cursor fixed.
		view.x = cx - ((cx - view.x) / view.k) * k;
		view.y = cy - ((cy - view.y) / view.k) * k;
		view.k = k;
		wheelUntil = performance.now() + WHEEL_SETTLE_MS;
		applyView();
		onZoomed();
	}

	// Semantic zoom: if this zoom crossed a LOD tier (auto mode), re-include/
	// exclude the affected type(s). Flat: a gentle relayout; tree: positions don't
	// depend on the filter, so only the eligible set changes.
	function onZoomed(): void {
		if (!recomputeLod()) return;
		if (mode === "flat" && !radial) renderGraph(true);
		else {
			refilter();
			scheduleLod();
		}
	}

	/**
	 * Reset the layout (exported: the "Reset graph" control calls via bind:this).
	 * Clears every persisted anchor (and the cached cluster map) for this vault,
	 * un-pins all nodes so they're free again, then re-runs the layout from
	 * scratch. Type prefs are reset by the parent (+page.svelte) alongside this.
	 */
	/** The clustered layout's discs (centre + footprint radius), for the bench e2e's overlap check. */
	export function clusterDiscs(): Array<{ id: string; x: number; y: number; R: number }> {
		return [...units.values()].map((u) => ({ id: u.id, x: u.x ?? 0, y: u.y ?? 0, R: u.R }));
	}

	export function resetGraph(): void {
		anchors = {};
		anchorsVersion++;
		prefs.remove("graph.anchors", vaultId);
		if (typeof localStorage !== "undefined") {
			try {
				localStorage.removeItem(anchorStorageKey(vaultId));
				localStorage.removeItem(layoutKey());
			} catch {
				/* ignore storage errors */
			}
		}
		// Un-pin every sim node (the cached ones too: Reset in Radial must not
		// leave Force pins waiting in memory) and drop the pinned cue.
		clearAnchorsFromNodes(simNodeList);
		clearAnchorsFromNodes([...simNodes.values()]);
		clearAnchorsFromNodes([...units.values()]);
		for (const g of nodeEls.values()) g.classList.remove("pinned");
		// Clear any sticky focus so the dim + off-type reveal don't survive a reset.
		focused = null;
		centerHold = null;
		focusReveal = new Set();
		manualOpen.clear();
		setExpandPolicy("auto");
		// Re-layout from scratch (a re-index too: the radial wedges live in `units`).
		units = new Map();
		forceUnits = new Map();
		builtFor = { ...builtFor, layout: null };
		fitted = false;
		clearLocal();
		renderGraph();
	}

	/**
	 * Sticky-focus `id` and centre it (exported: the workspace calls it when
	 * the ego view closes, so the graph opens on the concept you were on).
	 * Never toggles an existing focus off.
	 */
	export function focusOn(id: string): void {
		if (!nodeById.has(id)) return;
		if (focused !== id) setFocus(id);
		panTo(id);
	}

	/** Pan/zoom so `id` is centered (exported: parents call via bind:this). In the
	 * clustered layout this also zooms far enough for its cluster to open. */
	export function panTo(id: string): void {
		// The layout is still on its way (the worker's structure, a hidden settle or mount):
		// pan once it is in, instead of dropping the request.
		// So is a new graph not rendered yet (a save's refresh: the prop lands a tick before
		// the re-render, and a big vault's structure comes from the worker after that): any
		// position now is the old map's.
		if (builtFor.graph !== graph || ((structureWaiting || treeSettling || freshMount) && !posOf(id))) {
			pendingCenter = id;
			return;
		}
		// Explicit navigation retargets the hold (or drops it when `id` has no
		// position), so a resize can't pan back to an older target.
		centerHold = posOf(id) ? id : null;
		centreOn(id);
		// Its first pass ~50ms into the glide, when the ease-out has already zoomed in far enough
		// for the cluster to open (a pass in the first frame is too early, and would hold the
		// next one back a whole LOD_ANIM_MS).
		lastLod = performance.now() - LOD_ANIM_MS + 50;
		if (lodTimer) clearTimeout(lodTimer);
		lodTimer = null;
		scheduleLod();
	}

	/** Animate the view so `id` is centred; leaves the hold alone (resize re-centres). */
	function centreOn(id: string): void {
		const p = posOf(id);
		if (!p) return;
		const rect = svg.getBoundingClientRect();
		let targetK = Math.max(view.k, 1);
		if (mode === "tree") {
			const cid = index.clusterOf.get(id);
			const u = cid ? units.get(cid) : undefined;
			if (u && u.size > 1) targetK = Math.max(targetK, radial ? radialCentreScale(u.R, view.k) : expandScaleFor(u.R, view.k));
		}
		const tx = rect.width / 2 - p.x * targetK;
		const ty = rect.height / 2 - p.y * targetK;
		animateView(tx, ty, targetK);
	}

	/** Bumped per animation: a newer one (e.g. a re-centre) cancels the older. */
	let animation = 0;
	function animateView(tx: number, ty: number, tk: number): void {
		// (A re-centre mid-glide keeps the choice: a move never changes its mind.)
		if (!animating) {
			glideEarly = null;
			svg.dataset["glideEdges"] = "late";
		}
		animating = true;
		glideK = tk;
		const run = ++animation;
		const from = { ...view };
		const t0 = performance.now();
		const dur = forceGlideMs ?? 380;
		glideUntil = t0 + dur;
		const step = (t: number): void => {
			if (run !== animation) return;
			const p = Math.min(1, (t - t0) / dur);
			const e = 1 - (1 - p) ** 3; // ease-out cubic
			view.x = from.x + (tx - from.x) * e;
			view.y = from.y + (ty - from.y) * e;
			view.k = from.k + (tk - from.k) * e;
			applyView();
			if (p < 1) requestAnimationFrame(step);
			else {
				animating = false;
				onZoomed();
				// The pass the animation held back (see scheduleLod).
				scheduleLod();
			}
		};
		requestAnimationFrame(step);
	}

	// ------------------------------------------------------------ lifecycle

	$effect(() => {
		// One-time SVG scaffolding (defs + viewport groups). Emphasis (selected /
		// hovered / focused) is a stroke ring, not a filter, so no pan frame
		// re-rasters a blur. Arrowheads are drawn into each edge's path
		// (chevron), not as markers.
		svg.innerHTML = `<defs></defs>`;
		viewport = document.createElementNS(SVG_NS, "g");
		backG = document.createElementNS(SVG_NS, "g");
		backG.classList.add("radial-back");
		hullsG = document.createElementNS(SVG_NS, "g");
		edgesG = document.createElementNS(SVG_NS, "g");
		tiesG = document.createElementNS(SVG_NS, "g");
		nodesG = document.createElementNS(SVG_NS, "g");
		labelsG = document.createElementNS(SVG_NS, "g");
		hullsG.classList.add("hulls");
		edgesG.classList.add("edges");
		tiesG.classList.add("ties");
		labelsG.classList.add("weights");
		viewport.append(backG, hullsG, edgesG, tiesG, nodesG, labelsG);
		svg.append(viewport);
		// The GPU edge layer (falls back to the SVG painting its paths without WebGL2).
		edgeLayer = new EdgeLayer(edgeCanvas);
		// On a CPU rasteriser (SwiftShader, llvmpipe: CI, a GPU-less box) every canvas frame is
		// software-drawn, slower than the SVG's own paint: the SVG paints the edges there.
		if (!edgeLayer.ok || edgeLayer.software) {
			edgeLayer.dispose();
			edgeLayer = null;
		}
		svg.classList.toggle("gl-edges", edgeLayer !== null);
		// What the edges are drawn over (Radial's sectors, rings, spokes and vault tile; Force's
		// hulls) moves to an SVG under the edge canvas, so the edges still paint on top of it.
		// Its viewport follows the main one: the same transform and style (--sw, the hidden mount).
		underSvg.innerHTML = "";
		underViewport = null;
		if (edgeLayer) {
			underViewport = document.createElementNS(SVG_NS, "g");
			// Force's hulls (what its GPU-drawn edges go over); Radial's backdrop stays at the bottom
			// of the main SVG, under its SVG-painted chords (nothing moves on a layout switch).
			underViewport.append(hullsG);
			underSvg.append(underViewport);
			underViewport.setAttribute("style", viewport.getAttribute("style") ?? "");
		}
		edgeWatch = edgeLayer ? new MutationObserver(() => scheduleEdges(true)) : null;
		// The viewport's style: --sw (a uniform in the shader: no re-read) and the hidden mount.
		const viewWatch = new MutationObserver(() => {
			underViewport?.setAttribute("style", viewport.getAttribute("style") ?? "");
			// Hidden with the map at once (a layout switch hides it before its next frame): the
			// canvas would otherwise show the old map's edges over it until its next draw.
			edgeCanvas.style.visibility = viewport.style.visibility;
			scheduleEdges(false);
		});
		// The theme (<html data-theme>, or the OS colour scheme): every edge colour is a theme
		// variable, so a switch re-reads them (the theme is part of each style key).
		const themeWatch = new MutationObserver(() => retheme());
		const scheme = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
		const retheme = (): void => {
			edgeTheme = themeKey();
			scheduleEdges(true);
		};
		// The browser can take the context away (a driver reset, a GPU switch, too many
		// contexts): the SVG paints the edges again, so they are never lost until a reload.
		const contextLost = (e: Event): void => {
			e.preventDefault();
			edgeWatch?.disconnect();
			edgeWatch = null;
			if (edgeRaf) cancelAnimationFrame(edgeRaf);
			edgeRaf = 0;
			edgeLayer = null;
			edgeCanvas.style.visibility = "hidden";
			svg.classList.remove("gl-edges");
			// The style probes (with their edge classes) go: the SVG's own paths come back.
			for (const pr of styleProbes.values()) pr.remove();
			styleProbes.clear();
			// Force's edges were virtual: mount them again as SVG paths (the next pass).
			if (vEdges.size) {
				for (const { el, label } of edgeEls.values()) {
					el.remove();
					label?.remove();
				}
				edgeEls.clear();
				vEdges.clear();
				retiredEdges.clear();
				edgeCache = { sig: "", list: [] };
				bundleCache = null;
				bundleDirty = true;
				scheduleLod();
			}
		};
		// Hover over virtual edges: a hit-test over the layer's segments (once a frame),
		// firing the edge's own enter / move / leave handlers.
		let hoverEdge: VPath | null = null;
		let hoverEv: PointerEvent | null = null;
		let hoverRaf = 0;
		const leaveEdge = (ev: PointerEvent): void => {
			hoverEdge?.dispatch("pointerleave", ev);
			hoverEdge = null;
		};
		const hitEdge = (): void => {
			hoverRaf = 0;
			const ev = hoverEv;
			if (!ev || !edgeLayer || !virtualEdges() || svg.classList.contains("panning")) return;
			if ((ev.target as Element | null)?.closest?.("g.node, g.cluster")) return leaveEdge(ev);
			const [gx, gy] = toGraphCoords(ev.clientX, ev.clientY);
			const src = edgeLayer.hitSlot(gx, gy, 5 / view.k);
			// The last sync's edge, if it is still mounted (a filter may have removed it since).
			const next = src instanceof VPath && src.parent === vEdges ? src : null;
			if (next === hoverEdge) return next?.dispatch("pointermove", ev);
			leaveEdge(ev);
			hoverEdge = next;
			next?.dispatch("pointerenter", ev);
		};
		const onHoverMove = (ev: PointerEvent): void => {
			hoverEv = ev;
			if (!hoverRaf) hoverRaf = requestAnimationFrame(hitEdge);
		};
		const onHoverLeave = (ev: PointerEvent): void => {
			hoverEv = null;
			leaveEdge(ev);
		};
		svg.addEventListener("pointermove", onHoverMove);
		svg.addEventListener("pointerleave", onHoverLeave);
		// For the e2e: Force's virtual edges (classes and path data), null when the SVG has them.
		// For the e2e: what the hover hit-test finds at a client point.
		(svg as unknown as { __hit: (cx: number, cy: number) => unknown }).__hit = (cx, cy) => {
			const [gx, gy] = toGraphCoords(cx, cy);
			const src = edgeLayer?.hitSlot(gx, gy, 5 / view.k) ?? null;
			return { virtual: src instanceof VPath, key: src instanceof VPath ? src.dataset["key"] : null, top: document.elementFromPoint(cx, cy)?.tagName ?? null };
		};
		// For the e2e and the bench: force a glide's edges early or late, and what bundles cost here.
		(svg as unknown as { __glideEdges: (early: boolean | null, glideMs?: number) => typeof edgeCost }).__glideEdges = (early, glideMs) => {
			forceEarly = early;
			forceGlideMs = glideMs ?? null;
			return edgeCost;
		};
		(svg as unknown as { __edges: () => Array<{ cls: string; d: string | null; key: string }> | null }).__edges = () =>
			virtualEdges() ? [...vEdges].map((p) => ({ cls: p.classList.value, d: p.d, key: p.dataset["key"] ?? "" })) : null;
		edgeCanvas.addEventListener("webglcontextlost", contextLost);
		if (edgeLayer) {
			watchEdges();
			viewWatch.observe(viewport, { attributes: true, attributeFilter: ["style"] });
			themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
			scheme?.addEventListener("change", retheme);
		}
		applyView();

		let resizeTimer: ReturnType<typeof setTimeout> | null = null;
		const onResize = (): void => {
			if (resizeTimer) clearTimeout(resizeTimer);
			resizeTimer = setTimeout(() => {
				if (mode === "flat" && !radial) return renderGraph();
				if (radial && fitted) refreshRadialFit();
				scheduleLod();
			}, 200);
		};
		window.addEventListener("resize", onResize);
		// Keep the last navigated-to node centred while the canvas resizes (the
		// workspace opens its panel just after mount or a search). Any user
		// pan/zoom/click releases it; capture so node handlers stopping
		// propagation still count.
		const release = (): void => {
			centerHold = null;
		};
		svg.addEventListener("pointerdown", release, { capture: true });
		svg.addEventListener("wheel", release, { capture: true, passive: true });
		size = { w: svg.clientWidth, h: svg.clientHeight };
		const resizeObserver = new ResizeObserver(() => {
			const w = svg.clientWidth;
			const h = svg.clientHeight;
			if (w === size.w && h === size.h) return;
			size = { w, h };
			// The edge canvas is sized in its draw: redraw it at the new size (a panel opening
			// or closing resizes the graph without a pan or zoom to do it).
			scheduleEdges(false);
			if (centerHold !== null) centreOn(centerHold);
		});
		resizeObserver.observe(svg);
		// Escape clears sticky focus (only when it's active — otherwise let other
		// handlers, e.g. closing the concept panel, own the key).
		const onKeyDown = (ev: KeyboardEvent): void => {
			// An Escape another layer already handled (the ego view closing) isn't ours.
			if (ev.key === "Escape" && !ev.defaultPrevented && focused !== null) setFocus(null);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("resize", onResize);
			window.removeEventListener("keydown", onKeyDown);
			resizeObserver.disconnect();
			svg.removeEventListener("pointerdown", release, { capture: true });
			svg.removeEventListener("wheel", release, { capture: true });
			if (lodTimer) clearTimeout(lodTimer);
			cancelEdgeHalf();
			if (earlyRaf) cancelAnimationFrame(earlyRaf);
			if (movedTimer) clearTimeout(movedTimer);
			movedTimer = null;
			sim?.stop();
			topSim?.stop();
			memberWorker?.terminate();
			memberWorker = null;
			fastWorker?.terminate();
			fastWorker = null;
			urgentWorker?.terminate();
			urgentWorker = null;
			// A settle in flight or an idle prewarm must not outlive the graph.
			settleToken++;
			if (prewarmHandle && typeof cancelIdleCallback === "function") cancelIdleCallback(prewarmHandle);
			if (revealTimer) clearTimeout(revealTimer);
			edgeWatch?.disconnect();
			viewWatch.disconnect();
			themeWatch.disconnect();
			edgeCanvas.removeEventListener("webglcontextlost", contextLost);
			svg.removeEventListener("pointermove", onHoverMove);
			svg.removeEventListener("pointerleave", onHoverLeave);
			if (hoverRaf) cancelAnimationFrame(hoverRaf);
			scheme?.removeEventListener("change", retheme);
			edgeWatch = null;
			if (edgeRaf) cancelAnimationFrame(edgeRaf);
			if (edgeSyncTimer) clearTimeout(edgeSyncTimer);
			if (labelRaf) cancelAnimationFrame(labelRaf);
			labelRaf = 0;
			labelQueue = [];
			edgeLayer?.dispose();
			edgeLayer = null;
		};
	});

	// Re-render whenever the data or filters change. In auto mode, (re)seed the LOD
	// set from the current zoom first so the effective type set is fresh; entering
	// auto (e.g. after Reset) recomputes from scratch. In manual mode the
	// `enabledTypes` chips drive the filter directly.
	$effect(() => {
		void graph;
		void enabledTypes;
		void focusId;
		void filterMode;
		void registry;
		void layout;
		if (filterMode === "auto") {
			// Force a recompute from a cleared cache so switching into auto (or a data
			// change) always re-derives the tier for the current scale.
			lodTypes = new Set();
			recomputeLod();
		}
		const dataChanged = builtFor.graph !== graph || builtFor.registry !== registry || builtFor.layout !== layout;
		// Tree or radial layout + a filter-only change: no relayout, just refilter + LOD.
		if (!dataChanged && ((mode === "tree" && topSim) || (radial && rl))) {
			refilter();
			lodPass();
		} else renderGraph();
	});

	// Selection: highlight + force the node and its neighbours into the render set.
	$effect(() => {
		void selectedId;
		// Radial: the path to the vault joins the eligible set whatever its types.
		if (radial) untrack(refilter);
		reapplySelected();
		scheduleLod();
	});

	// Bundling toggled: re-route edges.
	$effect(() => {
		void bundling;
		bundleDirty = true;
		scheduleDraw();
	});
</script>

<div class="wrap">
	<svg class="under" bind:this={underSvg} aria-hidden="true"></svg>
	<canvas class="edges-gl" bind:this={edgeCanvas} aria-hidden="true"></canvas>
	<svg bind:this={svg} onpointerdown={onSvgPointerDown} onwheel={onWheel} role="application" aria-label="Concept graph"></svg>
	{#if empty}
		<div class="empty-hint">No nodes match the current filters.</div>
	{/if}
	<div class="top-left">
	{#if radialView}
		<span class="caption">Radial · domain sectors</span>
	{/if}
	{#if clustered}
		<div class="expand-ctl" role="group" aria-label="Cluster expansion">
			<button
				type="button"
				aria-pressed={expandPolicy === "all"}
				title="Open every cluster in view, up to the node budget (click again for automatic)"
				onclick={() => togglePolicy("all")}>Expand all</button
			>
			<button
				type="button"
				aria-pressed={expandPolicy === "none"}
				title="Show every cluster as a bubble; click one to open it (click again for automatic)"
				onclick={() => togglePolicy("none")}>Collapse all</button
			>
		</div>
	{/if}
	</div>
	{#if radialView}
		<ul class="edge-legend radial-legend" aria-label="Radial edges">
			<li><span class="swatch tree"></span>tree edge (nearest path to the vault)</li>
			<li><span class="swatch cross"></span>cross link</li>
			<li><span class="swatch path"></span>path from the selection to the vault</li>
		</ul>
	{:else if legend.length > 0}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrollable region on phones must be keyboard-reachable) -->
		<ul class="edge-legend" aria-label="Edge colours by relation" tabindex="0">
			{#each legend as l (l.rel)}
				<li><span class="swatch" style="background:{l.color}"></span>{l.rel.replaceAll("_", " ")}</li>
			{/each}
		</ul>
	{/if}
	{#if tooltip.visible}
		<div class="tooltip" style="left:{tooltip.x}px;top:{tooltip.y}px">{tooltip.text}</div>
	{/if}
</div>

<style>
	.wrap {
		position: relative;
		width: 100%;
		height: 100%;
		/* The specimen plate: nodes sit on a fixed 32px hairline grid (on the wrapper,
		   under both the GPU edge layer and the SVG). */
		background-color: var(--bg-deep);
		background-image:
			linear-gradient(var(--grid) 1px, transparent 1px),
			linear-gradient(90deg, var(--grid) 1px, transparent 1px);
		background-size: 32px 32px;
		background-position: -1px -1px;
	}
	/* The GPU edge layer (edge-gl.ts), under the SVG. */
	svg.under,
	canvas.edges-gl {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
	}
	svg {
		position: relative;
		width: 100%;
		height: 100%;
		display: block;
		cursor: grab;
		touch-action: none;
	}
	/* Drawn by the GPU layer: the paths stay for hover, tooltips and tests, unpainted. */
	svg:global(.gl-edges) :global(path.edge),
	svg:global(.gl-edges) :global(path.tie),
	svg:global(.gl-edges) :global(path.tie-core) {
		visibility: hidden;
	}
	svg:global(.gl-edges) :global(path.edge) {
		pointer-events: stroke;
	}
	/* Virtual edges' looks are read off these: never painted, never hit. */
	svg :global(path.probe) {
		visibility: hidden;
		pointer-events: none;
	}
	svg:global(.panning) {
		cursor: grabbing;
	}

	.empty-hint {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--text-dim);
		pointer-events: none;
		font-size: 14px;
	}

	.top-left {
		position: absolute;
		left: 12px;
		top: 12px;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 6px;
		pointer-events: none;
	}
	.top-left > * {
		pointer-events: auto;
	}
	.caption {
		font: 700 10.5px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--text-dim);
		padding: 7px 9px;
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}
	.expand-ctl {
		display: flex;
		gap: 4px;
		padding: 3px;
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}
	.expand-ctl button {
		font: 700 10.5px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		padding: 5px 8px;
		color: var(--text-dim);
		background: transparent;
		border: 1px solid transparent;
		border-radius: var(--radius);
		cursor: pointer;
	}
	.expand-ctl button:hover {
		color: var(--text);
	}
	.expand-ctl button[aria-pressed="true"] {
		color: var(--on-accent);
		border-color: var(--accent-strong);
		background: var(--accent-strong);
	}
	.edge-legend {
		position: absolute;
		right: 12px;
		bottom: 12px;
		margin: 0;
		padding: 6px 10px;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: 3px;
		font: 500 10.5px/1.4 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-dim);
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		pointer-events: none;
	}
	/* Phone: the legend sits above the stats bar and scrolls when the relations
	   on screen don't fit (none are hidden). */
	@media (max-width: 640px) {
		.edge-legend {
			/* Above the stats bar (two lines on a phone), clear of the layout caption top-left. */
			bottom: 72px;
			max-height: 30%;
			overflow-y: auto;
			overscroll-behavior: contain;
			touch-action: pan-y;
			pointer-events: auto;
		}
	}
	.edge-legend li {
		display: flex;
		align-items: center;
		gap: 7px;
	}
	.edge-legend .swatch {
		width: 14px;
		height: 3px;
		border-radius: 1px;
	}

	.tooltip {
		position: fixed;
		z-index: 50;
		background: var(--bg-popover);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		padding: 4px 8px;
		font-size: 12px;
		color: var(--text);
		pointer-events: none;
		box-shadow: var(--shadow-pop);
	}

	/* Imperative SVG children need :global selectors. */
	/* Strokes in screen px: --sw = 1/zoom, refreshed when the zoom drifts (not
	   per frame — vector-effect: non-scaling-stroke made every pan re-raster). */
	/* Strands: tinted by relation (--ec, see the legend), wide and opaque
	   enough to read as parallel cables inside a bundle. */
	svg :global(path.edge) {
		fill: none;
		stroke: var(--ec, var(--edge));
		stroke-width: calc(var(--sw, 1px) * 1.35);
		stroke-linecap: round;
		opacity: var(--edge-opacity, 0.72);
	}
	svg :global(path.edge.agg) {
		opacity: var(--edge-agg-opacity, 0.62);
	}
	svg :global(path.edge.hl),
	svg :global(path.edge.sel) {
		stroke: var(--accent);
		stroke-width: calc(var(--sw, 1px) * 1.6);
		opacity: 1;
	}
	/* Cable-ties where a bundle pinches together: a dark band with a light
	   core, drawn across the strands. */
	svg :global(path.tie),
	svg :global(path.tie-core) {
		fill: none;
		stroke-linecap: round;
		pointer-events: none;
	}
	svg :global(path.tie) {
		stroke: var(--text);
		stroke-opacity: 0.85;
		stroke-width: calc(var(--sw, 1px) * 7);
	}
	svg :global(path.tie-core) {
		stroke: var(--bg-deep);
		stroke-width: calc(var(--sw, 1px) * 3.5);
	}
	svg :global(text.weight.trunk) {
		fill: var(--text);
		font-weight: 600;
	}
	svg :global(text.weight) {
		fill: var(--text-dim);
		text-anchor: middle;
		dominant-baseline: middle;
		pointer-events: none;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: 3px;
	}

	svg :global(g.node) {
		cursor: pointer;
	}
	svg :global(g.node circle.mark) {
		stroke: var(--node-ring);
		stroke-width: 1.5;
		transition: opacity var(--dur) var(--ease);
	}
	svg :global(g.node circle.halo) {
		fill-opacity: 0.14;
		pointer-events: none;
	}
	svg :global(g.node.pending circle.mark) {
		fill-opacity: 0.25;
		stroke: var(--node-pending);
		stroke-dasharray: 3 3;
	}
	svg :global(g.node.pending circle.halo) {
		display: none;
	}
	svg :global(g.node text) {
		fill: var(--text-dim);
		font-size: 11px;
		text-anchor: middle;
		pointer-events: none;
		user-select: none;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-opacity: 0.85;
		stroke-width: 3px;
	}
	/* Geometric text: Chrome otherwise re-lays out every SVG label (hinting at the scaled
	   font size) whenever the zoom's scale changes, 40-70ms a wheel step at 5k concepts
	   (decision-graph-60fps). Labels already scale with the zoom; hinting buys nothing. */
	svg :global(text) {
		text-rendering: geometricPrecision;
	}
	svg:global(.labels-hidden) :global(g.node text.lbl) {
		display: none;
	}
	/* Far from the viewport centre: simplified mark — smaller, no glow, no label. */
	svg :global(g.node.far circle.mark) {
		transform: scale(0.7);
	}
	svg :global(g.node.far circle.halo) {
		display: none;
	}
	svg :global(g.node.far text) {
		display: none;
	}
	svg :global(g.node.selected circle.mark) {
		stroke: var(--accent);
		stroke-width: 2.5;
	}
	svg :global(g.node.selected circle.halo) {
		fill: none;
		stroke: var(--accent);
		stroke-width: 1.5;
		fill-opacity: 0;
		transform: scale(1.25);
	}
	svg :global(g.node.selected text) {
		fill: var(--text);
		font-weight: 700;
	}

	/* Pinned (anchored) nodes read as fixed: a subtle dashed ring in the accent
	   hue that doesn't overpower the selected/hover states. */
	svg :global(g.node.pinned circle.mark) {
		stroke: var(--accent);
		stroke-width: 1.5;
		stroke-dasharray: 2 2;
	}

	/* Cluster bubbles (collapsed clusters) and hulls (expanded ones). */
	svg :global(g.cluster) {
		cursor: zoom-in;
	}
	svg :global(g.cluster circle) {
		fill-opacity: 0.22;
		stroke-width: calc(var(--sw, 1px) * 1.5);
		stroke-opacity: 0.8;
	}
	svg :global(g.cluster.residual circle) {
		fill-opacity: 0.1;
		stroke-dasharray: 4 3;
	}
	svg :global(g.cluster text) {
		text-anchor: middle;
		pointer-events: none;
		user-select: none;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-opacity: 0.85;
		stroke-width: 3px;
	}
	svg :global(g.cluster text.count) {
		fill: var(--text);
		font-weight: 700;
		font-family: var(--font-mono);
		font-stretch: 85%;
	}
	svg :global(g.cluster text.ctitle) {
		fill: var(--text-dim);
	}
	svg :global(g.cluster.dim) {
		opacity: 0.25;
	}
	svg :global(g.hull circle) {
		fill: none;
		stroke-opacity: 0.22;
		stroke-width: calc(var(--sw, 1px) * 1.2);
		stroke-dasharray: 6 6;
		pointer-events: none;
	}
	svg :global(g.hull text) {
		fill: var(--text-dim);
		opacity: 0.7;
		text-anchor: middle;
		pointer-events: none;
		user-select: none;
	}

	/* Hover: halo the hovered node, dim everything outside its neighborhood. */
	svg :global(g.node.active circle.mark) {
		stroke: var(--text);
		stroke-width: 2;
	}
	svg:global(.hovering) :global(g.node) {
		opacity: 0.2;
	}
	svg:global(.hovering) :global(g.node.active),
	svg:global(.hovering) :global(g.node.nbr) {
		opacity: 1;
	}
	svg:global(.hovering) :global(g.node.active text.lbl) {
		fill: var(--text);
	}
	svg:global(.hovering) :global(path.edge) {
		opacity: 0.12;
	}
	svg:global(.hovering) :global(path.edge.hl) {
		opacity: 1;
	}

	/* Sticky click-focus: spotlight the focused node + its 1-hop neighbors,
	   dropping everything else (nodes AND edges tagged .dim) to a low opacity.
	   Independent of hover — a transient hover highlight still applies on top. */
	svg:global(.focusing) :global(g.node.dim) {
		opacity: 0.12;
	}
	svg:global(.focusing) :global(path.edge.dim) {
		opacity: 0.08;
	}
	/* The focused node reads as selected already; give it a touch more presence. */
	svg:global(.focusing) :global(g.node.focused circle.mark) {
		stroke: var(--accent);
		stroke-width: 2.5;
	}
	svg:global(.focusing) :global(g.node.focused text.lbl) {
		fill: var(--text);
	}
	/* ---- radial layout (vault-centred rings, domain sectors) ---- */
	.radial-legend .swatch.tree {
		background: var(--text-faint);
	}
	.radial-legend .swatch.cross {
		background: var(--edge);
		height: 1px;
	}
	.radial-legend .swatch.path {
		background: var(--accent);
	}
	svg :global(g.radial-back) {
		pointer-events: none;
	}
	svg :global(path.sector) {
		fill-opacity: 0.09;
		stroke: var(--border);
		stroke-width: var(--sw, 1px);
	}
	svg :global(circle.ring) {
		fill: none;
		stroke: var(--border);
		stroke-width: var(--sw, 1px);
		stroke-dasharray: calc(var(--sw, 1px) * 2) calc(var(--sw, 1px) * 4);
	}
	svg :global(circle.ring.solid) {
		stroke-dasharray: none;
		stroke-opacity: 0.6;
	}
	svg :global(circle.ring.unplaced) {
		stroke: var(--text-faint);
		stroke-dasharray: calc(var(--sw, 1px) * 6) calc(var(--sw, 1px) * 4);
	}
	svg :global(text.ring-label) {
		fill: var(--text-faint);
		font-family: var(--font-mono);
		font-stretch: 85%;
		font-size: calc(var(--sw, 1px) * 10.5);
		text-anchor: middle;
		text-transform: uppercase;
	}
	svg :global(line.spoke) {
		stroke: var(--text-faint);
		stroke-opacity: 0.55;
		stroke-width: calc(var(--sw, 1px) * 1.3);
	}
	svg :global(line.spoke.path) {
		stroke: var(--accent);
		stroke-opacity: 1;
		stroke-width: calc(var(--sw, 1px) * 2.5);
	}
	svg :global(text.sector-label) {
		font-family: var(--font-sans);
		font-weight: 800;
		font-stretch: 76%;
		font-size: calc(var(--sw, 1px) * 14);
		text-transform: uppercase;
		letter-spacing: 0.02em;
		dominant-baseline: middle;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: calc(var(--sw, 1px) * 4);
	}
	svg :global(g.vault circle.core) {
		fill: #111111;
		stroke: var(--accent);
		stroke-width: 0;
	}
	/* No icon: the vault name alone, centred (the disc is only its hit area and path ring). */
	svg :global(g.vault.name-only circle.core) {
		fill: transparent;
	}
	svg :global(g.vault.path circle.core) {
		stroke-width: 2.5;
	}
	svg :global(g.vault.name-only text.vault-name) {
		font-size: 15px;
		dominant-baseline: middle;
	}
	svg :global(text.vault-name) {
		fill: var(--text);
		font-family: var(--font-sans);
		font-weight: 850;
		font-stretch: 76%;
		font-size: 14px;
		text-anchor: middle;
		text-transform: uppercase;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: 5px;
	}
	/* Radial edges: tree edges solid and quiet, cross links faint, the path pink. */
	svg:global(.radial) :global(path.edge.tree) {
		stroke: var(--text-faint);
		opacity: 0.55;
	}
	svg:global(.radial) :global(path.edge.cross) {
		stroke: var(--edge);
		opacity: 0.9;
		stroke-width: var(--sw, 1px);
	}
	svg:global(.radial) :global(path.edge.sel) {
		stroke: var(--text-dim);
		opacity: 0.9;
		stroke-width: calc(var(--sw, 1px) * 1.4);
	}
	svg:global(.radial) :global(path.edge.hl) {
		stroke: var(--text);
		opacity: 1;
	}
	svg:global(.radial) :global(path.edge.path) {
		stroke: var(--accent);
		opacity: 1;
		stroke-width: calc(var(--sw, 1px) * 2.5);
	}
	/* Ring-1 marks hold a readable size far out (--r1s, see radialScreenUnits). */
	svg :global(g.node.ring1 > circle) {
		transform: scale(var(--r1s, 1));
	}
	/* An aggregated chord between wedges is the overview's only sign the two
	   are linked: ink, not the faint cross-link grey (>=3:1 on the sector tints). */
	svg:global(.radial) :global(path.edge.cross.agg) {
		stroke: var(--text-dim);
		stroke-width: calc(var(--sw, 1px) * 1.5);
		opacity: 0.9;
	}
	/* Hover / click-focus dimming still wins over the radial edge looks. */
	svg:global(.radial.hovering) :global(path.edge:not(.hl)) {
		opacity: 0.12;
	}
	svg:global(.radial.focusing) :global(path.edge.dim) {
		opacity: 0.08;
	}
	svg :global(g.node.ring1 text) {
		fill: var(--text);
		font-weight: 750;
		font-stretch: 78%;
		font-size: 13px;
		text-transform: uppercase;
	}
	svg :global(g.path-gap path) {
		fill: none;
		stroke: var(--accent);
		stroke-width: calc(var(--sw, 1px) * 2);
		stroke-dasharray: calc(var(--sw, 1px) * 6) calc(var(--sw, 1px) * 5);
		pointer-events: none;
	}
	svg :global(g.path-gap text) {
		fill: var(--accent);
		font: 700 calc(var(--sw, 1px) * 11) var(--font-mono);
		font-stretch: 85%;
		text-anchor: middle;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: calc(var(--sw, 1px) * 4);
		pointer-events: none;
	}
	svg :global(g.node.on-path circle.mark) {
		stroke: var(--accent);
		stroke-width: 2;
	}
</style>
