// The Gource sphere's shells (SPEC-CLOUD "Gource mode"): one per hierarchy
// level the view actually holds. A concept's level is its type's rank (epics,
// domains, features, specs, stories and decisions, then tasks and leaves) plus how
// deeply it is nested inside concepts of the same rank (a sub-task sits one
// shell outside its task). Levels nobody is on have no shell, and each
// shell's gap follows how many concepts it holds. Pure and deterministic.

import type { Edge, GraphNode } from "@brainz/contracts";

/** Type ranks, core outward: 0 epics, 1 domains, 2 features, 3 specs, stories and decisions, 4 tasks and every other leaf. */
export const RANKS = 5;
/** Deepest nesting inside one rank that still gets its own shell. */
export const MAX_NEST = 3;
/** Level keys: `rank * (MAX_NEST + 1) + nest`, ordered core → surface. */
export const LEVELS = RANKS * (MAX_NEST + 1);
/** Most shells a view draws; deeper nesting folds into the shell above until it fits. */
export const MAX_SHELLS = 8;

const TYPE_RANK: Readonly<Record<string, number>> = { epic: 0, domain: 1, feature: 2, milestone: 2, iteration: 2, spec: 3, story: 3, decision: 3 };

export function rankOf(type: string): number {
	return Object.hasOwn(TYPE_RANK, type) ? TYPE_RANK[type]! : RANKS - 1;
}
export const levelKey = (rank: number, nest: number): number => rank * (MAX_NEST + 1) + nest;
export const levelRank = (key: number): number => Math.floor(key / (MAX_NEST + 1));
export const levelNest = (key: number): number => key % (MAX_NEST + 1);

/** The containing concept and the contained one an edge joins, or null when it isn't a hierarchy edge. */
function containment(e: Edge): { parent: string; child: string } | null {
	if (e.relation === "part_of" || e.relation === "realizes") return { parent: e.to, child: e.from };
	if (e.relation === "realized_by") return { parent: e.from, child: e.to };
	return null;
}

/**
 * Each concept's level key. Nesting is the longest chain of same-rank
 * containers above it (`part_of`, `realizes`, `realized_by`), so a concept is
 * always outside every container of its rank or an inner one. A cycle loses
 * only the edge that closes it; its members keep every other container.
 */
export function levelsOf(nodes: readonly GraphNode[], edges: readonly Edge[]): Map<string, number> {
	const rank = new Map(nodes.map((n) => [n.id, rankOf(n.type)]));
	const inside = new Map<string, string[]>();
	const waiting = new Map<string, number>();
	for (const e of edges) {
		const c = containment(e);
		if (!c || c.parent === c.child) continue;
		const r = rank.get(c.parent);
		if (r === undefined || r !== rank.get(c.child)) continue;
		const kids = inside.get(c.parent);
		if (kids) kids.push(c.child);
		else inside.set(c.parent, [c.child]);
		waiting.set(c.child, (waiting.get(c.child) ?? 0) + 1);
	}
	const nest = new Map<string, number>();
	const settled = new Set<string>();
	/** Edges dropped to break a cycle, as `container\nconcept`. */
	const cut = new Set<string>();
	const settle = (first: string): void => {
		const queue = [first];
		settled.add(first);
		for (let q = 0; q < queue.length; q++) {
			const id = queue[q]!;
			const next = (nest.get(id) ?? 0) + 1;
			for (const kid of inside.get(id) ?? []) {
				if (cut.has(`${id}\n${kid}`)) continue;
				nest.set(kid, Math.max(nest.get(kid) ?? 0, next));
				const left = waiting.get(kid)! - 1;
				waiting.set(kid, left);
				if (left === 0) (settled.add(kid), queue.push(kid));
			}
		}
	};
	for (const id of inside.keys()) if (!waiting.has(id)) settle(id);
	// Whatever is left is on a cycle or below one. Walk it outward (in id order) and cut each edge
	// that leads back into the walk's own path: always an edge of a cycle, so every other one holds.
	const stuck = [...waiting.keys()].filter((id) => !settled.has(id)).sort();
	const kidsOf = (id: string): string[] => (inside.get(id) ?? []).filter((kid) => !settled.has(kid)).sort();
	const walked = new Set<string>();
	const onPath = new Set<string>();
	for (const start of stuck) {
		if (walked.has(start)) continue;
		const path = [{ id: start, kids: kidsOf(start), at: 0 }];
		walked.add(start), onPath.add(start);
		while (path.length > 0) {
			const top = path.at(-1)!;
			const kid = top.kids[top.at++];
			if (kid === undefined) path.pop(), onPath.delete(top.id);
			else if (onPath.has(kid)) waiting.set(kid, waiting.get(kid)! - 1), cut.add(`${top.id}\n${kid}`);
			else if (!walked.has(kid)) {
				walked.add(kid), onPath.add(kid);
				path.push({ id: kid, kids: kidsOf(kid), at: 0 });
			}
		}
	}
	for (const id of stuck.filter((x) => waiting.get(x) === 0)) settle(id);

	const keysAt = (cap: number): Map<string, number> => new Map(nodes.map((n) => [n.id, levelKey(rank.get(n.id)!, Math.min(cap, nest.get(n.id) ?? 0))]));
	for (let cap = MAX_NEST; cap > 0; cap--) {
		const keys = keysAt(cap);
		if (new Set(keys.values()).size <= MAX_SHELLS) return keys;
	}
	return keysAt(0);
}

/** The outermost radius for a number of shells: a bigger hierarchy is a bigger sphere. */
export function outerRadius(shells: number): number {
	return shells <= 0 ? CORE_GAP : shells === 1 ? 1.3 : shells === 2 ? 2.3 : 3.3 + (shells - 3) * 0.4;
}
/** Clear space around the vault's mark, inside the first shell. */
const CORE_GAP = 0.45;

/**
 * The radius per level key for these per-level counts, into `out`. Each
 * live level's gap from the one inside it grows with the square root of its
 * count (a sphere's area grows with the square of its radius). A level with
 * no concepts rests on the shell inside it, so a new shell emerges from there.
 */
export function levelRadii(counts: ArrayLike<number>, out: Float32Array = new Float32Array(LEVELS)): Float32Array {
	let shells = 0;
	let most = 0;
	for (let k = 0; k < LEVELS; k++) if (counts[k]! > 0) (shells++, (most = Math.max(most, counts[k]!)));
	let total = 0;
	for (let k = 0; k < LEVELS; k++) if (counts[k]! > 0) total += gapWeight(counts[k]!, most);
	const room = outerRadius(shells) - CORE_GAP;
	let r = CORE_GAP;
	for (let k = 0; k < LEVELS; k++) {
		if (counts[k]! > 0) r += (room * gapWeight(counts[k]!, most)) / total;
		out[k] = r;
	}
	return out;
}
const gapWeight = (count: number, most: number): number => 0.6 + Math.sqrt(count / most);

/** The live level keys (count > 0), core → surface. */
export function liveLevels(counts: ArrayLike<number>): number[] {
	const out: number[] = [];
	for (let k = 0; k < LEVELS; k++) if (counts[k]! > 0) out.push(k);
	return out;
}

export interface ShellInfo {
	key: number;
	count: number;
	/** Short name (the depth button): its commonest type, "Tasks", "Sub-tasks". */
	name: string;
	/** Every type on it, commonest first: "tasks · stories · 3 more". */
	holds: string;
	/** `holds` for a count of one: "task" (the same list when several types share the shell). */
	one: string;
}

const spaced = (type: string): string => type.replace(/[-_]+/g, " ");
function plural(type: string): string {
	const t = spaced(type);
	if (/[^aeiou]y$/.test(t)) return `${t.slice(0, -1)}ies`;
	return /(s|x|ch|sh)$/.test(t) ? `${t}es` : `${t}s`;
}

/** What each shell holds, core → surface, from the concepts on it now. */
export function shellInfo(points: Iterable<{ type: string; level: number }>): ShellInfo[] {
	const types = new Map<number, Map<string, number>>();
	for (const p of points) {
		let m = types.get(p.level);
		if (!m) types.set(p.level, (m = new Map()));
		m.set(p.type, (m.get(p.type) ?? 0) + 1);
	}
	const out: ShellInfo[] = [];
	for (const [key, m] of [...types].sort((a, b) => a[0] - b[0])) {
		const names = [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([t]) => plural(t));
		const depth = levelNest(key);
		const prefix = "sub-".repeat(depth);
		const top = `${prefix}${names[0]!}`;
		const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
		const holds = prefix + shown.join(" · ");
		const one = m.size === 1 ? prefix + spaced([...m.keys()][0]!) : holds;
		let count = 0;
		for (const c of m.values()) count += c;
		out.push({ key, count, name: top[0]!.toUpperCase() + top.slice(1), holds, one });
	}
	return out;
}

/** The shells at time `t`: only the points born by then (`bornAt`, per point) count or lend a name. */
export function shellsAt(points: readonly { type: string; level: number }[], bornAt: ArrayLike<number>, t: number): ShellInfo[] {
	return shellInfo(points.filter((_, i) => bornAt[i]! <= t));
}
