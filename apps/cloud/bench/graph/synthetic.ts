// Deterministic synthetic vault graphs for the graph-view bench + UI e2e
// (never real vault data). Shape mimics a product vault: domains as the spine,
// features/stories/specs/tasks `part_of` a domain (stories/tasks often via a
// feature), plus local cross-links (realizes, governs, depends_on, …).
import type { Edge, GraphNode, GraphPayload } from "@brainz/contracts";

// Mulberry32 — tiny seeded PRNG so every run builds the same graph.
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const MIX: [string, number][] = [
	["feature", 0.16],
	["story", 0.16],
	["spec", 0.14],
	["task", 0.2],
	["decision", 0.08],
	["workflow", 0.06],
	["constraint", 0.06],
	["pattern", 0.04],
	["glossary", 0.04],
	["concept", 0.06],
];

/**
 * A synthetic graph of `n` concepts (~n/`domainSize` domains, ~3.5 edges per
 * concept). `orphans` = share of non-domain concepts filed under no domain (no
 * `part_of`) that still link locally — like a real vault's loose tasks/specs,
 * which the old type-bucket clustering lumped into "Unfiled <type>".
 */
export function syntheticGraph(n: number, seed = 42, domainSize = 40, orphans = 0): GraphPayload {
	const rand = rng(seed + n);
	const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
	const domainCount = Math.max(3, Math.round(n / domainSize));
	const nodes: GraphNode[] = [];
	const edges: Edge[] = [];
	const domains: string[] = [];
	for (let i = 0; i < domainCount; i++) {
		const id = `domain-${i}`;
		domains.push(id);
		nodes.push({ id, title: `Domain ${i}`, type: "domain", tags: [], degree: 0 });
	}
	// Per-domain member lists so cross-links stay mostly local (realistic).
	const byDomain = new Map<string, string[]>(domains.map((d) => [d, []]));
	const features = new Map<string, string[]>(domains.map((d) => [d, []]));
	for (let i = nodes.length; i < n; i++) {
		let r = rand();
		let type = "concept";
		for (const [t, w] of MIX) {
			if ((r -= w) <= 0) {
				type = t;
				break;
			}
		}
		const id = `${type}-${i}`;
		const domain = pick(domains);
		nodes.push({ id, title: `${type[0]!.toUpperCase()}${type.slice(1)} ${i}`, type, tags: [], degree: 0 });
		const feats = features.get(domain)!;
		// Stories/tasks hang off a feature when the domain has one (2-level part_of).
		const parent = (type === "story" || type === "task") && feats.length > 0 && rand() < 0.7 ? pick(feats) : domain;
		// (rand() only consumed when orphans > 0, so the default graphs are unchanged.)
		const orphan = orphans > 0 && rand() < orphans;
		if (orphan) edges.push({ from: id, to: pick(feats.length > 0 ? feats : [domain]), relation: pick(["realizes", "depends_on", "references"]) });
		else edges.push({ from: id, to: parent, relation: "part_of" });
		if (type === "feature") feats.push(id);
		const local = byDomain.get(domain)!;
		const extra = Math.floor(rand() * 4);
		for (let k = 0; k < extra && local.length > 0; k++) {
			const other = rand() < 0.85 ? pick(local) : nodes[Math.floor(rand() * nodes.length)]!.id;
			if (other === id) continue;
			edges.push({ from: id, to: other, relation: pick(["realizes", "governs", "depends_on", "references", "related_to"]) });
		}
		local.push(id);
	}
	// Dedupe (same from|relation|to) and compute degrees.
	const seen = new Set<string>();
	const deduped = edges.filter((e) => {
		const k = `${e.from}|${e.relation}|${e.to}`;
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
	const deg = new Map<string, number>();
	for (const e of deduped) {
		deg.set(e.from, (deg.get(e.from) ?? 0) + 1);
		deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
	}
	for (const node of nodes) node.degree = deg.get(node.id) ?? 0;
	return { nodes, edges: deduped };
}

/**
 * A domainless vault of `n` features in linked pairs (`a` depends_on `b`): the
 * radial layout's fallback roots, one per pair, far too many for a skeleton.
 */
export function pairsGraph(n: number): GraphPayload {
	const nodes: GraphNode[] = [];
	const edges: Edge[] = [];
	for (let i = 0; i < n; i++) nodes.push({ id: `feature-${i}`, title: `Feature ${i}`, type: "feature", tags: [], degree: 1 });
	for (let i = 0; i + 1 < n; i += 2) edges.push({ from: `feature-${i}`, to: `feature-${i + 1}`, relation: "depends_on" });
	return { nodes, edges };
}

/** One domain with `n` features part_of it: the smallest vault (toggle/camera checks). */
export function singleDomainGraph(n = 4): GraphPayload {
	const nodes: GraphNode[] = [{ id: "domain-0", title: "Domain 0", type: "domain", tags: [], degree: n }];
	const edges: Edge[] = [];
	for (let i = 0; i < n; i++) {
		nodes.push({ id: `feature-${i}`, title: `Feature ${i}`, type: "feature", tags: [], degree: 1 });
		edges.push({ from: `feature-${i}`, to: "domain-0", relation: "part_of" });
	}
	return { nodes, edges };
}

/**
 * A vault shaped like a real product's: epics and features in domains, some
 * features inside features, specs and decisions on features, most concepts
 * tasks (half in epics), and some tasks split into sub-tasks. Every hierarchy
 * level the Gource sphere can show, heavy on the outside.
 */
export function productGraph(n: number, seed = 42): GraphPayload {
	const rand = rng(seed + n);
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
	const nodes: GraphNode[] = [];
	const edges: Edge[] = [];
	const ids: Record<string, string[]> = {};
	const add = (type: string, count: number, parentsOf: (i: number) => Array<[string, string]>): void => {
		for (let i = 0; i < count; i++) {
			const list = (ids[type] ??= []);
			const id = `${type}-${list.length}`;
			const links = parentsOf(i);
			nodes.push({ id, title: `${type[0]!.toUpperCase()}${type.slice(1)} ${list.length}`, type, tags: [], degree: 0 });
			for (const [relation, to] of links) edges.push({ from: id, to, relation });
			list.push(id);
		}
	};
	const share = (f: number): number => Math.max(1, Math.round(n * f));
	const domains = Math.max(3, Math.min(16, share(0.01)));
	add("domain", domains, () => []);
	add("epic", share(0.015), () => [["part_of", pick(ids.domain!)]]);
	const features = share(0.1);
	add("feature", features, (i) => [["part_of", i > features * 0.7 ? pick(ids.feature!) : pick(ids.domain!)]]);
	add("spec", share(0.08), () => [["part_of", pick(ids.feature!)]]);
	add("decision", share(0.1), () => [["part_of", pick(ids.feature!)]]);
	for (const [type, f] of [["story", 0.06], ["constraint", 0.04], ["workflow", 0.03]] as const) add(type, share(f), () => [["part_of", pick(ids.feature!)]]);
	const tasks = Math.max(1, n - nodes.length);
	add("task", tasks, (i) =>
		i > tasks * 0.82 ? [["part_of", pick(ids.task!)]] : rand() < 0.5 ? [["part_of", pick(ids.epic!)], ["realizes", pick(ids.feature!)]] : [["realizes", pick(ids.feature!)]],
	);
	const deg = new Map<string, number>();
	for (const e of edges) for (const id of [e.from, e.to]) deg.set(id, (deg.get(id) ?? 0) + 1);
	for (const node of nodes) node.degree = deg.get(node.id) ?? 0;
	return { nodes, edges };
}

/** Append `k` isolated glossary concepts (no edges: the radial unplaced ring). */
export function withIsolated(g: GraphPayload, k: number): GraphPayload {
	const extra: GraphNode[] = Array.from({ length: k }, (_, i) => ({ id: `isolated-${i}`, title: `Isolated ${i}`, type: "glossary", tags: [], degree: 0 }));
	return { ...g, nodes: [...g.nodes, ...extra] };
}

/** One domain with `n` tasks part_of it (Codex's case: wedges big at the fit, tasks hidden by auto zoom). */
export function fanGraph(n: number): GraphPayload {
	const nodes: GraphNode[] = [{ id: "domain-0", title: "Domain 0", type: "domain", tags: [], degree: n }];
	const edges: Edge[] = [];
	for (let i = 0; i < n; i++) {
		nodes.push({ id: `task-${i}`, title: `Task ${i}`, type: "task", tags: [], degree: 1 });
		edges.push({ from: `task-${i}`, to: "domain-0", relation: "part_of" });
	}
	return { nodes, edges };
}

/** A `part_of` chain `n` deep under one domain: the leaf's path to the vault is n long. */
export function chainGraph(n: number): GraphPayload {
	const nodes: GraphNode[] = [{ id: "chain-0", title: "Chain domain", type: "domain", tags: [], degree: 1 }];
	const edges: Edge[] = [];
	for (let i = 1; i < n; i++) {
		nodes.push({ id: `chain-${i}`, title: `Chain ${i}`, type: "feature", tags: [], degree: i === n - 1 ? 1 : 2 });
		edges.push({ from: `chain-${i}`, to: `chain-${i - 1}`, relation: "part_of" });
	}
	return { nodes, edges };
}

/** Task-feed events in the wire shape (contracts `taskFeedEventSchema`). */
export type SyntheticFeedEvent = { at: string; task: string; kind: "created" | "taken" | "done" | "edited" | "decision"; by?: string; concept?: string; change?: "edited" };

/** No domains and no nesting: one shell each for epics, features, specs and tasks. */
export function flatGraph(n: number): GraphPayload {
	const types = ["epic", "feature", "spec", "task", "task", "task", "task"];
	const nodes = Array.from({ length: n }, (_, i) => ({ id: `flat-${i}`, title: `Concept ${i}`, type: types[i % 7]!, tags: [], degree: 1 }));
	// Each feature in its epic, each spec and task in its feature.
	const edges = nodes.flatMap((x, i) => (i % 7 === 0 ? [] : [{ from: x.id, to: `flat-${i - (i % 7) + (i % 7 === 1 ? 0 : 1)}`, relation: "part_of" }]));
	return { nodes, edges };
}

/**
 * A history for the Gource bench: every concept gets a `createdAt` spread over
 * `days` (domains first, then by index), and `actors` agents (`herdr:lane-<k>`)
 * plus one person (`james`) take, edit and complete tasks along the way, a few
 * decisions edited in between. Some tasks are still taken at the end (live
 * lanes). Deterministic for a given graph, seed and minute.
 */
export function withHistory(g: GraphPayload, actors = 24, days = 60, seed = 7, bursts = 0): { graph: GraphPayload; events: SyntheticFeedEvent[] } {
	const rand = rng(seed + g.nodes.length);
	// Ends a minute ago, so live mode (the clock) sees the whole history on any machine.
	const end = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
	const start = end - days * 86_400_000;
	const span = end - start;
	const n = g.nodes.length;
	const born = new Map<string, number>();
	const nodes = g.nodes.map((node, i) => {
		// Domains in the first tenth, everything else spread by index with jitter.
		const f = node.type === "domain" ? (i / n) * 0.1 : Math.min(0.98, (i / n) * 0.9 + rand() * 0.08);
		const at = Math.round(start + f * span);
		born.set(node.id, at);
		return { ...node, createdAt: new Date(at).toISOString() };
	});
	const tasks = nodes.filter((x) => x.type === "task").sort((a, b) => born.get(a.id)! - born.get(b.id)!);
	const decisions = nodes.filter((x) => x.type === "decision");
	const names = [...Array.from({ length: actors }, (_, k) => `herdr:lane-${k}`), "james"];
	const events: SyntheticFeedEvent[] = [];
	const status = new Map<string, { s: "open" | "taken" | "done"; by?: string }>();
	for (const t of tasks) {
		const at0 = born.get(t.id)!;
		events.push({ at: new Date(at0).toISOString(), task: t.id, kind: "created" });
		status.set(t.id, { s: "open" });
		if (rand() < 0.15) continue; // never picked up
		const by = names[Math.floor(rand() * names.length)]!;
		const took = at0 + rand() * 2 * 86_400_000;
		if (took >= end) continue;
		events.push({ at: new Date(took).toISOString(), task: t.id, kind: "taken", by });
		status.set(t.id, { s: "taken", by });
		const edit = took + rand() * 6 * 3_600_000;
		if (edit < end) events.push({ at: new Date(edit).toISOString(), task: t.id, kind: "edited" });
		if (decisions.length > 0 && rand() < 0.2 && edit < end) {
			events.push({ at: new Date(edit + 60_000).toISOString(), task: t.id, kind: "decision", concept: decisions[Math.floor(rand() * decisions.length)]!.id, change: "edited" });
		}
		const done = took + (0.2 + rand() * 3) * 86_400_000;
		if (done < end) {
			events.push({ at: new Date(done).toISOString(), task: t.id, kind: "done", by });
			status.set(t.id, { s: "done", by });
		}
	}
	events.sort((a, b) => a.at.localeCompare(b.at));
	// `bursts` > 0: squeeze the activity into that many bursts (each 30% of its slot)
	// with quiet days between, the shape the replay's quiet-stretch skipping is for.
	const squeeze = (iso: string): string => {
		if (bursts <= 0) return iso;
		const f = Math.max(0, Math.min(1, (Date.parse(iso) - start) / span));
		const idx = Math.min(bursts - 1, Math.floor(f * bursts));
		return new Date(Math.round(start + ((idx + (f * bursts - idx) * 0.3) / bursts) * span)).toISOString();
	};
	for (const e of events) e.at = squeeze(e.at);
	const withStatus = nodes.map((x) => {
		const st = status.get(x.id);
		const y = x.createdAt ? { ...x, createdAt: squeeze(x.createdAt) } : x;
		return st ? { ...y, taskStatus: st.s, ...(st.s === "taken" && st.by ? { takenBy: st.by } : {}) } : y;
	});
	return { graph: { ...g, nodes: withStatus }, events };
}
