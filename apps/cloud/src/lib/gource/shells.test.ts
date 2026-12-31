import type { Edge, GraphNode } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { LEVELS, levelKey, levelRadii, levelsOf, liveLevels, MAX_SHELLS, outerRadius, rankOf, shellInfo, shellsAt } from "./shells.js";

const n = (id: string, type: string): GraphNode => ({ id, title: id, type, tags: [], degree: 1 });
const e = (from: string, to: string, relation = "part_of"): Edge => ({ from, to, relation });
const counts = (by: Record<number, number>): Int32Array => {
	const out = new Int32Array(LEVELS);
	for (const [k, v] of Object.entries(by)) out[Number(k)] = v;
	return out;
};

describe("shell levels", () => {
	it("ranks types from the core outward: epics, domains, features, specs, stories and decisions, leaves", () => {
		expect(["epic", "domain", "feature", "spec", "decision", "task", "story", "custom-thing", "constructor"].map(rankOf)).toEqual([0, 1, 2, 3, 3, 4, 3, 4, 4]);
	});

	it("puts a sub-task a shell outside its task, following part_of, realizes and realized_by", () => {
		const nodes = [n("d", "domain"), n("t1", "task"), n("t2", "task"), n("t3", "task"), n("s", "concept")];
		const l = levelsOf(nodes, [e("t1", "d"), e("t2", "t1"), e("t3", "t2", "realizes"), e("t1", "s", "realized_by"), e("t3", "s", "related_to")]);
		expect(Object.fromEntries(l)).toEqual({ d: levelKey(1, 0), t1: levelKey(4, 0), t2: levelKey(4, 1), s: levelKey(4, 1), t3: levelKey(4, 2) });
	});

	it("keeps a task that realizes a story a task, not a sub-task", () => {
		const l = levelsOf([n("s", "story"), n("t", "task")], [e("t", "s", "realizes")]);
		expect(l.get("t")).toBe(levelKey(4, 0));
	});

	it("keeps an epic inside the domain it is part of", () => {
		const l = levelsOf([n("d", "domain"), n("ep", "epic")], [e("ep", "d")]);
		expect(l.get("ep")).toBeLessThan(l.get("d")!);
	});

	it("takes the longest chain, whatever order the edges come in", () => {
		const nodes = ["a", "b", "c"].map((id) => n(id, "feature"));
		const edges = [e("c", "a"), e("c", "b"), e("b", "a")];
		for (const es of [edges, [...edges].reverse()]) expect(levelsOf(nodes, es).get("c")).toBe(levelKey(2, 2));
	});

	it("survives a cycle, the same way every time", () => {
		const nodes = ["a", "b", "c"].map((id) => n(id, "task"));
		const edges = [e("a", "b"), e("b", "a"), e("c", "b")];
		const l = levelsOf(nodes, edges);
		expect(Object.fromEntries(l)).toEqual({ a: levelKey(4, 0), b: levelKey(4, 1), c: levelKey(4, 2) });
		expect(levelsOf([...nodes].reverse(), [...edges].reverse())).toEqual(l);
	});

	it("cuts a cycle on the cycle, never at a concept hanging off it", () => {
		const l = levelsOf(["a", "y", "z"].map((id) => n(id, "task")), [e("y", "z"), e("z", "y"), e("a", "z")]);
		expect(Object.fromEntries(l)).toEqual({ a: levelKey(4, 2), y: levelKey(4, 0), z: levelKey(4, 1) });
	});

	/** Every containment edge whose child is not outside its container. */
	const broken = (ids: string[], edges: Edge[]) => {
		const l = levelsOf(ids.map((id) => n(id, "task")), edges);
		return edges.filter((x) => l.get(x.from)! <= l.get(x.to)!).map((x) => `${x.from} in ${x.to}`);
	};

	it("keeps a cycle member's container outside that cycle", () => {
		// a and b contain each other, so do y and z, and a is part of z.
		const edges = [e("a", "b"), e("b", "a"), e("y", "z"), e("z", "y"), e("a", "z")];
		expect(Object.fromEntries(levelsOf(["a", "b", "y", "z"].map((id) => n(id, "task")), edges))).toEqual({ y: levelKey(4, 0), z: levelKey(4, 1), a: levelKey(4, 2), b: levelKey(4, 3) });
		expect(broken(["a", "b", "y", "z"], edges)).toEqual(["a in b", "y in z"]);
	});

	it("cuts one edge per cycle along a chain of cycles, and survives a very deep one", () => {
		// a0<->a1, each inside a member of b0<->b1.
		const edges = [e("a0", "a1"), e("a1", "a0"), e("a0", "b1"), e("b0", "b1"), e("b1", "b0"), e("a1", "b0")];
		expect(broken(["a0", "a1", "b0", "b1"], edges)).toEqual(["a0 in a1", "b0 in b1"]);
		const ids = Array.from({ length: 5000 }, (_, i) => `t${String(i).padStart(4, "0")}`);
		const ring = ids.map((id, i) => e(id, ids[(i + ids.length - 1) % ids.length]!));
		expect(levelsOf(ids.map((id) => n(id, "task")), ring).get("t0001")).toBe(levelKey(4, 1));
	});

	it("folds deep nesting so a view never has more than MAX_SHELLS", () => {
		const nodes: GraphNode[] = [];
		const edges: Edge[] = [];
		for (const type of ["epic", "domain", "feature", "spec", "task"])
			for (let i = 0; i < 9; i++) {
				nodes.push(n(`${type}${i}`, type));
				if (i) edges.push(e(`${type}${i}`, `${type}${i - 1}`));
			}
		expect(new Set(levelsOf(nodes, edges).values()).size).toBeLessThanOrEqual(MAX_SHELLS);
	});
});

describe("shell radii", () => {
	const D = levelKey(1, 0), F = levelKey(2, 0), S = levelKey(3, 0), T = levelKey(4, 0);

	it("spaces only the levels that hold something, out to the outer radius", () => {
		const c = counts({ [D]: 5, [T]: 40 });
		expect(liveLevels(c)).toEqual([D, T]);
		const r = levelRadii(c);
		expect(r[T]).toBeCloseTo(outerRadius(2), 5);
		expect(r[D]).toBeLessThan(r[T]!);
		// Empty levels rest on the shell inside them.
		expect(r[F]).toBe(r[D]);
		expect(r[S]).toBe(r[D]);
	});

	it("gives a heavier level more room", () => {
		const gap = (specs: number) => {
			const r = levelRadii(counts({ [D]: 10, [F]: 50, [S]: specs, [T]: 200 }));
			return r[S]! - r[F]!;
		};
		expect(gap(180)).toBeGreaterThan(gap(20) * 1.2);
	});

	it("grows the sphere with its hierarchy, and stands on the core when empty", () => {
		for (let s = 1; s < MAX_SHELLS; s++) expect(outerRadius(s + 1)).toBeGreaterThan(outerRadius(s));
		expect([...levelRadii(counts({}))].every((r) => r > 0 && r < 1)).toBe(true);
	});
});

describe("shell names", () => {
	it("names each level by what it holds, commonest type first", () => {
		const T = levelKey(4, 0);
		const pts = [...Array(3).fill("task"), "story", "story", "glossary"].map((type: string) => ({ type, level: T }));
		const info = shellInfo([{ type: "task", level: T + 1 }, ...pts]);
		expect(info).toEqual([
			{ key: T, count: 6, name: "Tasks", holds: "tasks · stories · glossaries", one: "tasks · stories · glossaries" },
			{ key: T + 1, count: 1, name: "Sub-tasks", holds: "sub-tasks", one: "sub-task" },
		]);
	});
	it("names a replay's shells from what is born so far", () => {
		const pts = ["spec", "decision", "decision"].map((type) => ({ type, level: levelKey(3, 0) }));
		const born = [10, 20, 30];
		expect(shellsAt(pts, born, 5)).toEqual([]);
		expect(shellsAt(pts, born, 10)).toMatchObject([{ count: 1, name: "Specs", one: "spec" }]);
		expect(shellsAt(pts, born, 30)).toMatchObject([{ count: 3, name: "Decisions", holds: "decisions · specs" }]);
	});
	it("cuts a long list short", () => {
		const pts = ["a", "b", "c", "d", "e"].map((type) => ({ type, level: 16 }));
		expect(shellInfo(pts)[0]!.holds).toBe("as · bs · cs · 2 more");
	});
});
