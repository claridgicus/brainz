// The Gource sphere's layout (SPEC-CLOUD "Gource mode"; James picked shells
// by type, decision-gource-sphere): the vault at the centre, then three
// concentric shells, inner core = domains; middle = epics, features, specs,
// decisions; outer = tasks and every other leaf. Each domain is a
// "continent": its concepts cluster around the domain's direction on every
// shell, so a domain reads as a column from the core to the surface.
// Pure and deterministic (positions hash the concept id, no randomness).

import type { Edge, GraphNode } from "@brainz/contracts";
import { VAULT_ID, type RadialLayout } from "#lib/graph-radial.ts";

export type Shell = 0 | 1 | 2;

/** Shell radii (world units), core → outer. */
export const SHELL_RADII: readonly [number, number, number] = [1, 2.15, 3.3];
export const SHELL_NAMES = ["Core", "Middle", "Outer"] as const;

const MIDDLE_TYPES: ReadonlySet<string> = new Set(["epic", "feature", "spec", "decision", "milestone", "iteration"]);

/** Which shell a concept type sits on. */
export function shellOf(type: string): Shell {
	if (type === "domain") return 0;
	if (MIDDLE_TYPES.has(type)) return 1;
	return 2;
}

export interface SpherePoint {
	id: string;
	type: string;
	title: string;
	shell: Shell;
	/** The domain (continent) it belongs to; null when no path reaches one. */
	domain: string | null;
	/** Tree parent ("@vault" for domains), from the radial layout. */
	parent: string | null;
	x: number;
	y: number;
	z: number;
}

export interface SphereLayout {
	points: SpherePoint[];
	/** Unit direction per domain id. */
	domainDir: Map<string, [number, number, number]>;
}

/** FNV-1a → [0, 1). */
function hash01(s: string, salt = 0): number {
	let h = 2166136261 ^ salt;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
	h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
	h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0;
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

type V3 = [number, number, number];
const norm = (v: V3): V3 => {
	const l = Math.hypot(v[0], v[1], v[2]) || 1;
	return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** `n` directions spread evenly over the sphere (a Fibonacci lattice). */
export function fibonacciDirections(n: number): V3[] {
	const out: V3[] = [];
	const golden = Math.PI * (3 - Math.sqrt(5));
	for (let i = 0; i < n; i++) {
		const y = n === 1 ? 0 : 1 - (2 * (i + 0.5)) / n;
		const r = Math.sqrt(Math.max(0, 1 - y * y));
		const th = i * golden;
		out.push([Math.cos(th) * r, y, Math.sin(th) * r]);
	}
	return out;
}

/**
 * Lay the scene out. Domains (the radial layout's ring-1 roots, in its
 * order) get evenly spread directions; every other concept sits on its
 * type's shell inside a cap around its domain's direction (the cap grows
 * with the domain's size, so big domains are bigger continents). Concepts no
 * domain reaches share one extra continent.
 */
export function sphereLayout(nodes: readonly GraphNode[], radial: RadialLayout): SphereLayout {
	const roots = radial.children.get(VAULT_ID) ?? [];
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const unplacedKey = "@unplaced";
	const continents = [...roots];
	const hasUnplaced = nodes.some((n) => !radial.domainOf.has(n.id));
	if (hasUnplaced) continents.push(unplacedKey);
	const dirs = fibonacciDirections(Math.max(1, continents.length));
	const domainDir = new Map<string, V3>(continents.map((d, i) => [d, dirs[i]!]));
	const size = new Map<string, number>();
	for (const n of nodes) {
		const d = radial.domainOf.get(n.id) ?? unplacedKey;
		size.set(d, (size.get(d) ?? 0) + 1);
	}
	// The largest cap any continent may take (half the spacing between neighbours, roughly).
	const spacing = Math.sqrt((4 * Math.PI) / Math.max(1, continents.length));
	const points: SpherePoint[] = [];
	for (const n of nodes) {
		const shell = shellOf(n.type);
		const dKey = radial.domainOf.get(n.id) ?? unplacedKey;
		const c = domainDir.get(dKey) ?? [0, 1, 0];
		const r = SHELL_RADII[shell];
		let dir: V3 = c;
		if (!(n.type === "domain" && dKey === n.id)) {
			const share = Math.sqrt((size.get(dKey) ?? 1) / Math.max(1, nodes.length));
			const cap = Math.min(spacing * 0.62, 0.12 + share * 1.6) * (shell === 0 ? 0.35 : shell === 1 ? 0.75 : 1);
			const u = norm(cross(c, Math.abs(c[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
			const w = cross(c, u);
			const a = hash01(n.id, 1) * Math.PI * 2;
			const rr = Math.sqrt(hash01(n.id, 2)) * cap;
			dir = norm([
				c[0] + u[0] * Math.cos(a) * rr + w[0] * Math.sin(a) * rr,
				c[1] + u[1] * Math.cos(a) * rr + w[1] * Math.sin(a) * rr,
				c[2] + u[2] * Math.cos(a) * rr + w[2] * Math.sin(a) * rr,
			]);
		}
		const parent = radial.parent.get(n.id);
		points.push({
			id: n.id,
			type: n.type,
			title: byId.get(n.id)?.title ?? n.id,
			shell,
			domain: dKey === unplacedKey ? null : dKey,
			parent: parent === undefined ? null : parent === VAULT_ID ? "@vault" : parent,
			x: dir[0] * r,
			y: dir[1] * r,
			z: dir[2] * r,
		});
	}
	return { points, domainDir };
}

/** Undirected neighbours of `id` (the click view's arcs), from the scene's edges. */
export function neighboursOf(id: string, edges: readonly Edge[]): Set<string> {
	const out = new Set<string>();
	for (const e of edges) {
		if (e.from === id && e.to !== id) out.add(e.to);
		else if (e.to === id && e.from !== id) out.add(e.from);
	}
	return out;
}
