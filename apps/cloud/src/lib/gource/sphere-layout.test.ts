import type { Edge, GraphNode } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { radialLayout } from "#lib/graph-radial.ts";
import { fibonacciDirections, neighboursOf, SHELL_RADII, shellOf, sphereLayout } from "./sphere-layout";

const n = (id: string, type: string): GraphNode => ({ id, title: id, type, tags: [], degree: 1 });
const e = (from: string, to: string, relation = "part_of"): Edge => ({ from, to, relation });

describe("sphere layout", () => {
	it("puts types on their shells: domains core, epics/features/specs/decisions middle, the rest outer", () => {
		expect(shellOf("domain")).toBe(0);
		for (const t of ["epic", "feature", "spec", "decision"]) expect(shellOf(t)).toBe(1);
		for (const t of ["task", "story", "constraint", "glossary", "custom-thing"]) expect(shellOf(t)).toBe(2);
	});

	it("spreads directions evenly and unit-length", () => {
		const d = fibonacciDirections(14);
		for (const v of d) expect(Math.hypot(...v)).toBeCloseTo(1, 9);
		let min = Infinity;
		for (let i = 0; i < d.length; i++) for (let j = i + 1; j < d.length; j++) min = Math.min(min, Math.hypot(d[i]![0] - d[j]![0], d[i]![1] - d[j]![1], d[i]![2] - d[j]![2]));
		expect(min).toBeGreaterThan(0.6);
	});

	const nodes = [n("d1", "domain"), n("d2", "domain"), n("f1", "feature"), n("t1", "task"), n("t2", "task"), n("f2", "feature"), n("lone", "glossary")];
	const edges = [e("f1", "d1"), e("t1", "f1"), e("t2", "f1"), e("f2", "d2"), e("t1", "f2", "references")];
	const layout = sphereLayout(nodes, radialLayout(nodes, edges));
	const at = new Map(layout.points.map((p) => [p.id, p]));

	it("places each concept on its shell radius, deterministically", () => {
		for (const p of layout.points) expect(Math.hypot(p.x, p.y, p.z)).toBeCloseTo(SHELL_RADII[p.shell], 6);
		expect(sphereLayout(nodes, radialLayout(nodes, edges)).points).toEqual(layout.points);
	});

	it("keeps a domain's concepts on its continent and tracks parents", () => {
		const dir = (id: string) => {
			const p = at.get(id)!;
			const l = Math.hypot(p.x, p.y, p.z);
			return [p.x / l, p.y / l, p.z / l];
		};
		const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
		// t1 hangs under d1 (via f1): closer to d1's direction than to d2's.
		expect(dot(dir("t1"), dir("d1"))).toBeGreaterThan(dot(dir("t1"), dir("d2")));
		expect(at.get("d1")).toMatchObject({ parent: "@vault", domain: "d1", shell: 0 });
		expect(at.get("t1")).toMatchObject({ parent: "f1", domain: "d1", shell: 2 });
		// No domain reaches it: the shared "unplaced" continent, no parent.
		expect(at.get("lone")).toMatchObject({ domain: null, parent: null, shell: 2 });
	});

	it("lists a concept's undirected neighbours", () => {
		expect([...neighboursOf("t1", edges)].sort()).toEqual(["f1", "f2"]);
		expect([...neighboursOf("lone", edges)]).toEqual([]);
	});
});
