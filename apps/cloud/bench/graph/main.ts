// Graph bench harness: mounts the real Graph.svelte over a synthetic vault so
// scripts/graph-perf.mjs (fps) and scripts/e2e-graph.mjs (LOD/cluster UI) can
// drive it in headless Chrome without a wrangler stack.
// URL params: n (concept count, default 2000), mode=auto|all (auto = semantic
// zoom LOD, all = every type shown), bundle=0 (straight edges), budget (node cap),
// flatmax (flat-layout threshold override), dsize (concepts per domain, default 40;
// ~14 mimics a real product vault with many small domains), keep=1 (keep localStorage),
// orphans (share of concepts with no part_of parent, e.g. 0.5), focus=<id> (the
// workspace's ?focus=: initial focus + select on mount), panel=1 (a 380px side
// panel opens while something is selected), layout=radial|force (default force:
// the LOD/cluster e2e drives the force layout; the radial checks pass radial),
// shape=pairs (n features in linked pairs, no domains) | single (one domain,
// 4 features) | fan (one domain, n tasks) | chain (a part_of chain n deep) |
// product (every hierarchy level: epics, nested features, sub-tasks), flat (epics, features, specs, tasks; no domains, no nesting), isolated=k (k edge-less glossary concepts appended).
// view=gource mounts the Gource scene over the graph plus a synthetic history
// (actors=k agents, default 24; the share params mode/from/to/t/speed/follow
// apply). ego=<id> opens that concept's ego view over the graph (ego=hub: the
// best-connected concept; hops=2 for the second ring). Gource: bursts=k squeezes the
// history into k bursts with quiet days between; icon=<url> is the project favicon
// at the centre (none: the vault name). Radial: icon=<url> too.
// hide=<type>: a vault whose registry hides that type.
// snapshot=<url> (with view=gource) plays a real vault instead: a JSON file with
// the vault's `graph` (GET /graph?includeDone=true), `events` (its task feed) and
// `vault.name`, as the demos film's read-only `snapshot` writes it (demos/src/film).
// view=burndown&snapshot=<url>&scope=<id> draws the app's burndown chart over that
// snapshot's fetched burndown for the scope (none: the vault-wide one), dark theme.
import { mount } from "svelte";
import "../../src/app.css";
import Bench from "./Bench.svelte";
import BenchBurndown from "./BenchBurndown.svelte";
import BenchGource from "./BenchGource.svelte";
import { BUILTIN_CONCEPT_TYPES } from "@brainz/contracts";
import type { BurndownResultWire, GraphPayload, TaskFeedResultWire } from "@brainz/contracts";
import { parseShare } from "../../src/lib/gource/share.js";
import { chainGraph, fanGraph, flatGraph, pairsGraph, productGraph, singleDomainGraph, syntheticGraph, withHistory, withIsolated } from "./synthetic.js";

const params = new URLSearchParams(location.search);
const n = Number(params.get("n") ?? 2000);
const mode = params.get("mode") === "all" ? "all" : "auto";
// No persisted anchors / layout / expand policy between runs (keep=1 keeps them:
// the e2e reloads with it to check per-vault persistence).
if (params.get("keep") !== "1") localStorage.clear();
const shape = params.get("shape");
const base =
	shape === "pairs"
		? pairsGraph(n)
		: shape === "single"
			? singleDomainGraph()
			: shape === "fan"
				? fanGraph(n)
				: shape === "chain"
					? chainGraph(n)
					: shape === "product"
						? productGraph(n)
						: shape === "flat"
							? flatGraph(n)
			: syntheticGraph(n, 42, params.has("dsize") ? Number(params.get("dsize")) : undefined, Number(params.get("orphans") ?? 0));
const graph = params.has("isolated") ? withIsolated(base, Number(params.get("isolated"))) : base;
const bundling = params.get("bundle") !== "0";
const budget = params.has("budget") ? Number(params.get("budget")) : undefined;
const flatMax = params.has("flatmax") ? Number(params.get("flatmax")) : undefined;
const focus = params.get("focus");
const panel = params.get("panel") === "1";
const layout = params.get("layout") === "radial" ? "radial" : "force";
const hide = params.get("hide");
const registry = hide ? BUILTIN_CONCEPT_TYPES.map((t, order) => ({ ...t, order, builtin: true, hidden: t.key === hide })) : undefined;
const target = document.getElementById("app")!;
const snapshotUrl = params.get("snapshot");
if (params.get("view") === "burndown" && snapshotUrl) {
	document.documentElement.dataset.theme = "dark";
	void fetch(snapshotUrl)
		.then((r) => (r.ok ? r.json() : Promise.reject(new Error(`snapshot ${r.status}`))))
		.then((snap: { burndowns: Record<string, BurndownResultWire> }) => {
			const result = snap.burndowns[params.get("scope") ?? ""];
			if (!result) throw new Error(`the snapshot has no burndown for scope "${params.get("scope") ?? ""}"`);
			mount(BenchBurndown, { target, props: { result } });
		});
} else if (params.get("view") === "gource" && snapshotUrl) {
	void fetch(snapshotUrl)
		.then((r) => (r.ok ? r.json() : Promise.reject(new Error(`snapshot ${r.status}`))))
		.then((snap: { graph: GraphPayload; events: TaskFeedResultWire["events"]; vault?: { name?: string } }) => {
			mount(BenchGource, {
				target,
				props: { graph: snap.graph, events: snap.events, initial: parseShare(params), iconUrl: params.get("icon"), vaultName: snap.vault?.name ?? "Vault" },
			});
		});
} else if (params.get("view") === "gource") {
	const h = withHistory(graph, Number(params.get("actors") ?? 24), 60, 7, Number(params.get("bursts") ?? 0));
	mount(BenchGource, { target, props: { graph: h.graph, events: h.events, initial: parseShare(params), iconUrl: params.get("icon") } });
} else {
	const egoParam = params.get("ego");
	const ego = egoParam === "hub" ? [...graph.nodes].sort((a, b) => b.degree - a.degree)[0]?.id ?? null : egoParam;
	const hops = params.get("hops") === "2" ? 2 : 1;
	mount(Bench, { target, props: { graph, mode, bundling, budget, flatMax, focus, panel, layout, ego, hops, vaultIcon: params.get("icon"), registry } });
}
