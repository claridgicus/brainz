// The ego view (SPEC-CLOUD "Ego view"; James, decision-click-node-recentres-
// ego-graph): clicking a concept in any layout re-centres the graph on it.
// Ring 1 holds its direct neighbours, grouped (and coloured) by the relation
// that joins them; ring 2 the faint second-hop neighbours. Pure geometry here,
// drawn by EgoView.svelte.

import type { Edge, GraphNode } from "@brainz/contracts";
import { relationRank } from "#lib/graph-radial.ts";

export type Hops = 1 | 2;

export interface EgoNode {
	id: string;
	ring: 0 | 1 | 2;
	x: number;
	y: number;
	angle: number;
	/** Ring 1: the relation joining it to the centre; ring 2: the one joining it to `via`. */
	relation?: string;
	/** Ring 1: `out` = centre → it, `in` = it → centre. */
	dir?: "out" | "in";
	/** Ring 2: the ring-1 neighbour it hangs off. */
	via?: string;
}

export interface EgoGroup {
	relation: string;
	/** Sector angles (radians). */
	a0: number;
	a1: number;
	count: number;
}

export interface EgoLayout {
	center: string;
	nodes: EgoNode[];
	groups: EgoGroup[];
	/** Ring radii (world units; the centre at 0,0). */
	r1: number;
	r2: number;
	/** Second-hop neighbours left out by the cap. */
	hidden2: number;
	/** Distinct second-hop neighbours (before the cap). */
	total2: number;
}

export interface EgoOptions {
	hops?: Hops;
	/** Arc length per ring-1 node (sets the ring's radius). */
	gap1?: number;
	/** Most second-hop neighbours drawn (highest degree first). */
	max2?: number;
}

/** Undirected adjacency with the edge each neighbour arrived by (strongest relation kept). */
export interface EgoIndex {
	nodes: ReadonlyMap<string, GraphNode>;
	adj: ReadonlyMap<string, ReadonlyMap<string, { relation: string; dir: "out" | "in" }>>;
}

/** Build once per graph payload; ego layouts read it. */
export function egoIndex(nodes: readonly GraphNode[], edges: readonly Edge[]): EgoIndex {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const adj = new Map<string, Map<string, { relation: string; dir: "out" | "in" }>>();
	const put = (a: string, b: string, relation: string, dir: "out" | "in") => {
		let m = adj.get(a);
		if (!m) adj.set(a, (m = new Map()));
		const cur = m.get(b);
		if (!cur || relationRank(relation) < relationRank(cur.relation)) m.set(b, { relation, dir });
	};
	for (const e of edges) {
		if (e.from === e.to || !byId.has(e.from) || !byId.has(e.to)) continue;
		put(e.from, e.to, e.relation, "out");
		put(e.to, e.from, e.relation, "in");
	}
	return { nodes: byId, adj };
}

const TAU = Math.PI * 2;
const START = -Math.PI / 2;

export function egoLayout(index: EgoIndex, center: string, opts: EgoOptions = {}): EgoLayout {
	const hops = opts.hops ?? 1;
	const gap1 = opts.gap1 ?? 46;
	const max2 = opts.max2 ?? 360;
	const ring1 = [...(index.adj.get(center) ?? new Map()).entries()];

	// Group ring 1 by relation: strongest relations first, then bigger groups.
	const byRel = new Map<string, Array<[string, { relation: string; dir: "out" | "in" }]>>();
	for (const entry of ring1) {
		const list = byRel.get(entry[1].relation);
		if (list) list.push(entry);
		else byRel.set(entry[1].relation, [entry]);
	}
	const deg = (id: string) => index.nodes.get(id)?.degree ?? 0;
	const title = (id: string) => index.nodes.get(id)?.title ?? id;
	const rels = [...byRel.keys()].sort(
		(a, b) => relationRank(a) - relationRank(b) || byRel.get(b)!.length - byRel.get(a)!.length || (a < b ? -1 : 1),
	);
	const n1 = ring1.length;
	const r1 = Math.max(170, (n1 * gap1) / TAU);
	const r2 = r1 + Math.max(150, r1 * 0.55);

	// Each group's sector: proportional to its size, with a floor so a
	// one-member group still has room for its label.
	const floor = rels.length > 1 ? Math.min(0.45, TAU / (rels.length * 2)) : 0;
	const raw = rels.map((r) => Math.max(byRel.get(r)!.length / Math.max(1, n1), floor / TAU));
	const total = raw.reduce((a, b) => a + b, 0) || 1;
	const nodes: EgoNode[] = [{ id: center, ring: 0, x: 0, y: 0, angle: 0 }];
	const groups: EgoGroup[] = [];
	let a = START;
	const ring1Ids = new Set<string>();
	rels.forEach((rel, gi) => {
		const span = (raw[gi]! / total) * TAU;
		const members = byRel.get(rel)!.sort(([x], [y]) => deg(y) - deg(x) || title(x).localeCompare(title(y)));
		groups.push({ relation: rel, a0: a, a1: a + span, count: members.length });
		members.forEach(([id, link], i) => {
			const ang = a + ((i + 0.5) / members.length) * span;
			ring1Ids.add(id);
			nodes.push({ id, ring: 1, x: r1 * Math.cos(ang), y: r1 * Math.sin(ang), angle: ang, relation: link.relation, dir: link.dir });
		});
		a += span;
	});

	let hidden2 = 0;
	let total2 = 0;
	if (hops === 2) {
		// Each second-hop neighbour hangs off the first ring-1 node (in ring order) that reaches it.
		const via = new Map<string, { via: string; relation: string }>();
		for (const n of nodes) {
			if (n.ring !== 1) continue;
			for (const [m, link] of index.adj.get(n.id) ?? []) {
				if (m === center || ring1Ids.has(m) || via.has(m)) continue;
				via.set(m, { via: n.id, relation: link.relation });
			}
		}
		total2 = via.size;
		const keep = [...via.keys()].sort((x, y) => deg(y) - deg(x) || (x < y ? -1 : 1)).slice(0, max2);
		hidden2 = total2 - keep.length;
		const kept = new Set(keep);
		// Place them in ring-1 order so each sits out beyond its parent.
		const angleOf = new Map(nodes.filter((n) => n.ring === 1).map((n) => [n.id, n.angle]));
		const ordered = [...via.entries()]
			.filter(([m]) => kept.has(m))
			.sort(([, p], [, q]) => (angleOf.get(p.via) ?? 0) - (angleOf.get(q.via) ?? 0));
		ordered.forEach(([m, link], i) => {
			const ang = START + ((i + 0.5) / ordered.length) * TAU;
			// Pull toward the parent's angle so ring 2 reads as fans behind ring 1.
			const pa = angleOf.get(link.via) ?? ang;
			const mix = ordered.length > 40 ? 0.15 : 0.55;
			const blended = ang + mix * angleDelta(ang, pa);
			nodes.push({ id: m, ring: 2, x: r2 * Math.cos(blended), y: r2 * Math.sin(blended), angle: blended, relation: link.relation, via: link.via });
		});
	}
	return { center, nodes, groups, r1, r2, hidden2, total2 };
}

/** Signed shortest angle from `a` to `b`. */
function angleDelta(a: number, b: number): number {
	let d = (b - a) % TAU;
	if (d > Math.PI) d -= TAU;
	if (d < -Math.PI) d += TAU;
	return d;
}

/**
 * The walk trail after visiting `id`: revisiting a crumb truncates back to
 * it, anything else is appended (capped, oldest dropped).
 */
export function nextTrail(trail: readonly string[], id: string, cap = 12): string[] {
	const at = trail.indexOf(id);
	if (at >= 0) return trail.slice(0, at + 1);
	const next = [...trail, id];
	return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Human label for a relation and direction: `part_of →` / `← part_of`. */
export function relationLabel(relation: string, dir: "out" | "in" | undefined): string {
	const r = relation.replace(/_/g, " ");
	return dir === "in" ? `← ${r}` : `${r} →`;
}
