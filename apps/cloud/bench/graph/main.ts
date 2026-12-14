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
// 4 features) | fan (one domain, n tasks) | chain (a part_of chain n deep), isolated=k (k edge-less glossary concepts appended).
import { mount } from "svelte";
import "../../src/app.css";
import Bench from "./Bench.svelte";
import { chainGraph, fanGraph, pairsGraph, singleDomainGraph, syntheticGraph, withIsolated } from "./synthetic";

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
			: syntheticGraph(n, 42, params.has("dsize") ? Number(params.get("dsize")) : undefined, Number(params.get("orphans") ?? 0));
const graph = params.has("isolated") ? withIsolated(base, Number(params.get("isolated"))) : base;
const bundling = params.get("bundle") !== "0";
const budget = params.has("budget") ? Number(params.get("budget")) : undefined;
const flatMax = params.has("flatmax") ? Number(params.get("flatmax")) : undefined;
const focus = params.get("focus");
const panel = params.get("panel") === "1";
const layout = params.get("layout") === "radial" ? "radial" : "force";
mount(Bench, { target: document.getElementById("app")!, props: { graph, mode, bundling, budget, flatMax, focus, panel, layout } });
