import { describe, expect, it } from "vitest";
import type { Edge, GraphNode } from "@brainz/contracts";
import {
	MIN_ARC,
	RING_GAP,
	ROOT_SKELETON_MAX,
	WEDGE_MAX,
	relationRank,
	placedRingCount,
	vaultPathRows,
	pathEntries,
	trimPath,
	PATH_MOUNT_MAX,
	START_ANGLE,
	UNPLACED_TITLE,
	VAULT_ID,
	buildWedges,
	crossControl,
	curvePath,
	isTreeEdge,
	parseLayoutKind,
	parseViewKind,
	radialCentreScale,
	RADIAL_EXPAND_PX,
	RADIAL_MIN_AUTO_K,
	pathToVault,
	radialLayout,
	sectorPath,
	treeControl,
	type RadialLayout,
} from "./graph-radial.js";
import { pairsGraph, syntheticGraph } from "../../bench/graph/synthetic.js";

const node = (id: string, type = "feature", extra: Partial<GraphNode> = {}): GraphNode => ({ id, title: id, type, tags: [], degree: 0, ...extra });
const e = (from: string, to: string, relation = "part_of"): Edge => ({ from, to, relation });

/** Normalise an angle into [START_ANGLE, START_ANGLE + 2π). */
const norm = (t: number): number => {
	let x = t;
	while (x < START_ANGLE) x += 2 * Math.PI;
	while (x >= START_ANGLE + 2 * Math.PI) x -= 2 * Math.PI;
	return x;
};

/** The angular wedge a concept's subtree must stay inside (from its sector). */
function sectorOf(l: RadialLayout, id: string): [number, number] {
	const s = l.sectors.find((x) => x.id === l.domainOf.get(id))!;
	return [s.a0, s.a1];
}

describe("radialLayout", () => {
	const nodes = [
		node("sales", "domain"),
		node("data", "domain"),
		node("lead-scoring", "feature"),
		node("lead-routing", "feature"),
		node("score-story", "story"),
		node("import", "feature"),
		node("gdpr", "constraint"),
		node("orphan", "glossary"),
		node("loose-a", "pattern"),
		node("loose-b", "pattern"),
	];
	const edges = [
		e("lead-scoring", "sales"),
		e("lead-routing", "sales"),
		e("score-story", "lead-scoring", "realizes"),
		e("import", "data"),
		// gdpr reaches a domain only through a non-hierarchy relation
		e("gdpr", "import", "constrains"),
		// a cross-domain link that must not re-parent lead-scoring
		e("lead-scoring", "import", "depends_on"),
		// two concepts linked to each other but to no domain: unplaced
		e("loose-a", "loose-b", "related_to"),
	];
	const l = radialLayout(nodes, edges);

	it("puts domains on ring 1 under the vault, ordered by title", () => {
		expect(l.depth.get("sales")).toBe(1);
		expect(l.depth.get("data")).toBe(1);
		expect(l.parent.get("sales")).toBe(VAULT_ID);
		expect(l.children.get(VAULT_ID)).toEqual(["data", "sales"]);
	});

	it("rings follow the hop distance to a domain, hierarchy relations first", () => {
		expect(l.depth.get("lead-scoring")).toBe(2);
		expect(l.depth.get("score-story")).toBe(3);
		expect(l.parent.get("score-story")).toBe("lead-scoring");
		// lead-scoring is 2 hops from data via import too, but part_of wins
		expect(l.parent.get("lead-scoring")).toBe("sales");
		expect(l.domainOf.get("score-story")).toBe("sales");
	});

	it("falls back to any relation when no hierarchy path exists", () => {
		expect(l.depth.get("gdpr")).toBe(3);
		expect(l.parent.get("gdpr")).toBe("import");
	});

	it("concepts with no path to a domain go on one outer unplaced ring", () => {
		expect(l.unplaced.sort()).toEqual(["loose-a", "loose-b", "orphan"]);
		expect(l.unplacedRing).toBe(l.maxDepth + 1);
		for (const id of l.unplaced) {
			expect(l.depth.get(id)).toBe(l.unplacedRing);
			expect(l.parent.has(id)).toBe(false);
		}
		expect(pathToVault(l, "orphan")).toEqual([]);
	});

	it("sectors tile the circle in proportion to their leaves", () => {
		const total = l.sectors.reduce((a, s) => a + (s.a1 - s.a0), 0);
		expect(total).toBeCloseTo(2 * Math.PI, 9);
		expect(l.sectors[0]!.a0).toBeCloseTo(START_ANGLE, 9);
		// data: 1 leaf (gdpr); sales: 2 leaves (score-story, lead-routing)
		const data = l.sectors.find((s) => s.id === "data")!;
		const sales = l.sectors.find((s) => s.id === "sales")!;
		expect((sales.a1 - sales.a0) / (data.a1 - data.a0)).toBeCloseTo(2, 9);
		expect(sales.size).toBe(4);
		expect(data.color).not.toBe(sales.color);
	});

	it("children stay inside their domain's wedge", () => {
		for (const id of ["lead-scoring", "lead-routing", "score-story", "import", "gdpr"]) {
			const [a0, a1] = sectorOf(l, id);
			const t = l.angle.get(id)!;
			expect(t).toBeGreaterThanOrEqual(a0);
			expect(t).toBeLessThanOrEqual(a1);
		}
	});

	it("ring radii grow outward and keep ring neighbours at least MIN_ARC apart", () => {
		for (let d = 1; d < l.ringRadii.length; d++) expect(l.ringRadii[d]! - l.ringRadii[d - 1]!).toBeGreaterThanOrEqual(RING_GAP - 1e-9);
		const byRing = new Map<number, string[]>();
		for (const [id, d] of l.depth) byRing.set(d, [...(byRing.get(d) ?? []), id]);
		for (const ids of byRing.values()) {
			for (let i = 0; i < ids.length; i++)
				for (let j = i + 1; j < ids.length; j++) {
					const a = l.pos.get(ids[i]!)!;
					const b = l.pos.get(ids[j]!)!;
					expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(MIN_ARC * 0.63); // chord ≥ arc·(2/π)
				}
		}
		for (const [id, d] of l.depth) {
			const p = l.pos.get(id)!;
			expect(Math.hypot(p.x, p.y)).toBeCloseTo(l.ringRadii[d]!, 6);
		}
		for (let d = 1; d < l.ringRadii.length; d++) expect(l.ringArc[d]!).toBeGreaterThanOrEqual(MIN_ARC - 1e-9);
	});

	it("the path to the vault runs domain first and uses tree edges", () => {
		expect(pathToVault(l, "score-story")).toEqual(["sales", "lead-scoring", "score-story"]);
		expect(pathToVault(l, "sales")).toEqual(["sales"]);
		expect(pathToVault(l, "nope")).toEqual([]);
		expect(isTreeEdge(l, "score-story", "lead-scoring")).toBe(true);
		expect(isTreeEdge(l, "lead-scoring", "import")).toBe(false);
	});

	it("is deterministic and ignores edges to unknown concepts and self-loops", () => {
		const again = radialLayout([...nodes].reverse(), [...edges, e("ghost", "sales"), e("sales", "sales")].reverse());
		for (const [id, p] of l.pos) {
			expect(again.pos.get(id)!.x).toBeCloseTo(p.x, 6);
			expect(again.pos.get(id)!.y).toBeCloseTo(p.y, 6);
		}
	});

	it("a concept with several parents at the same hop picks part_of, then the best-connected parent, then the lowest id", () => {
		// Codex's case: linked to Alpha (degree 1) and Zulu (degree 2), both by part_of → Zulu.
		const nn = [node("alpha", "domain", { degree: 1 }), node("zulu", "domain", { degree: 2 }), node("child"), node("other")];
		const ee = [e("child", "alpha"), e("child", "zulu"), e("other", "zulu")];
		expect(radialLayout(nn, ee).parent.get("child")).toBe("zulu");
		expect(radialLayout([...nn].reverse(), [...ee].reverse()).parent.get("child")).toBe("zulu");
		// part_of beats realizes even when the realizes parent is better connected
		const n2 = [node("a", "domain", { degree: 1 }), node("b", "domain", { degree: 9 }), node("s", "story")];
		expect(radialLayout(n2, [e("s", "b", "realizes"), e("s", "a", "part_of")]).parent.get("s")).toBe("a");
		// same relation, same degree: the lowest id
		const n3 = [node("m", "domain"), node("k", "domain"), node("x")];
		expect(radialLayout(n3, [e("x", "m", "references"), e("x", "k", "references")]).parent.get("x")).toBe("k");
		// hierarchy relations place first: t hangs off f by part_of (ring 3), not off d by a references link (ring 2)
		const n4 = [node("d", "domain"), node("f"), node("t", "task")];
		const l4 = radialLayout(n4, [e("f", "d"), e("t", "d", "references"), e("t", "f", "part_of")]);
		expect(l4.parent.get("t")).toBe("f");
		expect(l4.depth.get("t")).toBe(3);
		expect(relationRank("part_of")).toBeLessThan(relationRank("realizes"));
		expect(relationRank("realized_by")).toBe(relationRank("realizes"));
		expect(relationRank("depends_on")).toBeGreaterThan(relationRank("realizes"));
	});

	it("a vault without domains fans out from each component's best-connected concept", () => {
		const nn = [node("a", "feature", { degree: 3 }), node("b"), node("c"), node("d"), node("solo")];
		const ee = [e("b", "a", "depends_on"), e("c", "a", "depends_on"), e("d", "a", "depends_on")];
		const m = radialLayout(nn, ee);
		expect(m.depth.get("a")).toBe(1);
		expect(m.depth.get("b")).toBe(2);
		expect(m.unplaced).toEqual(["solo"]);
	});

	it("an empty vault lays out to nothing", () => {
		const m = radialLayout([], []);
		expect(m.pos.size).toBe(0);
		expect(m.sectors).toEqual([]);
		expect(m.maxDepth).toBe(0);
	});
});

describe("buildWedges", () => {
	it("each domain's descendants form wedges of at most `max`, domains stay out", () => {
		const g = syntheticGraph(2000, 42);
		const l = radialLayout(g.nodes, g.edges);
		const { index, geom } = buildWedges(l, (id) => id, 30);
		const domains = g.nodes.filter((n) => n.type === "domain").map((n) => n.id);
		for (const d of domains) expect(index.clusterOf.has(d)).toBe(false);
		let total = 0;
		for (const c of index.clusters.values()) {
			expect(c.members.length).toBeGreaterThan(0);
			expect(c.members.length).toBeLessThanOrEqual(30);
			expect(c.id.startsWith("@w:")).toBe(true);
			total += c.members.length;
			// one sector per wedge
			const sectors = new Set(c.members.map((m) => l.domainOf.get(m) ?? "@unplaced"));
			expect(sectors.size).toBe(1);
			const gm = geom.get(c.id)!;
			for (const m of c.members) {
				const p = l.pos.get(m)!;
				expect(Math.hypot(p.x - gm.x, p.y - gm.y)).toBeLessThanOrEqual(gm.R);
			}
			expect(gm.br).toBeGreaterThanOrEqual(24);
		}
		expect(total).toBe(g.nodes.length - domains.length);
	});

	it("too many roots for a skeleton: 500 domains fold into their wedges, every wedge within `max`", () => {
		const g = syntheticGraph(2000, 42, 4); // 500 domains of 4
		const l = radialLayout(g.nodes, g.edges);
		expect(l.sectors.length).toBe(500);
		const { index, rootsGrouped } = buildWedges(l, (id) => id);
		expect(rootsGrouped).toBe(true);
		for (const s of l.sectors) expect(index.clusterOf.has(s.id)).toBe(true);
		let total = 0;
		for (const c of index.clusters.values()) {
			expect(c.members.length).toBeLessThanOrEqual(WEDGE_MAX);
			total += c.members.length;
		}
		expect(total).toBe(2000);
		// adjacent small sectors share wedges: far fewer bubbles than sectors
		expect(index.clusters.size).toBeLessThanOrEqual(Math.ceil(2000 / WEDGE_MAX) * 2);
	});

	it("a domainless 5k vault of linked pairs (2500 fallback roots) groups the same way", () => {
		const g = pairsGraph(5000);
		const l = radialLayout(g.nodes, g.edges);
		expect(l.sectors.length).toBe(2500);
		const { index, rootsGrouped } = buildWedges(l, (id) => id);
		expect(rootsGrouped).toBe(true);
		expect(index.clusterOf.size).toBe(5000);
		for (const c of index.clusters.values()) expect(c.members.length).toBeLessThanOrEqual(WEDGE_MAX);
		expect(index.clusters.size).toBeLessThanOrEqual(Math.ceil(5000 / WEDGE_MAX) * 2);
	});

	it("up to the skeleton cap, roots stay out of the wedges", () => {
		const g = syntheticGraph(2000, 42); // 50 domains
		const l = radialLayout(g.nodes, g.edges);
		expect(l.sectors.length).toBeLessThanOrEqual(ROOT_SKELETON_MAX);
		expect(buildWedges(l, (id) => id).rootsGrouped).toBe(false);
		// a lower cap (the Graph passes min(cap, budget / 2)) groups them
		expect(buildWedges(l, (id) => id, WEDGE_MAX, 10).rootsGrouped).toBe(true);
	});

	it("unplaced concepts get their own wedges", () => {
		const l = radialLayout([node("d", "domain"), node("x"), node("y")], []);
		const { index } = buildWedges(l, (id) => id);
		const titles = [...index.clusters.values()].map((c) => c.title);
		expect(titles).toEqual([UNPLACED_TITLE]);
	});
});

describe("radial at scale", () => {
	it("lays out 5000 concepts quickly with every concept placed or unplaced", () => {
		const g = syntheticGraph(5000, 42, undefined, 0.2);
		const t0 = performance.now();
		const l = radialLayout(g.nodes, g.edges);
		const ms = performance.now() - t0;
		expect(l.pos.size).toBe(5000);
		expect(ms).toBeLessThan(1000);
		// square-root ring spacing: the domain ring isn't crushed against the vault
		expect(l.ringRadii[1]!).toBeGreaterThan(0.3 * l.ringRadii[l.ringRadii.length - 1]!);
		for (const n of g.nodes) {
			const t = norm(l.angle.get(n.id)!);
			if (!l.parent.has(n.id)) continue;
			const [a0, a1] = sectorOf(l, n.id);
			expect(t).toBeGreaterThanOrEqual(a0 - 1e-9);
			expect(t).toBeLessThanOrEqual(a1 + 1e-9);
		}
	});
});

describe("path helpers", () => {
	it("tree edges curve out along the child's angle; cross links bow toward the vault", () => {
		const l = radialLayout([node("d", "domain"), node("f")], [e("f", "d")]);
		const c = treeControl(l, "f");
		const t = l.angle.get("f")!;
		expect(Math.atan2(c.y, c.x)).toBeCloseTo(Math.atan2(Math.sin(t), Math.cos(t)), 6);
		expect(Math.hypot(c.x, c.y)).toBeCloseTo((l.ringRadii[1]! + l.ringRadii[2]!) / 2, 6);
		const cc = crossControl({ x: 100, y: 0 }, { x: 0, y: 100 });
		expect(cc.x).toBeCloseTo(27.5, 9);
		expect(cc.y).toBeCloseTo(27.5, 9);
		expect(curvePath({ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 })).toBe("M0.0,0.0Q1.0,1.0 2.0,0.0");
	});

	it("sector paths close, and a full ring draws as two half arcs each way", () => {
		expect(sectorPath(10, 20, 0, Math.PI / 2)).toMatch(/^M10\.0,0\.0L20\.0,0\.0A20\.0,20\.0 0 0 1 .*Z$/);
		expect(sectorPath(10, 20, 0, 2 * Math.PI).match(/A/g)?.length).toBe(4);
	});

	it("jumps to a concept at the radial wedge-open zoom, not the force layout's", () => {
		// A 20-unit wedge opens past RADIAL_EXPAND_PX on screen: 30px / 20 = 1.5.
		expect(radialCentreScale(20, 0.2)).toBeCloseTo((RADIAL_EXPAND_PX * 1.25) / 20, 6);
		// Never below the current zoom or the radial auto-open floor; capped.
		expect(radialCentreScale(20, 3)).toBe(3);
		expect(radialCentreScale(100_000, 0.01)).toBe(RADIAL_MIN_AUTO_K);
		expect(radialCentreScale(0.1, 1)).toBe(8);
	});

	it("parses the stored layout kind, defaulting to radial", () => {
		expect(parseLayoutKind("force")).toBe("force");
		expect(parseLayoutKind("radial")).toBe("radial");
		expect(parseLayoutKind(null)).toBe("radial");
		expect(parseLayoutKind("junk")).toBe("radial");
		expect(parseLayoutKind("gource")).toBe("radial"); // the Graph component only lays out radial/force
		expect(parseViewKind("gource")).toBe("gource");
		expect(parseViewKind("force")).toBe("force");
		expect(parseViewKind(undefined)).toBe("radial");
	});
});

describe("long paths to the vault", () => {
	const chain = (n: number): { nodes: GraphNode[]; edges: Edge[] } => {
		const nodes = [node("c-0", "domain"), ...Array.from({ length: n - 1 }, (_, i) => node(`c-${i + 1}`))];
		const edges = Array.from({ length: n - 1 }, (_, i) => e(`c-${i + 1}`, `c-${i}`));
		return { nodes, edges };
	};

	it("a 5k-deep chain: layout, path and the panel's rows stay fast (rows via an id index)", () => {
		const g = chain(5000);
		const t0 = performance.now();
		const l = radialLayout(g.nodes, g.edges);
		const path = pathToVault(l, "c-4999");
		const rows = pathEntries(path, new Map(g.nodes.map((n) => [n.id, n])));
		const ms = performance.now() - t0;
		expect(path.length).toBe(5000);
		expect(rows[0]).toEqual({ id: "c-0", title: "c-0", type: "domain" });
		expect(rows[4999]!.id).toBe("c-4999");
		expect(ms).toBeLessThan(1500);
		// unknown ids still get a row
		expect(pathEntries(["ghost"], new Map())).toEqual([{ id: "ghost", title: "ghost", type: "pending" }]);
	});

	it("trimPath keeps the domain plus the concepts nearest the selection, and counts the collapsed hops", () => {
		const path = Array.from({ length: 100 }, (_, i) => `c-${i}`);
		const t = trimPath(path);
		expect(t.shown.length).toBe(PATH_MOUNT_MAX);
		expect(t.shown[0]).toBe("c-0");
		expect(t.shown[t.shown.length - 1]).toBe("c-99");
		expect(t.skipped).toBe(100 - PATH_MOUNT_MAX);
		expect(t.gapFrom).toBe("c-0");
		expect(t.gapTo).toBe(`c-${100 - PATH_MOUNT_MAX + 1}`);
		expect(trimPath(["a", "b"])).toEqual({ shown: ["a", "b"], skipped: 0, gapFrom: null, gapTo: null });
	});
});

describe("panel and stats-bar helpers", () => {
	const nodes = [node("d", "domain"), node("f"), node("s", "story"), node("loose", "glossary")];
	const edges = [e("f", "d"), e("s", "f")];
	const l = radialLayout(nodes, edges);
	const byId = new Map(nodes.map((n) => [n.id, n]));

	it("'N rings' counts the placed rings, not the Unplaced ring", () => {
		expect(l.unplacedRing).toBe(4);
		expect(l.ringRadii.length - 1).toBe(4);
		expect(placedRingCount(l)).toBe(3);
	});

	it("path rows wait for a layout built from the graph the panel reads", () => {
		const graphA = { nodes, edges };
		const graphB = { nodes: [...nodes], edges: [...edges] }; // a refresh, not re-laid out yet
		expect(vaultPathRows(l, graphA, graphA, "s", byId)?.map((r) => r.id)).toEqual(["d", "f", "s"]);
		expect(vaultPathRows(l, graphA, graphB, "s", byId)).toBeNull(); // no stale hops, no false "Unplaced"
		expect(vaultPathRows(l, graphA, graphA, null, byId)).toBeNull();
		expect(vaultPathRows(null, null, graphA, "s", byId)).toBeNull();
		expect(vaultPathRows(l, graphA, graphA, "loose", byId)).toEqual([]); // genuinely unplaced
	});
});

describe("wedges wider than π", () => {
	it("centre on the middle of their arc, not on an edge", () => {
		// One domain, 200 leaves; wedges of 150: the first spans 3/4 of the circle.
		const nodes = [node("d", "domain"), ...Array.from({ length: 200 }, (_, i) => node(`t-${String(i).padStart(3, "0")}`, "task"))];
		const edges = nodes.slice(1).map((n) => e(n.id, "d"));
		const l = radialLayout(nodes, edges);
		const { index, geom } = buildWedges(l, (id) => id, 150);
		const [first] = [...index.clusters.values()];
		const angles = first!.members.map((m) => l.angle.get(m)!);
		const span = Math.max(...angles) - Math.min(...angles);
		expect(span).toBeGreaterThan(Math.PI);
		const mid = (Math.max(...angles) + Math.min(...angles)) / 2;
		const g = geom.get(first!.id)!;
		const t = Math.atan2(g.y, g.x);
		const diff = Math.abs(Math.atan2(Math.sin(t - mid), Math.cos(t - mid)));
		expect(diff).toBeLessThan(1e-6);
		for (const m of first!.members) {
			const p = l.pos.get(m)!;
			expect(Math.hypot(p.x - g.x, p.y - g.y)).toBeLessThanOrEqual(g.R);
		}
	});
});
