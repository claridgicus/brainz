// Pure radial ("vault-centred") layout for the cloud graph workspace — no DOM,
// no d3 — so it is unit-testable and shared by Graph.svelte and the marketing
// hero. See SPEC-CLOUD.md ("Graph workspace — radial layout").
//
// The vault is a synthetic centre node. Domains sit on ring 1; every other
// concept sits on the ring for its shortest hop distance to a domain, walking
// hierarchy relations (`part_of`, `realizes`, `realized_by`) first and any
// relation only as a fallback. The BFS that finds those distances also picks
// each concept's tree parent (its nearest path to the vault). Concepts with no
// path at all go on one outer "unplaced" ring.
//
// Angles: every domain owns a wedge ("sector") sized by its subtree's leaf
// count, and every concept's children split their parent's wedge the same way,
// so a subtree never leaves its parent's wedge. Ring radii grow until the
// tightest pair of neighbours on each ring sits at least `minArc` apart.
import type { Edge, GraphNode } from "@brainz/contracts";
import type { Cluster, ClusterIndex } from "./graph-lod.js";

/** The synthetic centre node. Never a concept slug (slugs are lowercase alnum + dashes). */
export const VAULT_ID = "@vault";
/** Relations walked first when placing a concept on its ring. */
export const HIERARCHY_RELATIONS: ReadonlySet<string> = new Set(["part_of", "realizes", "realized_by"]);
/** Minimum arc (graph units) between neighbouring concepts on one ring. */
export const MIN_ARC = 30;
/** Minimum gap (graph units) between consecutive rings. */
export const RING_GAP = 72;
/** Radial wedges in the clustered (large-vault) radial view hold at most this many concepts. */
export const WEDGE_MAX = 120;
/**
 * Up to this many ring-1 roots render as the clustered view's skeleton
 * (always mounted when on screen, inside the node budget); beyond it, roots
 * fold into their sectors' wedges like every other concept.
 */
export const ROOT_SKELETON_MAX = 200;
/** Angle the first sector starts at: straight up. */
export const START_ANGLE = -Math.PI / 2;
/**
 * Radial auto (semantic-zoom) LOD reads the zoom RELATIVE to the fitted disc
 * times this: the fit shows domains plus rank-1 types (features, specs,
 * constraints) at any vault size, and zooming in reveals the rest.
 */
export const RADIAL_LOD_AT_FIT = 0.9;
/**
 * Zoom floor for auto-opening wedges in the radial layout (MIN_AUTO_K is the
 * force layout's). A radial disc fits at a smaller zoom than the force map
 * (one ring of leaves vs a 2D packing), so a ~600-concept vault fits at ~0.13:
 * its wedges open on load, while 1000+ open as counted wedges.
 */
export const RADIAL_MIN_AUTO_K = 0.11;
/**
 * A radial wedge auto-opens once it spans this many screen px (its own
 * footprint radius; EXPAND_PX/COLLAPSE_PX are the force clusters'): a wedge is
 * one domain's slice of a ring, smaller on screen than a force disc of the
 * same concepts. Same ~0.7 hysteresis.
 */
export const RADIAL_EXPAND_PX = 24;
export const RADIAL_COLLAPSE_PX = 17;
/**
 * The zoom "jump to a concept" uses in the radial layout so the concept's
 * wedge (footprint radius `R`) opens: past RADIAL_EXPAND_PX with room for the
 * hysteresis, and never under the radial auto-open floor. (The force layout's
 * `expandScaleFor` aims at OPEN_PX, far too deep for a thin radial wedge.)
 */
export function radialCentreScale(R: number, current: number, maxK = 8): number {
	return Math.min(maxK, Math.max(current, RADIAL_MIN_AUTO_K, (RADIAL_EXPAND_PX * 1.25) / Math.max(1, R)));
}
/** Ring-1 (domain) marks grow to at least this screen radius (px) when zoomed far out, room allowing. */
export const RING1_MIN_PX = 3.5;
/** Theme tokens the domain sectors cycle through (tint + label colour). */
export const SECTOR_PALETTE = [
	// The mocks' order (.impeccable/references/radial-graph/radial.html):
	// the first sector by title is pink, then green, then blue.
	"var(--node-glossary)",
	"var(--node-feature)",
	"var(--node-domain)",
	"var(--node-decision)",
	"var(--node-concept)",
	"var(--node-pattern)",
	"var(--node-workflow)",
	"var(--node-spec)",
] as const;
export type LayoutKind = "radial" | "force";
/** Parse a stored layout choice; anything unknown → `radial` (the default). */
export function parseLayoutKind(raw: string | null | undefined): LayoutKind {
	return raw === "force" ? "force" : "radial";
}
/** The workspace's view: a Graph layout, or the Gource scene (SPEC-CLOUD "Gource mode"). */
export type ViewKind = LayoutKind | "gource";
/** Parse the stored `graph.layoutKind`; anything unknown → `radial`. */
export function parseViewKind(raw: string | null | undefined): ViewKind {
	return raw === "gource" ? "gource" : parseLayoutKind(raw);
}

type P = { x: number; y: number };

export interface Sector {
	/** The domain (ring-1 concept) owning this wedge. */
	id: string;
	a0: number;
	a1: number;
	/** Concepts in the wedge, the domain included. */
	size: number;
	/** CSS colour for the tint + label. */
	color: string;
}

export interface RadialLayout {
	/** Ring index per concept: 1 = domains; unplaced concepts get `unplacedRing`. */
	depth: Map<string, number>;
	/** Tree parent per placed concept (`VAULT_ID` for ring 1); unplaced concepts have none. */
	parent: Map<string, string>;
	/** Tree children per concept (and `VAULT_ID`), in angular order. */
	children: Map<string, string[]>;
	/** Angle per concept (radians, clockwise from +x, screen coords). */
	angle: Map<string, number>;
	/** Position per concept (graph units, the vault at 0,0). */
	pos: Map<string, P>;
	/** Ring-1 ancestor per placed concept (itself for a domain). */
	domainOf: Map<string, string>;
	sectors: Sector[];
	/** Radius per ring index (index 0 = the vault = 0). */
	ringRadii: number[];
	/** Deepest ring holding a placed concept (0 when nothing is placed). */
	maxDepth: number;
	/** Ring index of the unplaced ring, null when every concept is placed. */
	unplacedRing: number | null;
	unplaced: string[];
	/** The closest neighbours' arc distance per ring (graph units). */
	ringArc: number[];
	/** The average gap between consecutive rings (graph units). */
	gap: number;
}

export interface RadialOptions {
	minArc?: number;
	ringGap?: number;
}

const byDegreeThenId = (deg: Map<string, number>) => (a: string, b: string): number =>
	(deg.get(b) ?? 0) - (deg.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * The ring-1 roots: every `domain` concept, ordered by title. A vault without
 * domains falls back to the best-connected concept of each linked component,
 * so its graph still fans out from the vault.
 */
function ringOneRoots(nodes: readonly GraphNode[], adj: Map<string, string[]>, deg: Map<string, number>): string[] {
	const byTitle = (a: GraphNode, b: GraphNode): number => a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1);
	const domains = nodes.filter((n) => n.type === "domain").sort(byTitle);
	if (domains.length > 0) return domains.map((n) => n.id);
	const seen = new Set<string>();
	const hubs: GraphNode[] = [];
	const byId = new Map(nodes.map((n) => [n.id, n]));
	for (const n of nodes) {
		if (seen.has(n.id)) continue;
		const comp: string[] = [];
		const stack = [n.id];
		seen.add(n.id);
		while (stack.length) {
			const id = stack.pop()!;
			comp.push(id);
			for (const m of adj.get(id) ?? []) if (!seen.has(m)) (seen.add(m), stack.push(m));
		}
		if (comp.length < 2) continue;
		comp.sort(byDegreeThenId(deg));
		hubs.push(byId.get(comp[0]!)!);
	}
	return hubs.sort(byTitle).map((n) => n.id);
}

/** Parent preference by relation: `part_of` 0, `realizes`/`realized_by` 1, anything else 2. */
export function relationRank(relation: string): number {
	return relation === "part_of" ? 0 : relation === "realizes" || relation === "realized_by" ? 1 : 2;
}

/** Smallest circular gap between sorted angles (2π for one, Infinity for none). */
function minGap(angles: number[]): number {
	if (angles.length === 0) return Infinity;
	if (angles.length === 1) return 2 * Math.PI;
	angles.sort((a, b) => a - b);
	let g = angles[0]! + 2 * Math.PI - angles[angles.length - 1]!;
	for (let i = 1; i < angles.length; i++) g = Math.min(g, angles[i]! - angles[i - 1]!);
	return g;
}

/** Lay a vault out radially around the vault centre (see the module comment). */
export function radialLayout(nodes: readonly GraphNode[], edges: readonly Edge[], opts: RadialOptions = {}): RadialLayout {
	const minArc = opts.minArc ?? MIN_ARC;
	const ringGap = opts.ringGap ?? RING_GAP;
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const deg = new Map(nodes.map((n) => [n.id, n.degree]));
	const adj = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
	const hier = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
	/** `a|b` → the strongest relation joining them (lower = stronger, see relationRank). */
	const rank = new Map<string, number>();
	for (const e of edges) {
		if (e.from === e.to || !adj.has(e.from) || !adj.has(e.to)) continue;
		adj.get(e.from)!.push(e.to);
		adj.get(e.to)!.push(e.from);
		const r = relationRank(e.relation);
		for (const k of [`${e.from}|${e.to}`, `${e.to}|${e.from}`]) rank.set(k, Math.min(rank.get(k) ?? 9, r));
		if (HIERARCHY_RELATIONS.has(e.relation)) {
			hier.get(e.from)!.push(e.to);
			hier.get(e.to)!.push(e.from);
		}
	}
	const order = byDegreeThenId(deg);
	for (const list of [adj, hier]) for (const [id, l] of list) list.set(id, [...new Set(l)].sort(order));

	const roots = ringOneRoots(nodes, adj, deg);
	const depth = new Map<string, number>();
	const parent = new Map<string, string>();
	/**
	 * One BFS level: every unplaced neighbour of `sources` (all on ring d) moves
	 * to ring d+1 under its BEST parent among them — the strongest relation
	 * (`part_of`, then `realizes`/`realized_by`, then anything), then the
	 * best-connected parent (degree), then the lowest id. So a concept with
	 * several parents at the same hop distance lands deterministically,
	 * whatever order the edges arrive in.
	 */
	const level = (sources: readonly string[], nbrs: Map<string, string[]>, d: number): string[] => {
		const best = new Map<string, string>();
		for (const id of sources) {
			for (const m of nbrs.get(id)!) {
				if (depth.has(m)) continue;
				const cur = best.get(m);
				if (cur === undefined || betterParent(id, cur, m)) best.set(m, id);
			}
		}
		for (const [m, p] of best) {
			depth.set(m, d + 1);
			parent.set(m, p);
		}
		return [...best.keys()];
	};
	const betterParent = (a: string, b: string, child: string): boolean => {
		const ra = rank.get(`${a}|${child}`) ?? 9;
		const rb = rank.get(`${b}|${child}`) ?? 9;
		if (ra !== rb) return ra < rb;
		const da = deg.get(a) ?? 0;
		const db = deg.get(b) ?? 0;
		if (da !== db) return da > db;
		return a < b;
	};
	// Phase 1: hierarchy relations only.
	for (const r of roots) {
		depth.set(r, 1);
		parent.set(r, VAULT_ID);
	}
	const buckets: string[][] = [[], [...roots]];
	for (let d = 1, frontier: string[] = [...roots]; frontier.length; d++) {
		frontier = level(frontier, hier, d);
		if (frontier.length) (buckets[d + 1] ??= []).push(...frontier);
	}
	// Phase 2: any relation, from every placed concept in ring order, for
	// concepts the hierarchy never reached.
	for (let d = 1; d < buckets.length; d++) {
		const next = level(buckets[d] ?? [], adj, d);
		if (next.length) (buckets[d + 1] ??= []).push(...next);
	}
	const placed: string[] = buckets.flat();
	let maxDepth = 0;
	for (const id of placed) maxDepth = Math.max(maxDepth, depth.get(id)!);

	// Children, in angular order: by type, then title.
	const children = new Map<string, string[]>([[VAULT_ID, [...roots]]]);
	for (const id of placed) children.set(id, []);
	for (const id of placed) {
		const p = parent.get(id)!;
		if (p !== VAULT_ID) children.get(p)!.push(id);
	}
	const childOrder = (a: string, b: string): number => {
		const na = byId.get(a)!;
		const nb = byId.get(b)!;
		return na.type.localeCompare(nb.type) || na.title.localeCompare(nb.title) || (a < b ? -1 : 1);
	};
	for (const [id, l] of children) if (id !== VAULT_ID) l.sort(childOrder);

	// Leaf counts, deepest first (a child is always deeper than its parent).
	const leaves = new Map<string, number>();
	for (let i = placed.length - 1; i >= 0; i--) {
		const id = placed[i]!;
		const kids = children.get(id)!;
		leaves.set(id, kids.length === 0 ? 1 : kids.reduce((a, c) => a + leaves.get(c)!, 0));
	}
	const subtree = new Map<string, number>();
	for (let i = placed.length - 1; i >= 0; i--) {
		const id = placed[i]!;
		subtree.set(id, 1 + children.get(id)!.reduce((a, c) => a + subtree.get(c)!, 0));
	}

	// Angles: split each parent's wedge among its children by leaf count.
	const angle = new Map<string, number>();
	const span = new Map<string, [number, number]>();
	const totalLeaves = roots.reduce((a, r) => a + leaves.get(r)!, 0);
	const sectors: Sector[] = [];
	let a = START_ANGLE;
	roots.forEach((r, i) => {
		const w = (2 * Math.PI * leaves.get(r)!) / Math.max(1, totalLeaves);
		span.set(r, [a, a + w]);
		sectors.push({ id: r, a0: a, a1: a + w, size: subtree.get(r)!, color: SECTOR_PALETTE[i % SECTOR_PALETTE.length]! });
		a += w;
	});
	for (const id of placed) {
		const [a0, a1] = span.get(id)!;
		angle.set(id, (a0 + a1) / 2);
		let s = a0;
		const total = leaves.get(id)!;
		for (const c of children.get(id)!) {
			const w = ((a1 - a0) * leaves.get(c)!) / total;
			span.set(c, [s, s + w]);
			s += w;
		}
	}
	const domainOf = new Map<string, string>();
	for (const id of placed) {
		const p = parent.get(id)!;
		domainOf.set(id, p === VAULT_ID ? id : domainOf.get(p)!);
	}

	// The unplaced ring: concepts with no path to a domain, evenly spread.
	const unplaced = nodes.filter((n) => !depth.has(n.id)).map((n) => n.id).sort(childOrder);
	const unplacedRing = unplaced.length > 0 ? maxDepth + 1 : null;
	unplaced.forEach((id, i) => {
		depth.set(id, unplacedRing!);
		angle.set(id, START_ANGLE + ((i + 0.5) * 2 * Math.PI) / unplaced.length);
	});

	// Ring radii: wide enough that each ring's closest neighbours sit minArc apart.
	const rings = unplacedRing ?? maxDepth;
	const perRing: number[][] = Array.from({ length: rings + 1 }, () => []);
	for (const [id, d] of depth) perRing[d]!.push(angle.get(id)!);
	const gaps = perRing.map((angles) => minGap(angles));
	const req = gaps.map((g) => (Number.isFinite(g) ? minArc / g : 0));
	// Rings fan out on a square-root curve to the outermost one (equal-area
	// bands), so the inner rings — few concepts each — still get room to read
	// when a big vault's outer ring is huge.
	const outerR = Math.max(rings * ringGap, ...req);
	const ringRadii = [0];
	for (let d = 1; d <= rings; d++) ringRadii.push(Math.max(req[d]!, ringRadii[d - 1]! + ringGap, outerR * Math.sqrt(d / rings)));
	const ringArc = ringRadii.map((r, d) => (Number.isFinite(gaps[d]!) ? gaps[d]! * r : 2 * Math.PI * r));
	const gap = rings > 0 ? ringRadii[rings]! / rings : ringGap;

	const pos = new Map<string, P>();
	for (const [id, d] of depth) {
		const r = ringRadii[d]!;
		const t = angle.get(id)!;
		pos.set(id, { x: r * Math.cos(t), y: r * Math.sin(t) });
	}
	return { depth, parent, children, angle, pos, domainOf, sectors, ringRadii, ringArc, maxDepth, unplacedRing, unplaced, gap };
}

/**
 * The selection's path to the vault: the domain first, the concept last
 * (empty for an unplaced or unknown concept).
 */
export function pathToVault(layout: RadialLayout, id: string): string[] {
	if (!layout.parent.has(id)) return [];
	const out: string[] = [];
	for (let x: string | undefined = id; x && x !== VAULT_ID; x = layout.parent.get(x)) out.push(x);
	return out.reverse();
}

/** Whether an edge between `a` and `b` is a tree edge (one is the other's tree parent). */
export function isTreeEdge(layout: RadialLayout, a: string, b: string): boolean {
	return layout.parent.get(a) === b || layout.parent.get(b) === a;
}

/** Control point for a tree edge's outward curve: on the child's angle, halfway out from its parent's ring. */
export function treeControl(layout: RadialLayout, child: string): P {
	const d = layout.depth.get(child) ?? 1;
	const r = ((layout.ringRadii[d] ?? 0) + (layout.ringRadii[d - 1] ?? 0)) / 2;
	const t = layout.angle.get(child) ?? 0;
	return { x: r * Math.cos(t), y: r * Math.sin(t) };
}

/** Control point for a cross link: its midpoint pulled toward the vault, so chords bow inward. */
export function crossControl(a: P, b: P, pull = 0.55): P {
	return { x: ((a.x + b.x) / 2) * pull, y: ((a.y + b.y) / 2) * pull };
}

/** A quadratic curve path from `a` to `b` through control point `c`. */
export function curvePath(a: P, c: P, b: P): string {
	const f = (n: number): string => n.toFixed(1);
	return `M${f(a.x)},${f(a.y)}Q${f(c.x)},${f(c.y)} ${f(b.x)},${f(b.y)}`;
}

/** An annular wedge (centre 0,0) from angle a0 to a1 between radii r0 < r1. */
export function sectorPath(r0: number, r1: number, a0: number, a1: number): string {
	const f = (n: number): string => n.toFixed(1);
	const pt = (r: number, t: number): string => `${f(r * Math.cos(t))},${f(r * Math.sin(t))}`;
	if (a1 - a0 >= 2 * Math.PI - 1e-6) {
		// A full ring: two half arcs each way (one arc can't close a circle).
		const m = a0 + Math.PI;
		return `M${pt(r1, a0)}A${f(r1)},${f(r1)} 0 1 1 ${pt(r1, m)}A${f(r1)},${f(r1)} 0 1 1 ${pt(r1, a0)}Z` + `M${pt(r0, a0)}A${f(r0)},${f(r0)} 0 1 0 ${pt(r0, m)}A${f(r0)},${f(r0)} 0 1 0 ${pt(r0, a0)}Z`;
	}
	const big = a1 - a0 > Math.PI ? 1 : 0;
	return `M${pt(r0, a0)}L${pt(r1, a0)}A${f(r1)},${f(r1)} 0 ${big} 1 ${pt(r1, a1)}L${pt(r0, a1)}A${f(r0)},${f(r0)} 0 ${big} 0 ${pt(r0, a0)}Z`;
}

/** Geometry of one wedge in the clustered radial view. */
export interface WedgeGeom {
	x: number;
	y: number;
	/** Footprint radius: every member lies within it. */
	R: number;
	/** Radius of the collapsed wedge's count bubble (fits between its neighbours). */
	br: number;
	/** The owning sector's colour. */
	color: string;
}

/** Title of the unplaced concepts' wedge(s). */
export const UNPLACED_TITLE = "Unplaced";

/**
 * Split the vault into wedges for the clustered radial view (large vaults):
 * each domain's descendants (the domain itself stays a lone ring-1 node), cut
 * in angular order at child-subtree boundaries into runs of at most `max`
 * concepts (a bigger subtree is chunked), plus the unplaced ring in runs of
 * `max`. With more than `rootSkeletonMax` roots, the roots join their
 * sectors' wedges instead (`@w:@g:<i>`, small adjacent sectors sharing one;
 * `rootsGrouped` = true). Returns the same ClusterIndex shape the force layout's clusters use,
 * so the LOD machinery (expansion, budget, bubbles) applies unchanged.
 */
export function buildWedges(
	layout: RadialLayout,
	titleOf: (id: string) => string,
	max = WEDGE_MAX,
	rootSkeletonMax = ROOT_SKELETON_MAX,
): { index: ClusterIndex; geom: Map<string, WedgeGeom>; rootsGrouped: boolean } {
	const clusters = new Map<string, Cluster>();
	const clusterOf = new Map<string, string>();
	const geom = new Map<string, WedgeGeom>();
	const dfs = (root: string): string[] => {
		const out: string[] = [];
		const stack = [root];
		while (stack.length) {
			const id = stack.pop()!;
			out.push(id);
			const kids = layout.children.get(id) ?? [];
			for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
		}
		return out;
	};
	const emit = (key: string, title: string, runs: string[][], color: string): void => {
		runs.forEach((members, i) => {
			const id = `@w:${key}:${i}`;
			clusters.set(id, { id, title: runs.length > 1 ? `${title} ${i + 1}/${runs.length}` : title, type: "domain", head: null, members });
			for (const m of members) clusterOf.set(m, id);
			geom.set(id, wedgeGeom(layout, members, color));
		});
	};
	// Too many ring-1 roots to render as a skeleton (500 domains, or a
	// domainless vault's thousands of fallback hubs): roots join their
	// sectors' wedges, and runs of small adjacent sectors share one wedge, so
	// both the node budget and the bubble count stay bounded.
	const rootsGrouped = layout.sectors.length > rootSkeletonMax;
	if (rootsGrouped) {
		let cur: string[] = [];
		let first: Sector | null = null;
		let last: Sector | null = null;
		let n = 0;
		const flush = (): void => {
			if (!cur.length || !first || !last) return;
			const id = `@w:@g:${n++}`;
			const title = first === last ? titleOf(first.id) : `${titleOf(first.id)} – ${titleOf(last.id)}`;
			clusters.set(id, { id, title, type: "domain", head: null, members: cur });
			for (const m of cur) clusterOf.set(m, id);
			geom.set(id, wedgeGeom(layout, cur, first.color));
			cur = [];
			first = null;
		};
		for (const s of layout.sectors) {
			const all = dfs(s.id);
			for (let i = 0; i < all.length; i += max) {
				const chunk = all.slice(i, i + max);
				if (cur.length + chunk.length > max) flush();
				first ??= s;
				last = s;
				cur.push(...chunk);
			}
		}
		flush();
	} else for (const s of layout.sectors) {
		const runs: string[][] = [];
		let cur: string[] = [];
		for (const child of layout.children.get(s.id) ?? []) {
			const sub = dfs(child);
			if (cur.length + sub.length > max && cur.length > 0) {
				runs.push(cur);
				cur = [];
			}
			for (let i = 0; i < sub.length; i += max) {
				const chunk = sub.slice(i, i + max);
				if (cur.length + chunk.length > max) {
					runs.push(cur);
					cur = [];
				}
				cur.push(...chunk);
			}
		}
		if (cur.length) runs.push(cur);
		emit(s.id, titleOf(s.id), runs, s.color);
	}
	if (layout.unplaced.length) {
		const runs: string[][] = [];
		for (let i = 0; i < layout.unplaced.length; i += max) runs.push(layout.unplaced.slice(i, i + max));
		emit("@unplaced", UNPLACED_TITLE, runs, "var(--node-pending)");
	}
	return { index: { clusters, clusterOf }, geom, rootsGrouped };
}

function wedgeGeom(layout: RadialLayout, members: readonly string[], color: string): WedgeGeom {
	// Layout angles run contiguously from START_ANGLE (sectors in order, the
	// unplaced ring evenly), and a wedge is a contiguous run of them, so its raw
	// min/max angles bound it — even when it spans more than π (unwrapping
	// around one member would fold the far side back and centre it on its edge).
	let a0 = Infinity;
	let a1 = -Infinity;
	let r0 = Infinity;
	let r1 = -Infinity;
	for (const m of members) {
		const t = layout.angle.get(m) ?? 0;
		a0 = Math.min(a0, t);
		a1 = Math.max(a1, t);
		const r = layout.ringRadii[layout.depth.get(m) ?? 0] ?? 0;
		r0 = Math.min(r0, r);
		r1 = Math.max(r1, r);
	}
	const t = (a0 + a1) / 2;
	const rm = (r0 + r1) / 2;
	const x = rm * Math.cos(t);
	const y = rm * Math.sin(t);
	let R = 0;
	for (const m of members) {
		const p = layout.pos.get(m)!;
		R = Math.max(R, Math.hypot(p.x - x, p.y - y));
	}
	// The bubble fits the wedge's arc and radial extent, so neighbours don't overlap.
	const arc = Math.max(a1 - a0, (2 * Math.PI) / Math.max(1, layout.pos.size)) * rm;
	const radial = Math.max(r1 - r0, layout.gap);
	const br = Math.max(24, Math.min(arc, radial) * 0.4);
	return { x, y, R: R + 24, br, color };
}

/** At most this many concepts of the selection's path to the vault mount in the graph. */
export const PATH_MOUNT_MAX = 24;

/**
 * The part of a path to the vault the graph mounts: the domain (the path's
 * top, beside the vault) plus the `max - 1` concepts nearest the selection.
 * A longer path's middle collapses: `skipped` hops between `gapFrom` (the
 * domain) and `gapTo` (the first concept shown after the gap).
 */
export function trimPath(
	path: readonly string[],
	max = PATH_MOUNT_MAX,
): { shown: string[]; skipped: number; gapFrom: string | null; gapTo: string | null } {
	if (path.length <= max) return { shown: [...path], skipped: 0, gapFrom: null, gapTo: null };
	const tail = path.slice(path.length - (max - 1));
	return { shown: [path[0]!, ...tail], skipped: path.length - max, gapFrom: path[0]!, gapTo: tail[0]! };
}

/** One row of the concept panel's "Path to the vault". */
export interface PathEntry {
	id: string;
	title: string;
	type: string;
}

/** A path's rows, looked up in an id index: O(path length), never a scan of the vault per hop. */
export function pathEntries(path: readonly string[], byId: ReadonlyMap<string, Pick<GraphNode, "title" | "type">>): PathEntry[] {
	return path.map((id) => {
		const n = byId.get(id);
		return { id, title: n?.title ?? id, type: n?.type ?? "pending" };
	});
}

/** Rings holding placed concepts (the stats bar's "N rings"; the Unplaced ring isn't one of them). */
export function placedRingCount(layout: RadialLayout): number {
	return layout.maxDepth;
}

/**
 * The concept panel's "Path to the vault" rows, or null while there is
 * nothing trustworthy to show: no layout, no selection, or a layout built for
 * an older graph payload than the one the panel reads (a refresh the graph
 * hasn't re-laid out yet), which would list "Unplaced" or stale hops.
 */
export function vaultPathRows<G>(
	layout: RadialLayout | null,
	layoutFor: G | null,
	graph: G,
	selectedId: string | null,
	byId: ReadonlyMap<string, Pick<GraphNode, "title" | "type">>,
): PathEntry[] | null {
	if (!layout || !selectedId || layoutFor !== graph) return null;
	return pathEntries(pathToVault(layout, selectedId), byId);
}
