// A cluster's member layout for the force graph's clustered ("tree") mode,
// relative to the cluster centre: a short static d3-force run over all of its
// members (SPEC-CLOUD "Graph performance"). Pure and deterministic (d3-force
// seeds its own jiggle), so the Web Worker (member-layout.worker.ts) and the
// main thread's fallback produce the same positions. At 5k concepts these
// runs were the force view's long tasks (decision-graph-60fps), so the graph
// computes them in the worker ahead of need and only falls back to this
// function on the main thread for a cluster the worker hasn't delivered yet.

import type { Edge, GraphNode } from "@brainz/contracts";
import type { ClusterIndex } from "./graph-lod";
import type { buildWedges, RadialLayout } from "./graph-radial";
import type { BundleOptions } from "./graph-bundle";
import type { PackedInputs, PackedResult } from "./bundle-wire";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";

export interface MemberLayoutInput {
	/** Cluster members (any order). */
	members: string[];
	/** The cluster's head, pinned at the centre (null: none). */
	head: string | null;
	/** The cluster disc's radius. */
	R: number;
	/** Per member, in `members` order: its collision radius (circle + label) and its degree. */
	cr: number[];
	degree: number[];
	/** Pinned members (user anchors), relative to the cluster centre. */
	fixed: Record<string, { x: number; y: number }>;
	/** Links between members, as index pairs into `members`. */
	links: Array<[number, number]>;
}

export interface MemberLayout {
	ids: string[];
	/** x, y per id, in `ids` order. */
	xy: Float64Array;
}

interface Node extends SimulationNodeDatum {
	id: string;
	cr: number;
}

/** Lay a cluster's members out (relative to its centre). */
export function memberLayout(input: MemberLayoutInput): MemberLayout {
	const { members, head, R } = input;
	if (members.length === 1) return { ids: [members[0]!], xy: new Float64Array([0, 0]) };
	const golden = Math.PI * (3 - Math.sqrt(5));
	const at = new Map(members.map((id, i) => [id, i]));
	// Hubs first so they seed near the middle; the head sits at the centre.
	const ordered = [...members].sort((a, b) => (a === head ? -1 : b === head ? 1 : input.degree[at.get(b)!]! - input.degree[at.get(a)!]!));
	const nodes: Node[] = ordered.map((id, i) => {
		const d = Math.sqrt(i / ordered.length) * R * 0.8;
		const n: Node = { id, cr: input.cr[at.get(id)!]!, x: Math.cos(i * golden) * d, y: Math.sin(i * golden) * d };
		const f = input.fixed[id];
		if (id === head) {
			n.fx = 0;
			n.fy = 0;
		} else if (f) {
			n.fx = f.x;
			n.fy = f.y;
		}
		return n;
	});
	const links: Array<SimulationLinkDatum<Node>> = input.links.map(([a, b]) => ({ source: members[a]!, target: members[b]! }));
	const contain = (alpha: number): void => {
		for (const n of nodes) {
			const d = Math.hypot(n.x ?? 0, n.y ?? 0);
			const lim = R - n.cr;
			if (d > lim && d > 0) {
				const s = ((d - lim) / d) * alpha;
				n.vx = (n.vx ?? 0) - (n.x ?? 0) * s;
				n.vy = (n.vy ?? 0) - (n.y ?? 0) * s;
			}
		}
	};
	const s = forceSimulation<Node>(nodes)
		.force("link", forceLink<Node, SimulationLinkDatum<Node>>(links).id((d) => d.id).distance(110).strength(0.25))
		.force("charge", forceManyBody().strength(-300).distanceMax(500))
		.force("collide", forceCollide<Node>().radius((d) => d.cr).strength(0.9).iterations(2))
		.force("x", forceX(0).strength(0.03))
		.force("y", forceY(0).strength(0.03))
		.force("contain", contain)
		.stop();
	const ticks = nodes.length > 200 ? 90 : 150;
	for (let i = 0; i < ticks; i++) s.tick();
	const xy = new Float64Array(nodes.length * 2);
	nodes.forEach((n, i) => {
		xy[i * 2] = n.x ?? 0;
		xy[i * 2 + 1] = n.y ?? 0;
	});
	return { ids: nodes.map((n) => n.id), xy };
}

/** A worker request: lay these clusters out, in order (generation tags stale replies). */
export interface MemberLayoutJob {
	gen: number;
	cid: string;
	input: MemberLayoutInput;
}
/** A worker request: both layouts' structure for one graph (`structure` tags the graph). */
export interface StructureJob {
	structure: number;
	/** Which layout's structure: its reply is deserialized on the main thread, so only what's needed. */
	want: "radial" | "clusters";
	nodes: GraphNode[];
	edges: Edge[];
	wedgeMax: number;
	skeleton: number;
}
/** Its reply. */
export interface StructureReply {
	structure: number;
	want: "radial" | "clusters";
	rl?: RadialLayout;
	wedges?: ReturnType<typeof buildWedges>;
	skeleton: number;
	clusters?: ClusterIndex;
}
/** A worker request: bundle a fresh map's first edges (graph-bundle.ts), tagged with its draw's state. */
export interface BundleJob {
	bundle: string;
	/** the inputs, packed (bundle-wire.ts: flat arrays, not ~1.5k objects to clone) */
	wire: PackedInputs;
	opts: BundleOptions;
}
/** Its reply. */
export interface BundleReply {
	bundle: string;
	/** the routes, packed (bundle-wire.ts) */
	wire: PackedResult;
}
/** A worker reply: one cluster's layout. */
export interface MemberLayoutReply {
	gen: number;
	cid: string;
	ids: string[];
	xy: Float64Array;
}
