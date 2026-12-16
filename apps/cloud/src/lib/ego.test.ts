import type { Edge, GraphNode } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { egoIndex, egoLayout, nextTrail, relationLabel } from "./ego";

const n = (id: string, degree = 1, type = "feature"): GraphNode => ({ id, title: id.toUpperCase(), type, tags: [], degree });
const e = (from: string, to: string, relation: string): Edge => ({ from, to, relation });

describe("ego layout", () => {
	const nodes = [n("c", 6), n("dom", 4, "domain"), n("t1"), n("t2"), n("spec", 3, "spec"), n("dec", 2, "decision"), n("far1", 5), n("far2", 1), n("ghost")];
	const edges = [
		e("c", "dom", "part_of"),
		e("t1", "c", "realizes"),
		e("t2", "c", "realizes"),
		e("c", "spec", "governed_by"),
		e("c", "spec", "part_of"), // two edges to one neighbour: the strongest relation wins
		e("dec", "c", "references"),
		e("dom", "far1", "related_to"),
		e("spec", "far2", "references"),
		e("t1", "dom", "part_of"), // ring 1 ↔ ring 1: not a second hop
		e("c", "c", "references"), // self-loop ignored
		e("c", "missing", "references"), // dangling endpoint ignored
	];
	const index = egoIndex(nodes, edges);

	it("puts direct neighbours on ring 1, grouped by relation (strongest first)", () => {
		const l = egoLayout(index, "c");
		expect(l.nodes[0]).toMatchObject({ id: "c", ring: 0, x: 0, y: 0 });
		const ring1 = l.nodes.filter((x) => x.ring === 1);
		expect(ring1.map((x) => x.id).sort()).toEqual(["dec", "dom", "spec", "t1", "t2"]);
		expect(l.groups.map((g) => [g.relation, g.count])).toEqual([
			["part_of", 2],
			["realizes", 2],
			["references", 1],
		]);
		expect(ring1.find((x) => x.id === "spec")).toMatchObject({ relation: "part_of", dir: "out" });
		expect(ring1.find((x) => x.id === "t1")).toMatchObject({ relation: "realizes", dir: "in" });
		for (const x of ring1) expect(Math.hypot(x.x, x.y)).toBeCloseTo(l.r1, 6);
		// Sectors tile the circle without overlap.
		const spans = l.groups.map((g) => g.a1 - g.a0);
		expect(spans.reduce((a, b) => a + b, 0)).toBeCloseTo(Math.PI * 2, 6);
		for (const g of l.groups) {
			for (const x of ring1.filter((r) => r.relation === g.relation)) expect(x.angle > g.a0 && x.angle < g.a1).toBe(true);
		}
		expect(l.nodes.some((x) => x.ring === 2)).toBe(false);
	});

	it("adds second-hop neighbours on ring 2 when asked, each hung off one ring-1 node", () => {
		const l = egoLayout(index, "c", { hops: 2 });
		const ring2 = l.nodes.filter((x) => x.ring === 2);
		expect(ring2.map((x) => [x.id, x.via]).sort()).toEqual([
			["far1", "dom"],
			["far2", "spec"],
		]);
		expect(l.total2).toBe(2);
		expect(l.hidden2).toBe(0);
		for (const x of ring2) expect(Math.hypot(x.x, x.y)).toBeCloseTo(l.r2, 6);
	});

	it("caps ring 2, keeping the best-connected", () => {
		const l = egoLayout(index, "c", { hops: 2, max2: 1 });
		expect(l.nodes.filter((x) => x.ring === 2).map((x) => x.id)).toEqual(["far1"]);
		expect(l.hidden2).toBe(1);
	});

	it("grows ring 1 with its population and handles an isolated node", () => {
		const hub = [n("hub", 400), ...Array.from({ length: 400 }, (_, i) => n(`m${i}`))];
		const big = egoLayout(egoIndex(hub, hub.slice(1).map((m) => e(m.id, "hub", "part_of"))), "hub");
		expect(big.r1).toBeGreaterThan(2000);
		const lone = egoLayout(egoIndex([n("solo")], []), "solo", { hops: 2 });
		expect(lone.nodes).toHaveLength(1);
		expect(lone.groups).toEqual([]);
	});

	it("lays out a hub of a 5k vault quickly", () => {
		const N = 5000;
		const many = Array.from({ length: N }, (_, i) => n(`k${i}`, 3));
		const edges5k: Edge[] = [];
		for (let i = 1; i < N; i++) edges5k.push(e(`k${i}`, `k${i % 50}`, i % 3 === 0 ? "part_of" : "references"));
		const t0 = performance.now();
		const idx = egoIndex(many, edges5k);
		const l = egoLayout(idx, "k0", { hops: 2 });
		expect(performance.now() - t0).toBeLessThan(500);
		expect(l.nodes.filter((x) => x.ring === 1).length).toBeGreaterThan(90);
		expect(l.nodes.filter((x) => x.ring === 2).length).toBeLessThanOrEqual(360);
	});
});

describe("ego trail", () => {
	it("appends, truncates on revisit, and caps", () => {
		expect(nextTrail([], "a")).toEqual(["a"]);
		expect(nextTrail(["a", "b"], "c")).toEqual(["a", "b", "c"]);
		expect(nextTrail(["a", "b", "c"], "b")).toEqual(["a", "b"]);
		expect(nextTrail(["a", "b", "c"], "d", 3)).toEqual(["b", "c", "d"]);
	});

	it("labels relations with their direction", () => {
		expect(relationLabel("part_of", "out")).toBe("part of →");
		expect(relationLabel("governed_by", "in")).toBe("← governed by");
	});
});
