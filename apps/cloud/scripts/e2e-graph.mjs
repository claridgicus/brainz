#!/usr/bin/env node
/**
 * Graph workspace UI E2E — level of detail, clusters and edge bundling, driven
 * in headless Chrome over CDP against the bench harness (bench/graph: the real
 * Graph.svelte over deterministic synthetic vaults; no wrangler stack needed).
 *
 * Covers: the clustered overview (one bubble per cluster with its size), click
 * to expand, collapse on zoom-out, the hard node budget (partial expansion with
 * a "+N" bubble), distance-based detail tiers, jumping to a concept hidden in a
 * collapsed cluster (search/select path), selection keeps its neighbours
 * rendered, click-focus, bundled edges with cable-ties + edge hover highlight,
 * the flat layout for small vaults, mid-size vaults showing individual nodes at
 * the default zoom (flat up to FLAT_MAX_NODES, auto-expanded clusters above), the
 * Expand all / Collapse all control (budget-aware, remembered per vault) and
 * link-community clusters (no "Unfiled <type>" buckets), and the radial layout
 * (vault at the centre, domains on ring 1, every concept on a ring, tinted
 * domain sectors, the selection's path to the vault, collapsed wedges with
 * counts at 5k that open on click, focus and ?focus= centring), the Gource
 * scene (a 5k replay: grows, scrubs, live lanes, frame budget) and the ego view
 * (click re-centres at 5k, walk, 2 hops, Esc back).
 *
 * Run: node scripts/e2e-graph.mjs   (E2E_GRAPH_SKIP_BUILD=1 reuses a build).
 * The checks are cut into PARTS that share nothing but the build, each run in
 * its own process and Chrome. The parts of one PHASE run at the same time; the
 * frame budgets get a phase to themselves, so no other Chrome slows them.
 * E2E_GRAPH_PART=<name> runs one part alone.
 * Without Chrome the run fails (E2E_UI_ALLOW_SKIP=1 skips it knowingly).
 */
import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { findChrome, launch, serveDir } from "../bench/graph/cdp.mjs";
import { ensureAgentBrowser, installAgentBrowserChrome, requireTool } from "../../../scripts/e2e-preflight.mjs";

const appDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The independent parts of the suite, and which run together. */
const PARTS = {
	sphere: [sphereAndFrameBudgets],
	map: [forceMap],
	scenes: [radialLayout, reshapeExportAndEgo, queuedLayouts],
	jumps: [jumps],
};
// Three Chromes at a time: a fourth starves them all on CI's four cores.
const PHASES = [["sphere"], ["map", "scenes", "jumps"]];
const partName = process.env.E2E_GRAPH_PART;
if (partName && !Object.hasOwn(PARTS, partName)) {
	console.error(`e2e-graph: unknown part "${partName}" (one of: ${Object.keys(PARTS).join(", ")})`);
	process.exit(2);
}

let passed = 0;
let failed = 0;
function step(name, ok, detail = "") {
	console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
	if (ok) passed++;
	else {
		failed++;
		process.exitCode = 1;
	}
}

// No system Chrome: use agent-browser's (fetched once per box by its
// preflight). Still none fails the run (E2E_UI_ALLOW_SKIP=1 skips it
// knowingly, never in CI).
// agent-browser can launch a Chrome this script doesn't look for (Playwright's
// or Puppeteer's cache), so its probe passing doesn't mean findChrome() will
// find one: then fetch its own Chrome, which findChrome() does read.
if (!findChrome()) {
	const { bin } = ensureAgentBrowser();
	if (bin && !findChrome()) installAgentBrowserChrome(bin);
}
if (
	!requireTool({
		what: "e2e-graph",
		found: Boolean(findChrome()),
		missing: "no Chrome/Chromium found",
		fix: "install Google Chrome or Chromium, point CHROME_BIN at one, or `npx agent-browser install`",
	})
) {
	console.log("e2e-graph: 0 passed, 0 failed (skipped)");
	process.exit(0);
}
if (!process.env.E2E_GRAPH_SKIP_BUILD) {
	const res = spawnSync("npx", ["vite", "build", "--config", "bench/graph/vite.config.ts"], { cwd: appDir, stdio: "inherit" });
	if (res.status !== 0) process.exit(res.status ?? 1);
}

/** Run one part in its own process; its output is printed whole once it ends. */
function runPart(name) {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
			env: { ...process.env, E2E_GRAPH_PART: name, E2E_GRAPH_SKIP_BUILD: "1" },
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		const out = [];
		let counts = null;
		child.stdout.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => out.push(d));
		child.on("message", (m) => (counts = m));
		child.on("error", (err) => out.push(Buffer.from(`${err.stack}\n`)));
		child.on("close", (code) => {
			console.log(`\n== part ${name} (${((Date.now() - startedAt) / 1000).toFixed(1)}s) ==`);
			process.stdout.write(Buffer.concat(out));
			// A part that crashed reports no counts, or exits non-zero: never a pass.
			const ok = code === 0 && counts !== null && counts.failed === 0;
			if (!ok) console.error(`e2e-graph: part ${name} FAILED (exit ${code})`);
			resolve({ passed: counts?.passed ?? 0, failed: ok ? 0 : Math.max(1, counts?.failed ?? 0) });
		});
	});
}
if (!partName) {
	const results = [];
	for (const phase of PHASES) results.push(...(await Promise.all(phase.map(runPart))));
	const sum = (key) => results.reduce((n, r) => n + r[key], 0);
	// process.exit() drops output still queued on a pipe: wait for the last line to go.
	await new Promise((r) => process.stdout.write(`\ne2e-graph: ${sum("passed")} passed, ${sum("failed")} failed\n`, r));
	process.exit(sum("failed") === 0 ? 0 : 1);
}

const server = await serveDir(path.join(appDir, "bench", "graph", "dist"));
const page = await launch({ width: 1400, height: 900 });
const errors = [];
page.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));

const SVG = `document.querySelector('svg[aria-label="Concept graph"]')`;
const stats = () => page.evaluate(`({ ...${SVG}.dataset })`);
const scale = () => page.evaluate(`parseFloat(${SVG}.querySelector('g').getAttribute('transform').split('scale(')[1])`);
/**
 * Wait `ms`, then until the graph has come to rest: settled, and the same view
 * and node set in four samples 100ms apart. A busy box finishes an expansion
 * or a glide later than any fixed wait allows for; a graph still moving after
 * 10s fails the part.
 */
async function rest(ms) {
	await sleep(ms);
	let prev = null;
	for (let i = 0, same = 0; same < 3; i++) {
		if (i === 100) throw new Error(`the graph never came to rest (settled,rendered,bubbles,expanded,transform: ${prev})`);
		const now = await page.evaluate(`(() => { const s = ${SVG}; const d = s.dataset; return [d.settled, d.rendered, d.bubbles, d.expanded, s.querySelector('g').getAttribute('transform')].join(); })()`);
		same = now === prev && now.startsWith("1,") ? same + 1 : 0;
		prev = now;
		await sleep(100);
	}
}
/** Wheel at the viewport centre: steps < 0 zooms in. */
const wheel = (steps) =>
	page.evaluate(`(() => {
		const svg = ${SVG};
		for (let i = 0; i < ${Math.abs(steps)}; i++) svg.dispatchEvent(new WheelEvent('wheel', { deltaY: ${steps < 0 ? -60 : 60}, clientX: innerWidth / 2, clientY: innerHeight / 2, bubbles: true, cancelable: true }));
	})()`);
/** Zoom to (about) scale k around the centre. */
async function zoomTo(k) {
	const cur = await scale();
	const steps = Math.round(Math.log(k / cur) / 0.0022 / 60);
	await wheel(-steps);
	await rest(700); // trailing throttled LOD pass
}
/** Click a button of the cluster expand control by its label, then let the LOD pass run. */
/**
 * Hover one edge and report whether it got highlighted and raised. Force's virtual edges
 * (GPU layer): a real mouse move onto the middle of a strand (the layer's hit-test); SVG
 * paths: their pointerenter.
 */
async function hoverAnEdge() {
	const virtual = await page.evaluate(`!!${SVG}.__edges?.()`);
	if (!virtual) {
		const ok = await page.evaluate(`(() => {
			const p = document.querySelector('path.edge:not(.probe)');
			p.dispatchEvent(new PointerEvent('pointerenter', { clientX: 10, clientY: 10 }));
			const on = p.classList.contains('hl') && p === p.parentNode.lastElementChild;
			p.dispatchEvent(new PointerEvent('pointerleave'));
			return on;
		})()`);
		return { virtual, ok };
	}
	const pts = await page.evaluate(`(() => { const svg = ${SVG}; const m = svg.querySelector('g').getScreenCTM();
		return svg.__edges().slice(0, 24).map((e) => { const n = (e.d || '').match(/-?[\\d.]+(?:e[-+]?\\d+)?/g)?.map(Number) ?? [];
			// The middle cubic of the first strand (its ends sit on bubbles, which take the pointer).
			const segs = Math.floor((n.length - 2) / 6); if (segs < 1) return null; const i = 2 + 6 * Math.floor(segs / 2);
			const [x0, y0, x1, y1, x2, y2, x3, y3] = [n[i - 2], n[i - 1], n[i], n[i + 1], n[i + 2], n[i + 3], n[i + 4], n[i + 5]];
			const p = new DOMPoint((x0 + 3 * x1 + 3 * x2 + x3) / 8, (y0 + 3 * y1 + 3 * y2 + y3) / 8).matrixTransform(m);
			return { key: e.key, x: p.x, y: p.y }; }).filter(Boolean); })()`);
	let hovered = null;
	for (const p of pts) {
		if (p.x < 5 || p.y < 5 || p.x > 1395 || p.y > 895) continue;
		await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, buttons: 0 });
		await sleep(120);
		hovered = await page.evaluate(`(() => { const list = ${SVG}.__edges(); const last = list[list.length - 1]; return last && last.cls.split(' ').includes('hl') ? last.key : null; })()`);
		if (hovered) break;
	}
	await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1390, y: 890, buttons: 0 });
	const hit = pts[0] ? await page.evaluate(`${SVG}.__hit(${pts[0].x}, ${pts[0].y})`) : null;
	return { virtual, ok: hovered !== null, hovered, tried: pts.length, hit };
}
async function clickCtl(label) {
	const pt = await page.evaluate(`(() => { const b = [...document.querySelectorAll('.expand-ctl button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	if (!pt) throw new Error(`no expand control button "${label}"`);
	await page.click(pt.x, pt.y);
	await rest(900);
}
async function open(query) {
	await page.navigate(`${server.url}/?${query}`);
	// The flat layout animates its settle (~4s at 300 concepts) before it fits the view.
	for (let i = 0; i < 150; i++) {
		if ((await page.evaluate(`${SVG}?.dataset.settled === '1'`)) === true) break;
		await sleep(100);
	}
	await sleep(400);
}

/** Poll until `ok(sample)` holds (null on timeout). */
async function until(fn, ok, tries = 100) {
	for (let i = 0; i < tries; i++) {
		const v = await fn();
		if (ok(v)) return v;
		await sleep(100);
	}
	return null;
}

/** The Gource scene and its state. */
const G = `document.querySelector('[data-testid="gource-scene"]')`;
const gs = () => page.evaluate(`(() => { const d = ${G}?.dataset; return d ? { loaded: d.loaded, mode: d.mode, playing: d.playing, concepts: Number(d.concepts), open: Number(d.openTasks), lanes: Number(d.liveLanes), t: Number(d.t) } : null; })()`);

/** How far a node is from the canvas centre, with the canvas width and the panel state. */
const offCentre = (id) =>
	page.evaluate(`(() => {
		const svg = ${SVG};
		const g = svg?.querySelector('g.node[data-id="${id}"] circle.mark');
		if (!svg || !g) return null;
		const a = g.getBoundingClientRect(), b = svg.getBoundingClientRect();
		return { off: Math.round(Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2))), w: Math.round(b.width), panel: !!document.querySelector('.bench-panel') };
	})()`);
/** The feature the ?focus= checks open on. */
const focusTarget = () => page.evaluate(`window.__bench.graph().nodes.find((n, i) => i > 100 && n.type === "feature")?.id ?? ""`);

async function forceMap() {
	console.log("clustered overview (2000 concepts, all types)");
	await open("n=2000&mode=all");
	let s = await stats();
	step("large vault uses the clustered layout", s.mode === "tree", `mode=${s.mode}`);
	step("the 2k overview (too far out for nodes to read) stays one counted bubble per cluster", s.rendered === "0" && s.bubbles === s.clusters, `rendered=${s.rendered} bubbles=${s.bubbles}/${s.clusters}`);
	const titles = await page.evaluate(`[...document.querySelectorAll('g.cluster:not(.residual) text:not(.count)')].map((t) => t.textContent)`);
	step("clusters are link communities named after a concept, never 'Unfiled <type>'", titles.length > 0 && titles.every((t) => !/^Unfiled /.test(t)), titles.slice(0, 4).join(", "));
	await clickCtl("Collapse all");
	s = await stats();
	step("Collapse all: one bubble per cluster and no individual nodes", s.expandPolicy === "none" && s.bubbles === s.clusters && s.rendered === "0", `bubbles=${s.bubbles}/${s.clusters} rendered=${s.rendered}`);
	const sizes = await page.evaluate(`[...document.querySelectorAll('g.cluster text.count')].map((t) => Number(t.textContent))`);
	step("bubbles show their cluster size (sizes sum to the vault)", sizes.reduce((a, b) => a + b, 0) === 2000, `sum=${sizes.reduce((a, b) => a + b, 0)}`);
	step("edges between clusters are aggregated with weights", (await page.evaluate(`[...document.querySelectorAll('text.weight')].some((t) => t.style.display !== 'none' && Number(t.textContent) >= 2)`)) === true);
	step("edges are bundled through gates, with cable-ties", Number(s.bundles) > 0 && (await page.evaluate(`document.querySelectorAll('path.tie').length`)) > 0, `bundles=${s.bundles}`);
	// Force's edges: virtual ones the GPU layer draws (svg.__edges), else the SVG's paths.
	step("bundled edges are curves", (await page.evaluate(`(() => { const svg = ${SVG}; const list = svg.__edges?.() ?? [...svg.querySelectorAll('path.edge')].map((p) => ({ d: p.getAttribute('d') }));
		return list.length > 0 && list.every((e) => (e.d || '').includes('C')); })()`)) === true);
	// The GPU edge layer (SPEC-CLOUD "Edges on the GPU"): with hardware WebGL2 the canvas draws
	// every edge path the SVG keeps; without it, or on a CPU rasteriser (CI), the SVG paints them.
	await sleep(300);
	const gl = await page.evaluate(`(() => { const svg = ${SVG}; const g2 = document.createElement('canvas').getContext('webgl2');
		const ri = g2 && g2.getExtension('WEBGL_debug_renderer_info');
		const webgl2 = !!g2 && !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(String(g2.getParameter(ri ? ri.UNMASKED_RENDERER_WEBGL : g2.RENDERER)));
		const virtual = svg.__edges?.();
		return { webgl2, on: svg.classList.contains('gl-edges'), drawn: Number(svg.dataset.glEdges || 0), virtual: virtual ? virtual.length : null,
			domEdges: svg.querySelectorAll('path.edge:not(.probe)').length, ties: svg.querySelectorAll('path.tie, path.tie-core').length,
			under: !!svg.parentElement.querySelector('svg.under g.hulls') }; })()`);
	step("with hardware WebGL2 the GPU layer draws Force's edges as virtual paths (no SVG edge elements; the hulls go under it); else the SVG paints them",
		gl.webgl2 ? gl.on && gl.domEdges === 0 && gl.virtual > 0 && gl.drawn > 0 && gl.drawn <= gl.virtual + gl.ties && gl.under : !gl.on && gl.virtual === null, JSON.stringify(gl));
	if (gl.on) {
		// A theme switch re-reads every edge colour (they are theme variables), not the old theme's.
		const before = await page.evaluate(`${SVG}.dataset.glTheme`);
		const original = await page.evaluate(`document.documentElement.getAttribute('data-theme')`);
		const next = await page.evaluate(`document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'`);
		await sleep(300);
		const after = await page.evaluate(`${SVG}.dataset.glTheme`);
		await page.evaluate(`(() => { const r = document.documentElement, t = ${JSON.stringify(original)}; if (t === null) r.removeAttribute('data-theme'); else r.setAttribute('data-theme', t); })()`);
		await sleep(300);
		step("a theme switch re-reads the GPU edges' colours", before !== after && after.startsWith(`${next}|`), `${before} -> ${after}`);
		// Hovering a virtual edge (a hit-test over the GPU layer's segments) highlights it and
		// raises it above its bundle, as an SVG path's pointerenter does.
		const hv = await hoverAnEdge();
		step("hovering a virtual edge highlights it and raises it above its bundle", hv.ok, JSON.stringify(hv));
		// Losing the context hands the edges back to the SVG (never an edgeless graph until a reload).
		await page.evaluate(`document.querySelector('canvas.edges-gl').getContext('webgl2').getExtension('WEBGL_lose_context')?.loseContext()`);
		const lost = await until(() => page.evaluate(`(() => { const p = ${SVG}.querySelector('path.edge:not(.probe)'); return { on: ${SVG}.classList.contains('gl-edges'), painted: !!p && getComputedStyle(p).visibility === 'visible' }; })()`), (v) => v.painted, 60);
		step("losing the WebGL context hands the edges back to the SVG", lost !== null && !lost.on && lost.painted, JSON.stringify(lost));
	}

	console.log("expand on click, collapse on zoom out");
	const target = await page.evaluate(`(() => {
		const g = [...document.querySelectorAll('g.cluster:not(.residual)')].map((el) => ({ el, r: el.querySelector('circle').getBoundingClientRect() }))
			.sort((a, b) => Math.hypot(a.r.x + a.r.width / 2 - innerWidth / 2, a.r.y + a.r.height / 2 - innerHeight / 2) - Math.hypot(b.r.x + b.r.width / 2 - innerWidth / 2, b.r.y + b.r.height / 2 - innerHeight / 2))[0];
		return { id: g.el.dataset.cluster, x: g.r.x + g.r.width / 2, y: g.r.y + g.r.height / 2 };
	})()`);
	await page.click(target.x, target.y);
	await rest(1200);
	s = await stats();
	step("clicking a bubble expands that cluster", s.expanded.split(",").includes(target.id), `expanded=${s.expanded}`);
	const members = await page.evaluate(`[...document.querySelectorAll('g.node')].map((g) => g.dataset.id)`);
	const domainId = target.id.replace("@c:", "");
	step("its members render individually", members.length > 0 && members.includes(domainId), `${members.length} nodes`);
	step("an expanded cluster draws its hull", (await page.evaluate(`!!document.querySelector('g.hull[data-cluster="${target.id}"]')`)) === true);
	step("rendered nodes stay within the budget", Number(s.rendered) <= 400, `rendered=${s.rendered}`);
	await wheel(25);
	await rest(800);
	s = await stats();
	step("zooming out collapses clicked clusters again", s.expanded === "" && s.rendered === "0", `expanded=${s.expanded || "∅"} rendered=${s.rendered}`);

	console.log("Expand all / Collapse all (budget-aware, remembered per vault)");
	await clickCtl("Expand all");
	s = await stats();
	step("Expand all opens clusters at any size, up to the node budget", s.expandPolicy === "all" && Number(s.rendered) > 300 && Number(s.rendered) <= 400, `rendered=${s.rendered} policy=${s.expandPolicy}`);
	step("the active button is pressed", (await page.evaluate(`document.querySelector('.expand-ctl button[aria-pressed="true"]')?.textContent.trim()`)) === "Expand all");
	await page.navigate(`${server.url}/?n=2000&mode=all&keep=1`);
	// Poll (up to 10s) rather than read once after a fixed wait: on a loaded CI runner the
	// reloaded graph had sometimes mounted only 99 nodes 1.5s in (ci, 2026-12-16/17).
	s = (await until(() => stats().catch(() => null), (v) => v?.expandPolicy === "all" && Number(v.rendered) > 300)) ?? (await stats());
	step("the choice survives a reload (per vault)", s.expandPolicy === "all" && Number(s.rendered) > 300, `policy=${s.expandPolicy} rendered=${s.rendered}`);
	await clickCtl("Expand all");
	s = await stats();
	step("clicking the active button returns to automatic", s.expandPolicy === "auto", `policy=${s.expandPolicy}`);

	console.log("hard node budget (budget=60)");
	await open("n=2000&mode=all&budget=60");
	await zoomTo(0.9);
	s = await stats();
	const nodeCount = Number(s.rendered);
	step("never more than the budget of individual nodes", nodeCount <= 60 && nodeCount > 20, `rendered=${nodeCount}`);
	step("clusters beyond the budget stay bubbles or fold into '+N'", Number(s.bubbles) > 0, `bubbles=${s.bubbles}`);
	// pan around: the cap holds and nothing thrashes.
	const counts = [];
	for (let i = 0; i < 6; i++) {
		await page.mouse("mouseMoved", 300, 300, { buttons: 0 });
		await page.mouse("mousePressed", 300, 300);
		await page.mouse("mouseMoved", 300 + 120, 300 + 40 * (i % 2 ? -1 : 1));
		await page.mouse("mouseReleased", 420, 300);
		await sleep(250);
		counts.push(Number((await stats()).rendered));
	}
	step("cap holds while panning", counts.every((n) => n <= 60), counts.join(","));
	const before = (await stats()).expanded;
	await sleep(600);
	step("no thrash: the expanded set is stable when the view is still", (await stats()).expanded === before);

	console.log("detail tiers (default budget, zoomed in)");
	await open("n=2000&mode=all");
	await zoomTo(0.6);
	s = await stats();
	const tiers = await page.evaluate(`(() => {
		const els = [...document.querySelectorAll('g.node')];
		const d = (g) => { const r = g.querySelector('circle.mark').getBoundingClientRect(); return Math.hypot(r.x + r.width / 2 - innerWidth / 2, r.y + r.height / 2 - innerHeight / 2); };
		const far = els.filter((g) => g.classList.contains('far')).map(d);
		const full = els.filter((g) => !g.classList.contains('far')).map(d);
		return { far: far.length, full: full.length, maxFull: Math.max(0, ...full), minFar: Math.min(1e9, ...far) };
	})()`);
	step("many nodes in view: at most 160 drawn in full detail", tiers.full <= 160 + 10 && tiers.far > 0, `full=${tiers.full} far=${tiers.far} rendered=${s.rendered}`);
	step("full detail is nearest the centre, simplified marks further out", tiers.maxFull <= tiers.minFar + 1, `maxFull=${tiers.maxFull.toFixed(0)} minFar=${tiers.minFar.toFixed(0)}`);

	console.log("jump to a concept hidden in a collapsed cluster (search / select)");
	await open("n=2000&mode=all");
	const hidden = await page.evaluate(`(() => {
		const g = window.__bench.graph();
		const n = g.nodes.find((x) => x.type === 'story' && x.degree >= 3 && !document.querySelector('g.node[data-id="' + x.id + '"]'));
		const nbrs = g.edges.filter((e) => e.from === n.id || e.to === n.id).map((e) => (e.from === n.id ? e.to : e.from));
		return { id: n.id, nbrs };
	})()`);
	step("target starts hidden", (await page.evaluate(`!!document.querySelector('g.node[data-id="${hidden.id}"]')`)) === false);
	await page.evaluate(`window.__bench.select(${JSON.stringify(hidden.id)})`);
	await rest(1200);
	const sel = await page.evaluate(`(() => {
		const el = document.querySelector('g.node[data-id="${hidden.id}"]');
		const r = el?.getBoundingClientRect();
		return { present: !!el, selected: el?.classList.contains('selected') ?? false, cx: r ? r.x + r.width / 2 : -1, cy: r ? r.y + r.height / 2 : -1 };
	})()`);
	step("selecting it renders it, selected, near the centre", sel.present && sel.selected && Math.hypot(sel.cx - 700, sel.cy - 450) < 120, JSON.stringify(sel));
	const nbrPresent = await page.evaluate(`${JSON.stringify(hidden.nbrs)}.every((id) => !!document.querySelector('g.node[data-id="' + id + '"]'))`);
	step("its neighbours are always rendered", nbrPresent === true, `${hidden.nbrs.length} neighbours`);
	step("its edges trace through their bundles (highlighted)", (await page.evaluate(`document.querySelectorAll('path.edge.sel').length`)) > 0);

	console.log("click focus + edge hover");
	const nodePt = await page.evaluate(`(() => { const r = document.querySelector('g.node[data-id="${hidden.id}"] circle.mark').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await page.click(nodePt.x, nodePt.y);
	await sleep(400);
	step("clicking a node focuses it (dims the rest)", (await page.evaluate(`${SVG}.classList.contains('focusing')`)) === true);
	await page.click(1380, 20); // empty top-right corner (the expand control sits top-left)
	await sleep(300);
	step("clicking empty canvas clears focus", (await page.evaluate(`${SVG}.classList.contains('focusing')`)) === false);
	const hl = await hoverAnEdge();
	step("hovering an edge highlights it and raises it above its bundle", hl.ok, JSON.stringify(hl));

	console.log("auto (semantic zoom) mode");
	await open("n=2000&mode=auto");
	s = await stats();
	step("auto mode at 2k opens on the counted cluster overview (domains-only tier stays bubbles)", s.mode === "tree" && Number(s.bubbles) >= Number(s.clusters) - 4, `bubbles=${s.bubbles}/${s.clusters} rendered=${s.rendered}`);

	console.log("mid-size vaults show individual nodes at the default zoom");
	for (const [q, min] of [["n=300&dsize=14&mode=all", 200], ["n=300&dsize=14&mode=auto", 60], ["n=301&dsize=14&mode=auto", 60], ["n=600&dsize=14&mode=auto", 60], ["n=1000&mode=auto", 60]]) {
		await open(q);
		s = await stats();
		step(`${q}: ${s.mode} layout renders ≥${min} concept nodes on load`, Number(s.rendered) >= min && Number(s.rendered) <= 400, `mode=${s.mode} rendered=${s.rendered} bubbles=${s.bubbles} k=${(await scale()).toFixed(2)}`);
	}

	console.log("small vault keeps the flat layout");
	await open("n=100&mode=all");
	s = await stats();
	step("flat layout, every node rendered, no bubbles", s.mode === "flat" && s.bubbles === "0" && Number(s.rendered) > 50, `mode=${s.mode} rendered=${s.rendered}`);
	const overlaps = await page.evaluate(`(() => {
		const r = [...document.querySelectorAll('g.node:not(.far) circle.mark')].map((c) => c.getBoundingClientRect());
		let n = 0;
		for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) {
			const a = r[i], b = r[j];
			const d = Math.hypot(a.x + a.width / 2 - b.x - b.width / 2, a.y + a.height / 2 - b.y - b.height / 2);
			if (d < (a.width + b.width) / 2) n++;
		}
		return n;
	})()`);
	step("spread-out layout: node circles don't overlap", overlaps === 0, `${overlaps} overlapping pairs`);

	console.log("?focus= on a clustered vault (2000 concepts), the panel opening on mount");
	await open("n=2000&mode=all");
	const focusId = await focusTarget();
	await open(`n=2000&mode=all&focus=${focusId}&panel=1`);
	// The panel opens after the Graph's first centring and shrinks the canvas;
	// the node must end up centred in the narrower canvas (poll, the view animates).
	let centred = null;
	for (let i = 0; i < 100 && !centred?.ok; i++) {
		centred = await page.evaluate(`(() => {
			const svg = ${SVG};
			const g = svg?.querySelector('g.node.focused[data-id="${focusId}"]');
			const panel = document.querySelector('.bench-panel');
			if (!svg || !g || !panel) return { ok: false, why: "focused node or panel missing" };
			const a = g.querySelector('circle.mark').getBoundingClientRect(), b = svg.getBoundingClientRect();
			const off = Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2));
			return { ok: off < 30 && b.width < innerWidth - 300, why: "off " + Math.round(off) + "px, canvas " + Math.round(b.width) + "px" };
		})()`);
		if (!centred?.ok) await sleep(100);
	}
	const s2 = await stats();
	step("the focus vault uses the clustered layout", s2.mode === "tree", `mode=${s2.mode}`);
	step("?focus= centres the focused node in the canvas left beside the panel", centred?.ok === true, `${focusId}: ${centred?.why}`);

	console.log("search after ?focus= wins over the initial centre hold");
	// Close the panel: the canvas widens and the hold keeps A centred in it.
	await page.evaluate("window.__bench.close()");
	const wideA = await until(() => offCentre(focusId), (v) => v !== null && !v.panel && v.w > 1300 && v.off < 30);
	step("closing the panel widens the canvas and keeps A centred", wideA !== null);
	// Search B: it pans to B and reopens the panel. That resize must re-centre
	// B, not pull the view back to A.
	const searchId = await page.evaluate(`window.__bench.graph().nodes.find((n, i) => i > 900 && n.type === "feature" && n.id !== ${JSON.stringify(focusId)})?.id ?? ""`);
	await page.evaluate(`window.__bench.select(${JSON.stringify(searchId)})`);
	const searched = await until(() => offCentre(searchId), (v) => v !== null && v.panel && v.w < 1100 && v.off < 30);
	step("search pans to B and reopens the panel", searched !== null, searchId);
	// Then it must stay there: B centred over 10 consecutive samples (well past
	// a 380ms view animation), while A never comes back to the centre.
	let streak = 0;
	let last = null;
	for (let i = 0; i < 60 && streak < 10; i++) {
		const [b, a] = [await offCentre(searchId), await offCentre(focusId)];
		last = { b, a };
		streak = b !== null && b.off < 30 && !(a && a.off < 30) ? streak + 1 : 0;
		await sleep(100);
	}
	step("B stays centred after the panel resize (no snap back to A)", streak >= 10, JSON.stringify(last));

	console.log("force: a data refresh keeps the cluster map in memory (no relayout from storage)");
	await open("n=2000&mode=all");
	const discs = () => page.evaluate(`Object.fromEntries([...document.querySelectorAll('g.cluster:not(.residual)')].map((g) => [g.dataset.cluster, g.getAttribute('transform')]))`);
	const before2 = await discs();
	// Blocked/stale storage: a relayout would start from scratch and move every disc.
	await page.evaluate(`localStorage.clear(); window.__bench.refresh()`);
	await rest(900);
	const after2 = await discs();
	const moved = Object.keys(before2).filter((k) => after2[k] !== undefined && after2[k] !== before2[k]);
	step("refreshing the data leaves every cluster disc where it was", Object.keys(before2).length > 0 && moved.length === 0, `${moved.length} of ${Object.keys(before2).length} moved`);
	// An agent adds 30 concepts to an existing community: its disc grows, and the map must re-settle so no discs overlap.
	const grownBefore = await page.evaluate(`window.__bench.discs().find((d) => d.id === '@c:domain-0')?.R ?? 0`);
	await page.evaluate(`window.__bench.grow('domain-0', 30)`);
	await rest(900);
	const grown = await page.evaluate(`(() => {
		const ds = window.__bench.discs();
		const me = ds.find((d) => d.id === '@c:domain-0');
		let overlaps = 0;
		for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) {
			const a = ds[i], b = ds[j];
			if (Math.hypot(a.x - b.x, a.y - b.y) < a.R + b.R - 1) overlaps++;
		}
		return { R: me?.R ?? 0, overlaps, discs: ds.length };
	})()`);
	step("a refresh that grows a cluster re-settles the map: no discs overlap", grown.R > grownBefore && grown.overlaps === 0, `R ${Math.round(grownBefore)}→${Math.round(grown.R)}, ${grown.overlaps} overlapping pairs of ${grown.discs} discs`);

	console.log("force: a 5k map lays out off the main thread, shows only once it's all in, and survives interruptions");
	// The closest two cluster discs come (edge to edge, graph units): a settled map keeps them apart.
	const minGap = `(() => { const ds = window.__bench.discs(); let g = Infinity;
		for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) g = Math.min(g, Math.hypot(ds[i].x - ds[j].x, ds[i].y - ds[j].y) - ds[i].R - ds[j].R);
		return { gap: Math.round(g), discs: ds.length }; })()`;
	const shown = `(() => { const s = ${SVG}; return { settled: s?.dataset.settled ?? null, hidden: s?.querySelector('g')?.style.visibility === 'hidden', edges: s?.__edges?.()?.length ?? s?.querySelectorAll('path.edge:not(.probe)').length ?? 0, worker: Number(s?.dataset.workerLayouts ?? 0) }; })()`;
	const settledFresh = () => until(() => page.evaluate(shown), (v) => v.settled === "1" && !v.hidden, 300);
	await page.navigate(`${server.url}/?n=5000&mode=all`);
	const clean = await settledFresh();
	const cleanGap = await page.evaluate(minGap);
	step("a fresh 5k map shows once settled, with its edges routed (never left hidden)", clean !== null && clean.edges > 0, JSON.stringify(clean));
	const workerDone = await until(() => page.evaluate(shown), (v) => v.worker > 0, 100);
	step("the cluster member layouts come from the worker", workerDone !== null, JSON.stringify(workerDone ?? (await page.evaluate(shown))));
	// A data refresh lands while the fresh map is still settling: it must still end fully spread.
	await page.navigate(`${server.url}/?n=5000&mode=all`);
	await page.evaluate(`window.__bench.refresh()`);
	const refreshed = await settledFresh();
	const refreshedGap = await page.evaluate(minGap);
	step("a refresh during the first settle still ends on a settled, spread map", refreshed !== null && refreshedGap.discs === cleanGap.discs && refreshedGap.gap >= cleanGap.gap * 0.9, `clean ${JSON.stringify(cleanGap)} interrupted ${JSON.stringify(refreshedGap)}`);
	// Switching to Radial and straight back mid-settle: Force reopens settled, not half spread.
	await page.navigate(`${server.url}/?n=5000&mode=all`);
	await page.evaluate(`window.__bench.setLayout("radial")`);
	await page.evaluate(`window.__bench.setLayout("force")`);
	const switched = await settledFresh();
	const switchedGap = await page.evaluate(minGap);
	step("switching layouts mid-settle reopens Force on a settled, spread map", switched !== null && switchedGap.discs === cleanGap.discs && switchedGap.gap >= cleanGap.gap * 0.9, `clean ${JSON.stringify(cleanGap)} switched ${JSON.stringify(switchedGap)}`);
	// Quick switches (Force → Radial → Force → Radial → Force, 40ms apart) end on exactly the clean load's map.
	await page.navigate(`${server.url}/?n=5000&mode=all&proxied=1`);
	await settledFresh();
	const discAt = `Object.fromEntries(window.__bench.discs().map((d) => [d.id, [Math.round(d.x), Math.round(d.y)]]))`;
	const cleanMap = await page.evaluate(discAt);
	await page.navigate(`${server.url}/?n=5000&mode=all&proxied=1`);
	for (const l of ["radial", "force", "radial", "force"]) {
		await page.evaluate(`window.__bench.setLayout(${JSON.stringify(l)})`);
		await sleep(40);
	}
	await settledFresh();
	const quickMap = await page.evaluate(discAt);
	const quickMoved = Object.keys(cleanMap).filter((k) => !quickMap[k] || Math.hypot(quickMap[k][0] - cleanMap[k][0], quickMap[k][1] - cleanMap[k][1]) > 1);
	step("quick layout switches (40ms apart) settle on the same map as a clean load", Object.keys(cleanMap).length > 0 && quickMoved.length === 0, `${quickMoved.length} of ${Object.keys(cleanMap).length} discs differ`);
	// The workspace's raw graph state: a refresh that adds concepts and links still redraws.
	await page.navigate(`${server.url}/?n=2000&mode=all&proxied=1`);
	await settledFresh();
	const grewFrom = await page.evaluate(`window.__bench.discs().find((d) => d.id === '@c:domain-0')?.R ?? 0`);
	await page.evaluate(`window.__bench.grow('domain-0', 30)`);
	const grew = await until(() => page.evaluate(`(() => { const d = window.__bench.discs().find((x) => x.id === '@c:domain-0'); return { R: d?.R ?? 0, settled: ${SVG}?.dataset.settled }; })()`), (v) => v.R > grewFrom && v.settled === "1", 100);
	step("a refresh of the raw graph (30 new concepts and links) reaches the map", grew !== null, `R ${Math.round(grewFrom)}→${Math.round(grew?.R ?? 0)}`);
	// Deeply reactive state (a proxy postMessage refuses; the workspace itself passes raw state) must still reach the worker.
	await page.navigate(`${server.url}/?n=5000&mode=all&proxied=deep`);
	const proxiedLoad = await settledFresh();
	const structureFrom = await page.evaluate(`${SVG}?.dataset.structureFrom ?? null`);
	step("a deeply reactive graph's layout structure still comes from the worker", proxiedLoad !== null && structureFrom === "worker", JSON.stringify({ ...proxiedLoad, structureFrom }));
}

async function radialLayout() {
	let s;
	console.log("radial layout: small vault (100 concepts)");
	await open("n=100&mode=all&layout=radial");
	s = await stats();
	step("radial layout renders every concept flat, no bubbles", s.layout === "radial" && s.mode === "flat" && s.bubbles === "0" && Number(s.rendered) > 50, `layout=${s.layout} mode=${s.mode} rendered=${s.rendered}`);
	const geo = await page.evaluate(`(() => {
		const svg = ${SVG};
		const v = svg.parentElement.querySelector('g.vault circle.core').getBoundingClientRect();
		const cx = v.x + v.width / 2, cy = v.y + v.height / 2;
		const rings = [...svg.parentElement.querySelectorAll('circle.ring')].map((c) => c.getBoundingClientRect().width / 2);
		const domains = window.__bench.graph().nodes.filter((n) => n.type === 'domain').map((n) => n.id);
		const nodes = [...svg.querySelectorAll('g.node')].map((g) => {
			const r = g.querySelector('circle.mark').getBoundingClientRect();
			return { id: g.dataset.id, d: Math.hypot(r.x + r.width / 2 - cx, r.y + r.height / 2 - cy) };
		});
		const off = nodes.filter((n) => !rings.some((r) => Math.abs(r - n.d) < 2));
		const ring1 = rings.length ? Math.min(...rings) : 0;
		const domainsOnRing1 = domains.every((id) => { const n = nodes.find((x) => x.id === id); return n && Math.abs(n.d - ring1) < 2; });
		return { rings: rings.length, nodes: nodes.length, off: off.length, domainsOnRing1, sectors: svg.parentElement.querySelectorAll('path.sector').length, domains: domains.length,
			spokes: svg.parentElement.querySelectorAll('line.spoke').length, tree: svg.querySelectorAll('path.edge.tree').length, cross: svg.querySelectorAll('path.edge.cross').length,
			labels: [...svg.parentElement.querySelectorAll('text.sector-label')].filter((t) => t.style.display !== 'none').length };
	})()`);
	step("the vault sits at the centre with a spoke to every domain", geo.spokes === geo.domains && geo.domains > 0, JSON.stringify(geo));
	step("domains sit on ring 1", geo.domainsOnRing1 === true);
	step("every concept sits on a ring", geo.off === 0 && geo.rings >= 2, `${geo.off} of ${geo.nodes} off-ring, ${geo.rings} rings`);
	step("each domain owns a tinted, labelled sector", geo.sectors === geo.domains && geo.labels > 0, `sectors=${geo.sectors} labels=${geo.labels}`);
	step("tree edges and cross links draw differently", geo.tree > 0 && geo.cross > 0, `tree=${geo.tree} cross=${geo.cross}`);
	step("radial edges are curves", (await page.evaluate(`[...document.querySelectorAll('path.edge')].every((p) => (p.getAttribute('d') || '').includes('Q'))`)) === true);

	console.log("radial: the selection's path to the vault");
	const deep = await page.evaluate(`(() => {
		const g = window.__bench.graph();
		const byId = new Map(g.nodes.map((n) => [n.id, n]));
		// a story reached from its domain through a feature (part_of chain)
		const e = g.edges.find((e) => e.relation === 'part_of' && byId.get(e.from)?.type === 'story' && byId.get(e.to)?.type === 'feature');
		return e ? e.from : g.nodes.find((n) => n.type === 'story').id;
	})()`);
	await page.evaluate(`window.__bench.select(${JSON.stringify(deep)})`);
	const traced = await until(
		() => page.evaluate(`(() => { const svg = ${SVG}; const path = (svg.dataset.path || '').split(',').filter(Boolean);
			return { path, edges: svg.querySelectorAll('path.edge.path').length, spoke: svg.parentElement.querySelectorAll('line.spoke.path').length, vault: !!svg.parentElement.querySelector('g.vault.path'),
				last: path[path.length - 1], first: path[0] }; })()`),
		(v) => v.path.length >= 3,
	);
	step("selecting a deep concept traces its path to the vault", traced !== null && traced.last === deep && traced.first.startsWith("domain-"), JSON.stringify(traced));
	step("the path's tree edges, its domain's spoke and the vault tile go pink", traced !== null && traced.edges === traced.path.length - 1 && traced.spoke === 1 && traced.vault, JSON.stringify(traced));
	await sleep(600); // the select's pan animation (380ms) must finish before clicking the node
	const deepPt = await page.evaluate(`(() => { const r = document.querySelector('g.node[data-id="${deep}"] circle.mark').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await page.click(deepPt.x, deepPt.y);
	await sleep(400);
	step("radial: clicking a node focuses it", (await page.evaluate(`${SVG}.classList.contains('focusing')`)) === true);
	await page.click(1380, 880);
	await sleep(300);
	step("radial: clicking empty canvas clears focus", (await page.evaluate(`${SVG}.classList.contains('focusing')`)) === false);

	console.log("radial: mid-size vaults show concepts at the fitted zoom (auto LOD is relative to the fit)");
	for (const q of ["n=300&dsize=14&mode=auto&layout=radial", "n=600&dsize=14&mode=auto&layout=radial"]) {
		await open(q);
		s = await stats();
		step(`${q}: ${s.mode} radial renders ≥60 concept nodes on load`, Number(s.rendered) >= 60 && Number(s.rendered) <= 400, `rendered=${s.rendered} bubbles=${s.bubbles}`);
	}

	console.log("radial: 5000 concepts collapse into counted wedges");
	await open("n=5000&mode=auto&layout=radial");
	s = await stats();
	const domainsOnly = await page.evaluate(`[...document.querySelectorAll('g.node')].every((g) => g.dataset.id.startsWith('domain-'))`);
	step("the 5k radial overview: wedges as counted bubbles, only domains as nodes", s.layout === "radial" && s.mode === "tree" && Number(s.bubbles) > 20 && domainsOnly === true && Number(s.rendered) <= 400, `bubbles=${s.bubbles} rendered=${s.rendered} clusters=${s.clusters}`);
	const wsum = await page.evaluate(`[...document.querySelectorAll('g.cluster:not(.residual) text.count')].reduce((a, t) => a + Number(t.textContent), 0)`);
	step("wedge counts add up to the concepts they hide", wsum > 0 && wsum <= 5000, `sum=${wsum}`);
	const wedge = await page.evaluate(`(() => {
		const g = [...document.querySelectorAll('g.cluster:not(.residual)')].map((el) => ({ el, r: el.querySelector('circle').getBoundingClientRect() }))
			.filter((x) => x.r.width > 4)
			.sort((a, b) => Math.hypot(a.r.x + a.r.width / 2 - innerWidth / 2, a.r.y + a.r.height / 2 - innerHeight / 2) - Math.hypot(b.r.x + b.r.width / 2 - innerWidth / 2, b.r.y + b.r.height / 2 - innerHeight / 2))[0];
		return g ? { id: g.el.dataset.cluster, x: g.r.x + g.r.width / 2, y: g.r.y + g.r.height / 2 } : null;
	})()`);
	if (wedge) {
		await page.click(wedge.x, wedge.y);
		// The click zooms in to open it (animated): poll until it reports expanded.
		await until(stats, (v) => v.expanded.split(",").includes(wedge.id), 60);
	}
	s = await stats();
	step("clicking a wedge expands it, within the node budget", wedge !== null && s.expanded.split(",").includes(wedge.id) && Number(s.rendered) <= 400, `${wedge?.id} expanded=${s.expanded} rendered=${s.rendered}`);
	const hidden5k = await page.evaluate(`window.__bench.graph().nodes.find((n, i) => i > 3000 && n.type === 'task' && !document.querySelector('g.node[data-id="' + n.id + '"]'))?.id ?? ''`);
	await page.evaluate(`window.__bench.select(${JSON.stringify(hidden5k)})`);
	const jumped = await until(
		() => page.evaluate(`(() => { const el = document.querySelector('g.node[data-id="${hidden5k}"]'); const r = el?.querySelector('circle.mark').getBoundingClientRect();
			return r ? { off: Math.hypot(r.x + r.width / 2 - 700, r.y + r.height / 2 - 450), path: (${SVG}.dataset.path || '').split(',').length } : null; })()`),
		(v) => v !== null && v.off < 120,
	);
	step("search into a collapsed wedge renders the concept centred, with its path", jumped !== null && jumped.path >= 2, JSON.stringify(jumped));

	console.log("radial: ring-1 roots count against the node budget");
	for (const [q, what] of [["n=2000&dsize=4&mode=all&layout=radial", "500 domains"], ["n=5000&shape=pairs&mode=all&layout=radial", "a domainless 5k vault (2500 fallback roots)"]]) {
		await open(q);
		s = await stats();
		step(`${what}: the overview stays within the 400-node budget`, s.layout === "radial" && Number(s.rendered) <= 400 && Number(s.bubbles) > 0, `rendered=${s.rendered} bubbles=${s.bubbles} clusters=${s.clusters}`);
		await clickCtl("Collapse all");
		s = await stats();
		step(`${what}: Collapse all leaves no individual nodes`, s.rendered === "0", `rendered=${s.rendered} bubbles=${s.bubbles}`);
	}

	console.log("radial: a type-filtered, unplaced concept found by search appears on the unplaced ring");
	await open("n=100&mode=auto&layout=radial&isolated=3");
	step("the isolated glossary concept starts hidden (auto LOD)", (await page.evaluate(`!!document.querySelector('g.node[data-id="isolated-1"]')`)) === false);
	await page.evaluate(`window.__bench.select("isolated-1")`);
	const onUnplaced = await until(
		() => page.evaluate(`(() => {
			const svg = ${SVG};
			const g = svg.querySelector('g.node[data-id="isolated-1"]');
			const ring = svg.parentElement.querySelector('circle.ring.unplaced');
			if (!g || !ring) return null;
			const v = svg.parentElement.querySelector('g.vault circle.core').getBoundingClientRect();
			const m = g.querySelector('circle.mark').getBoundingClientRect();
			const d = Math.hypot(m.x + m.width / 2 - v.x - v.width / 2, m.y + m.height / 2 - v.y - v.height / 2);
			return { selected: g.classList.contains('selected'), d: Math.round(d), ring: Math.round(ring.getBoundingClientRect().width / 2) };
		})()`),
		(v) => v !== null && v.selected,
	);
	step("selecting it reveals it, selected, on the unplaced ring", onUnplaced !== null && Math.abs(onUnplaced.d - onUnplaced.ring) < 3, JSON.stringify(onUnplaced));

	console.log("radial: click-focus dims edges (radial edge looks don't override it)");
	await open("n=100&mode=all&layout=radial");
	const fpt = await page.evaluate(`(() => { const r = document.querySelector('g.node[data-id="domain-0"] circle.mark').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await page.click(fpt.x, fpt.y);
	await rest(500);
	const dimmed = await page.evaluate(`(() => {
		const dim = [...document.querySelectorAll('path.edge.dim')];
		return { n: dim.length, maxOpacity: Math.max(0, ...dim.map((p) => Number(getComputedStyle(p).opacity))) };
	})()`);
	step("dimmed radial edges drop to the focus opacity", dimmed.n > 0 && dimmed.maxOpacity <= 0.1, JSON.stringify(dimmed));

	console.log("radial ↔ force toggle keeps a small vault in view (900×600, one domain)");
	await page.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
	/** Every rendered node mark inside the canvas (and at least one rendered). */
	const allInView = () =>
		page.evaluate(`(() => {
			const svg = ${SVG};
			const b = svg.getBoundingClientRect();
			const marks = [...svg.querySelectorAll('g.node circle.mark')].map((c) => c.getBoundingClientRect());
			const out = marks.filter((r) => r.x + r.width / 2 < b.x || r.x + r.width / 2 > b.right || r.y + r.height / 2 < b.y || r.y + r.height / 2 > b.bottom);
			return { n: marks.length, out: out.length, layout: svg.dataset.layout };
		})()`);
	try {
		await open("shape=single&mode=all&layout=radial");
		const r0 = await allInView();
		step("radial: the one-domain vault is in view", r0.n === 5 && r0.out === 0, JSON.stringify(r0));
		await page.evaluate(`window.__bench.setLayout("force")`);
		// The force sim animates its settle, then fits: poll until it reports settled with every node in view.
		const settledInView = () => page.evaluate(`${SVG}.dataset.settled`).then(async (settled) => ({ ...(await allInView()), settled }));
		const f = await until(settledInView, (v) => v.layout === "force" && v.settled === "1" && v.n === 5 && v.out === 0, 120);
		step("switching to Force refits: every node in view once settled", f !== null, JSON.stringify(await settledInView()));
		await page.evaluate(`window.__bench.setLayout("radial")`);
		const r1 = await until(allInView, (v) => v.layout === "radial" && v.n === 5 && v.out === 0, 80);
		step("switching back to Radial refits too", r1 !== null, JSON.stringify(await allInView()));
	} finally {
		await page.send("Emulation.clearDeviceMetricsOverride");
	}

	console.log("radial: clicking a counted wedge reveals its members (one domain, 360 tasks hidden by auto zoom)");
	await open("n=360&shape=fan&mode=auto&layout=radial");
	s = await stats();
	const fanStart = await page.evaluate(`[...document.querySelectorAll('g.node')].filter((g) => g.dataset.id.startsWith('task-')).length`);
	step("at the fit the tasks are counted wedges, none mounted", s.mode === "tree" && Number(s.bubbles) >= 1 && fanStart === 0, `bubbles=${s.bubbles} tasks=${fanStart}`);
	const fanWedge = await page.evaluate(`(() => { const g = document.querySelector('g.cluster:not(.residual)'); const r = g.querySelector('circle').getBoundingClientRect(); return { id: g.dataset.cluster, x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
	await page.click(fanWedge.x, fanWedge.y);
	const fanOpen = await until(
		() => page.evaluate(`[...document.querySelectorAll('g.node')].filter((g) => g.dataset.id.startsWith('task-')).length`),
		(n) => n >= 1,
		60,
	);
	step("clicking a counted wedge mounts ≥1 of its members", fanOpen !== null && fanOpen >= 1, `${fanWedge.id}: ${fanOpen ?? 0} tasks mounted`);

	await open("n=360&shape=fan&mode=auto&layout=radial&hide=task");
	s = await stats();
	const hiddenLeft = await page.evaluate(`document.querySelectorAll('g.cluster').length + [...document.querySelectorAll('g.node')].filter((g) => g.dataset.id.startsWith('task-')).length`);
	step("a type the vault hides has no wedge to open and no nodes", Number(s.rendered) >= 1 && hiddenLeft === 0, `rendered=${s.rendered} wedges+tasks=${hiddenLeft}`);

	console.log("radial: a 1000-deep path to the vault stays inside the budget");
	await open("n=1000&shape=chain&mode=all&layout=radial");
	await page.evaluate(`window.__bench.select("chain-999")`);
	const chainState = () =>
		page.evaluate(`(() => { const svg = ${SVG}; const gap = svg.querySelector('g.path-gap text');
			return { rendered: Number(svg.dataset.rendered), path: (svg.dataset.path || '').split(',').length, gap: gap?.textContent ?? '', pinkEdges: svg.querySelectorAll('path.edge.path').length,
				leaf: !!svg.querySelector('g.node.selected[data-id="chain-999"]') }; })()`);
	// The glide's first pass mounts the selected leaf even off screen, but a path edge only once an
	// end is on screen: on a busy box the edges come a pass later (~150ms), so wait for one too.
	const chainSel = await until(chainState, (v) => v.leaf && v.gap !== "" && v.pinkEdges >= 1, 80);
	step("selecting the leaf mounts it inside the node budget, the middle collapsed to '… N hops'", chainSel !== null && chainSel.rendered <= 400 && chainSel.path === 1000 && /^… \d+ hops$/.test(chainSel.gap) && chainSel.pinkEdges >= 1, JSON.stringify(chainSel ?? (await chainState())));

	console.log("radial: ?focus= centres beside the panel (2000 concepts)");
	await open("n=2000&mode=all&layout=radial");
	const focusId = await focusTarget();
	await open(`n=2000&mode=all&layout=radial&focus=${focusId}&panel=1`);
	const rc = await until(() => offCentre(focusId), (v) => v !== null && v.panel && v.w < 1100 && v.off < 30);
	step("radial ?focus= centres the focused node in the canvas beside the panel", rc !== null, `${focusId}: ${JSON.stringify(await offCentre(focusId))}`);
}

async function sphereAndFrameBudgets() {
	console.log("gource: a 5k vault replays its history (synthetic, 24 agents) within the frame budget");
	await page.navigate(`${server.url}/?n=5000&view=gource&mode=replay&speed=100`);
	// The sphere is WebGL: on a box without a GPU it renders in software (SwiftShader/llvmpipe),
	// which measures a CPU rasteriser, not the scene. There the budget only proves it keeps
	// drawing; the real numbers come from perf:graph --layouts gource on a GPU (60fps at 5k on a T4).
	const glRenderer = await page.evaluate("(() => { const c = document.createElement('canvas').getContext('webgl2'); const d = c && c.getExtension('WEBGL_debug_renderer_info'); return d ? c.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'unknown'; })()");
	const softwareGL = /swiftshader|llvmpipe|software/i.test(glRenderer);
	const budget = (gpuMs) => (softwareGL ? 100 : gpuMs);
	console.log(`  (WebGL renderer: ${glRenderer}${softwareGL ? " — software, loose frame budget" : ""})`);
	const g0 = await until(gs, (v) => v !== null && v.loaded === "true" && v.t > 0, 200);
	step("the scene loads its history and parks at the window's start", g0 !== null && g0.mode === "replay" && g0.playing === "false", JSON.stringify(g0));
	// The entry intro plays once on mount (~1.5s), then hands over; a poll's refresh never replays it.
	const introDone = await until(() => page.evaluate(`${G}?.dataset.intro ?? null`), (v) => v === "false", 60);
	step("the entry intro ends and leaves the sphere settled", introDone === "false", String(introDone));
	await page.evaluate(`document.querySelector('[data-testid="gource-play"]').click()`);
	await page.evaluate(`(() => { window.__frames = []; let last = 0; const loop = (t) => { if (last) window.__frames.push(t - last); last = t; if (window.__frames.length < 400) requestAnimationFrame(loop); }; requestAnimationFrame(loop); })()`);
	await sleep(2500);
	const g1 = await gs();
	step("playing at 100× (~4 days a second) grows the tree and advances time", g1 !== null && g1.playing === "true" && g1.t > (g0?.t ?? 0) && g1.concepts > (g0?.concepts ?? 0), `${g0?.concepts}→${g1?.concepts} concepts, t +${Math.round(((g1?.t ?? 0) - (g0?.t ?? 0)) / 60000)}min`);
	const frames = await page.evaluate(`(() => { const f = [...window.__frames].sort((a, b) => a - b); return { n: f.length, p50: f[Math.floor(f.length / 2)] ?? 999, p95: f[Math.floor(f.length * 0.95)] ?? 999 }; })()`);
	// Headless CI boxes are slow and noisy: the gate is a loose median (≥ ~24fps); graph-perf reports the real numbers.
	step(`5k replay holds its frame budget (median frame ≤ ${budget(20)}ms)`, frames.n > 20 && frames.p50 <= budget(20), JSON.stringify(frames));
	const draws = await page.evaluate(`new Promise((resolve) => { const el = ${G}; const f0 = Number(el.dataset.frames); setTimeout(() => {
		const o = el.querySelector('canvas.overlay'); const x = o.getContext('2d'); const d = x.getImageData(0, 0, o.width, o.height).data; let lit = 0;
		for (let i = 0; i < d.length; i += 16) if (d[i + 3] > 200) lit++;
		resolve({ frames: Number(el.dataset.frames) - f0, webgl: !!el.querySelector('canvas:not(.overlay)').getContext('webgl2'), lit }); }, 1000); })`);
	step("the sphere draws in WebGL every frame, labels on its overlay", draws.frames > 10 && draws.lit > 50, JSON.stringify(draws));
	// Scrub back to the window's first 2% (the playhead is ~17% in by now): fewer concepts than now.
	await page.evaluate(`(() => { const t = document.querySelector('[data-testid="gource-track"]'); const r = t.getBoundingClientRect();
		const ev = (type) => new PointerEvent(type, { clientX: r.left + r.width * 0.02, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true });
		t.dispatchEvent(ev('pointerdown')); t.dispatchEvent(ev('pointerup')); })()`);
	const g2 = await until(gs, (v) => v !== null && v.concepts < (g1?.concepts ?? 0), 50);
	step("scrubbing back rewinds the tree", g2 !== null, `${g1?.concepts} → ${g2?.concepts}`);
	await page.evaluate(`document.querySelector('[data-testid="gource-live"]').click()`);
	const g3 = await until(gs, (v) => v !== null && v.mode === "live" && v.concepts === 5000, 50);
	step("live shows the whole vault and the lanes still running", g3 !== null && g3.lanes > 0, JSON.stringify(g3));
	// Shells: one per level the view holds, listed in the key; Follow narrows the view and reshapes them.
	const shellsNow = () => page.evaluate(`(() => { const el = ${G}; const rows = [...el.querySelectorAll('[data-testid="gource-shellkey"] div')].slice(1).map((d) => d.textContent.trim());
		return { shells: Number(el.dataset.shells), rows, buttons: el.querySelectorAll('.depth button').length, concepts: Number(el.dataset.concepts) }; })()`);
	const sh0 = await until(shellsNow, (v) => v.concepts === 5000 && v.rows.length === v.shells, 50);
	step("live draws one shell per level the vault holds, named in the key", sh0 !== null && sh0.shells >= 4 && sh0.buttons === sh0.shells && /domains/.test(sh0.rows[0]) && /features/.test(sh0.rows[1]) && sh0.rows.some((r) => /^\d+tasks/.test(r)), JSON.stringify(sh0 ?? (await shellsNow())));
	const pickFollow = (v) => page.evaluate(`(() => { const s = document.querySelector('[data-testid="gource-follow"]'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
	await pickFollow("herdr:lane-0");
	const sh1 = await until(shellsNow, (v) => v.concepts > 0 && v.concepts < 1000 && v.rows.length === v.shells, 50);
	step("Follow narrows the sphere to what the actor touched", sh1 !== null, JSON.stringify(sh1 ?? (await shellsNow())));
	// A live event reshapes the followed view only when it brings in a concept the actor hadn't touched.
	const fresh = await page.evaluate(`(() => { const r = ${G}.gourceRenderer; window.__loads = 0; const set = r.setScene; r.setScene = function (...a) { window.__loads++; return set.apply(this, a); };
		return window.__bench.graph().nodes.find((n) => n.type === "task" && !r.point(n.id)); })()`);
	const record = (kind) => page.evaluate(`window.__bench.record({ at: new Date().toISOString(), task: ${JSON.stringify(fresh.id)}, kind: ${JSON.stringify(kind)}, by: "herdr:lane-0" })`);
	const followLoads = () => page.evaluate(`({ loads: window.__loads, has: !!${G}.gourceRenderer.point(${JSON.stringify(fresh.id)}), said: ${G}.querySelector('[aria-live]').textContent })`);
	await record("edited");
	const live1 = await until(followLoads, (v) => v.has && v.said.includes(fresh.title), 100);
	step("a live event on a task new to the followed actor adds it to the sphere", live1 !== null && live1.loads > 0, JSON.stringify(live1 ?? (await followLoads())));
	await record("done");
	const live2 = await until(followLoads, (v) => v.said !== live1?.said && v.said.includes(fresh.title), 100);
	step("another event on it plays without laying the sphere out again", live2 !== null && live2.loads === live1?.loads, JSON.stringify(live2 ?? (await followLoads())));
	await pickFollow("");
	const sh2 = await until(shellsNow, (v) => v.concepts === 5000 && v.shells === sh0?.shells, 50);
	step("clearing Follow brings the whole vault back", sh2 !== null, JSON.stringify(sh2 ?? (await shellsNow())));
	// The click view: the sphere turns to face a concept and flies in a shell; Esc backs out.
	const hub = await page.evaluate(`(() => { const g = window.__bench.graph(); return g.nodes.find((n) => n.type === "feature")?.id ?? ""; })()`);
	await page.evaluate(`window.__bench.focus(${JSON.stringify(hub)})`);
	const faced = await until(() => page.evaluate(`(() => { const d = ${G}.dataset; return { focus: d.focus, shell: Number(d.shell), outer: Number(d.shells) - 1 }; })()`), (v) => v.focus === hub && v.shell < v.outer, 60);
	step("clicking a concept faces it and flies in past the outer shell", faced !== null, `${hub}: ${JSON.stringify(faced)}`);
	await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
	const backed = await until(() => page.evaluate(`(() => { const d = ${G}.dataset; return { focus: d.focus, shell: Number(d.shell), outer: Number(d.shells) - 1 }; })()`), (v) => v.focus === "" && v.shell === v.outer, 60);
	step("Esc leaves the click view and flies back out", backed !== null, JSON.stringify(backed));
	// Scroll zooms toward the pointer: the scene point under it holds its pixel (no recentring).
	const settle = `new Promise((res) => { const r = ${G}.gourceRenderer; let prev = -1, still = 0, n = 0;
		const tick = () => { const d = r.distance; still = Math.abs(d - prev) < 1e-4 ? still + 1 : 0; prev = d; if (still >= 5 || ++n > 400) res(d); else requestAnimationFrame(tick); }; tick(); })`;
	await page.evaluate(settle);
	const zoomAt = await page.evaluate(`(() => { const el = ${G}; const r = el.gourceRenderer; const c = el.querySelector('canvas:not(.overlay)'); const b = c.getBoundingClientRect();
		const sx = b.width * 0.32, sy = b.height * 0.42; const a = r.anchorAt(sx, sy, null); window.__anchor = [a.x, a.y, a.z]; const s = r.toScreen(a);
		for (let i = 0; i < 4; i++) c.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, clientX: b.left + sx, clientY: b.top + sy, bubbles: true, cancelable: true }));
		return { sx, sy, before: s, d0: r.distance }; })()`);
	await page.evaluate(settle);
	const zoomEnd = await page.evaluate(`(() => { const r = ${G}.gourceRenderer; const [x, y, z] = window.__anchor; const s = r.toScreen({ x, y, z, clone() { return this; } }); return { after: s, d1: r.distance }; })()`);
	const drift = Math.hypot(zoomEnd.after.x - zoomAt.sx, zoomEnd.after.y - zoomAt.sy);
	step("scrolling flies in toward the pointer: the point under it stays within 4px", zoomEnd.d1 < zoomAt.d0 * 0.9 && drift < 4, JSON.stringify({ ...zoomAt, ...zoomEnd, drift: Math.round(drift * 10) / 10 }));
	// Live at 5k: the whole sphere every frame.
	await sleep(800);
	const liveFrames = await page.evaluate(`new Promise((resolve) => { const f = []; let last = 0; const loop = (t) => { if (last) f.push(t - last); last = t; if (f.length < 90) requestAnimationFrame(loop); else { f.sort((a, b) => a - b); resolve({ n: f.length, p50: f[Math.floor(f.length / 2)], p95: f[Math.floor(f.length * 0.95)] }); } }; requestAnimationFrame(loop); })`);
	step(`5k live holds its frame budget (median frame ≤ ${budget(20)}ms)`, liveFrames.p50 <= budget(20), JSON.stringify(liveFrames));
}

/**
 * Runs before the page's own scripts: requestAnimationFrame ticks a virtual
 * 60Hz clock as fast as the CPU allows, so an eased glide is sampled every
 * 16.7ms of its own time whatever the box's speed, without waiting it out.
 */
const VIRTUAL_CLOCK = `{ let now = performance.now(), id = 0, due = false; const waiting = new Map(); const tick = new MessageChannel();
	performance.now = () => now;
	window.requestAnimationFrame = (fn) => { waiting.set(++id, fn); if (!due) { due = true; tick.port2.postMessage(0); } return id; };
	window.cancelAnimationFrame = (n) => void waiting.delete(n);
	tick.port1.onmessage = () => { due = false; now += 1000 / 60; const fns = [...waiting.values()]; waiting.clear(); for (const fn of fns) fn(now); }; }`;

async function reshapeExportAndEgo() {
	const { identifier: clock } = await page.send("Page.addScriptToEvaluateOnNewDocument", { source: VIRTUAL_CLOCK });
	console.log("gource: the clicked concept and its label stay on screen while a filter change reshapes the sphere (2500 concepts)");
	await page.navigate(`${server.url}/?n=2500&view=gource&shape=product`);
	await until(() => page.evaluate(`(() => { const d = ${G}?.dataset; return d ? d.loaded === "true" && d.intro === "false" : false; })()`), (v) => v === true, 200);
	// These checks read where the scene puts things, never its pixels: skip the rasterising
	// (software GL in CI). three updates the matrices toScreen() reads inside render(): keep that.
	const watchSetup = `(() => { const el = ${G}, r = el.gourceRenderer;
		r.renderer.render = (scene, camera) => { scene.updateMatrixWorld(); camera.updateMatrixWorld(); };
		window.__outer = (type) => { const top = r.live.at(-1); return r.points.filter((p) => p.type === type && p.level === top).map((p) => p.id); };
		// Where the concept's dot and label box (18px tall, centred 16px above it) are, in canvas px.
		window.__spot = (id) => { const i = r.index.get(id); if (i === undefined) return null; const p = r.toScreen(r.worldPos(id)); const z = r.camera.position.z - r.worldPos(id).z;
			const u = r.pointMat.uniforms; const half = z > 0 ? (0.5 * 0.34 * r.pointGeo.getAttribute("size").getX(i) * u.scale.value) / z / u.dpr.value : 0;
			return { x: p.x, y: p.y, top: p.y - Math.max(half, 25), ok: z > 0 && p.y - Math.max(half, 25) >= 0 && p.y + half <= r.height && p.x - half >= 0 && p.x + half <= r.width }; };
		window.__idle = () => new Promise((res) => { let prev = "", still = 0, n = 0; const tick = () => { const now = r.distance.toFixed(3) + r.morph + r.world.quaternion.toArray().map((x) => x.toFixed(3)); still = now === prev ? still + 1 : 0; prev = now; if (still >= 5 || ++n > 600) res(); else requestAnimationFrame(tick); }; tick(); });
		// Focus a concept, then change the view and watch it every frame until everything rests.
		window.__watch = async (id, change, zoom = 0) => { window.__bench.focus(id); await new Promise((f) => setTimeout(f, 100)); await __idle(); if (zoom) (r.zoomBy(zoom), await __idle());
			const before = __spot(id), d0 = r.distance, shells = r.live.length; let top = Infinity, off = 0, frames = 0, on = true;
			const tick = () => { const s = __spot(id); frames++; if (!s || !s.ok) off++; if (s) top = Math.min(top, s.top); if (on) requestAnimationFrame(tick); }; tick(); change(); await new Promise((f) => setTimeout(f, 100)); await __idle(); on = false;
			const px = (s) => s && Math.round(s.y); return { shells: [shells, r.live.length], y: [px(before), px(__spot(id))], top: Math.round(top), off, frames, d: [d0, r.distance], framed: r.framed }; };
		window.__pickEpic = (v) => { const s = el.querySelector('[data-testid="gource-epic"]'); s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); }; })()`;
	await page.evaluate(watchSetup);
	const onScreen = (rs, grows = true) => rs.length > 0 && rs.every((r) => r.off === 0 && r.frames > 5 && (grows ? r.shells[1] > r.shells[0] : r.shells[1] < r.shells[0]));
	const brief = (rs) => JSON.stringify(rs.map(({ shells, y, top, off, frames }) => ({ shells: shells.join("→"), y: y.join("→"), top, off, frames })));
	// An epic whose own view ends on its sub-tasks, then every epic again.
	const bySubTask = await page.evaluate(`(async () => { const out = []; const opts = [...document.querySelectorAll('[data-testid="gource-epic"] option')].map((o) => o.value).filter(Boolean);
		for (const v of opts) { if (out.length >= 3) break; __pickEpic(v); await __idle(); const r = ${G}.gourceRenderer; if (r.live.at(-1) % 4 === 0 || r.live.length > 4) continue;
			out.push(await __watch(__outer("task")[0], () => __pickEpic(""))); window.__bench.focus(null); await __idle(); } __pickEpic(""); await __idle(); return out; })()`);
	step("clearing the epic filter keeps a clicked sub-task on screen in every frame", onScreen(bySubTask), brief(bySubTask));
	const byType = await page.evaluate(`(async () => { const out = []; for (const k of [0, 0.5, 0.99]) { window.__bench.types(["task"]); await new Promise((f) => setTimeout(f, 100)); await __idle(); const ids = __outer("task");
		out.push(await __watch(ids[Math.floor(k * ids.length)], () => window.__bench.types(null))); window.__bench.focus(null); await __idle(); } return out; })()`);
	step("turning every type back on keeps a clicked task on screen in every frame", onScreen(byType), brief(byType));
	const zoomed = await page.evaluate(`(async () => { window.__bench.types(["task"]); await new Promise((f) => setTimeout(f, 100)); await __idle(); return __watch(__outer("task")[0], () => window.__bench.types(null), -150); })()`);
	step("the user's zoom survives the change", zoomed.d[1] > zoomed.d[0] && Math.abs(zoomed.d[1] / zoomed.framed - Math.exp(-150 * 0.0012)) < 0.02, JSON.stringify(zoomed));
	await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
	const escaped = await until(() => page.evaluate(`(() => { const r = ${G}.gourceRenderer; return { focus: ${G}.dataset.focus, off: Math.abs(r.distance / r.fitDistance() - 1) }; })()`), (v) => v.focus === "" && v.off < 0.01, 80);
	step("Esc then frames the whole sphere", escaped !== null, JSON.stringify(escaped));
	// The other way: the sphere shrinks under the camera.
	const intoEpic = await page.evaluate(`(async () => { window.__bench.types(null); await new Promise((f) => setTimeout(f, 100)); await __idle(); const out = []; const opts = [...document.querySelectorAll('[data-testid="gource-epic"] option')].filter((o) => o.value);
		for (const o of opts.filter((o, i) => i < 2 || o.textContent.includes("Epic 36"))) { __pickEpic(o.value); await new Promise((f) => setTimeout(f, 100)); await __idle(); const ts = ${G}.gourceRenderer.points.filter((p) => p.type === "task"); const id = (ts.find((p) => p.title === "Task 23") ?? ts[0]).id;
			__pickEpic(""); await new Promise((f) => setTimeout(f, 100)); await __idle(); out.push(await __watch(id, () => __pickEpic(o.value))); window.__bench.focus(null); __pickEpic(""); await new Promise((f) => setTimeout(f, 100)); await __idle(); } return out; })()`);
	step("picking an epic keeps a clicked task on screen in every frame", onScreen(intoEpic, false), brief(intoEpic));
	await page.navigate(`${server.url}/?n=70&view=gource&shape=flat`);
	await until(() => page.evaluate(`(() => { const d = ${G}?.dataset; return d ? d.loaded === "true" && d.intro === "false" : false; })()`), (v) => v === true, 200);
	await page.evaluate(watchSetup);
	const toOne = await page.evaluate(`(async () => { const out = []; for (const types of [["feature", "spec", "task"], ["epic", "feature", "spec", "task"]]) { window.__bench.types(types); await new Promise((f) => setTimeout(f, 100)); await __idle();
		out.push(await __watch(__outer("task")[5], () => window.__bench.types(["task"]))); window.__bench.focus(null); await __idle(); } return out; })()`);
	step("folding three or four shells into one keeps a clicked task on screen in every frame", onScreen(toOne, false) && toOne.map((r) => r.shells.join()).join(" ") === "3,1 4,1", brief(toOne));

	await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: clock }); // the recorder needs real time
	console.log("gource: exporting a replay shorter than a recording's minimum (60 days at 1000× ≈ 1.4s) still produces a video");
	await page.navigate(`${server.url}/?n=300&view=gource&mode=replay&speed=1000`);
	await until(gs, (v) => v !== null && v.loaded === "true", 200);
	await page.evaluate(`(() => { window.__exported = null; const orig = URL.createObjectURL; URL.createObjectURL = (b) => { window.__exported = b.size; return orig.call(URL, b); };
		HTMLAnchorElement.prototype.click = function () {}; document.querySelector('[data-testid="gource-export"]').click(); })()`);
	const exported = await until(() => page.evaluate("window.__exported"), (v) => v !== null, 120);
	const exportErr = await page.evaluate(`document.querySelector('[data-testid="gource-scene"] .note.err')?.textContent ?? null`);
	step("Export video downloads a non-empty .webm for a short replay", typeof exported === "number" && exported > 0, `size=${exported} error=${exportErr}`);

	console.log("ego view: click re-centres (5k concepts, the best-connected hub)");
	await open("n=5000&mode=all&layout=radial&ego=hub");
	const E = `document.querySelector('[data-testid="ego-view"]')`;
	const ego = () => page.evaluate(`(() => { const e = ${E}; return e ? { center: e.dataset.center, hops: e.dataset.hops, r1: e.querySelectorAll('g.node.r1').length, r2: e.querySelectorAll('g.node.r2').length, labels: e.querySelectorAll('.edge-label').length, crumbs: e.querySelectorAll('.crumbs .crumb').length } : null; })()`);
	const e0 = await until(ego, (v) => v !== null && v.r1 > 0);
	step("the concept is centred with its neighbours on ring 1, grouped by relation", e0 !== null && e0.r1 >= 3 && (await page.evaluate(`${E}.querySelectorAll('.group-label').length`)) >= 1, JSON.stringify(e0));
	const walkTo = await page.evaluate(`${E}.querySelector('g.node.r1').dataset.id`);
	const t0 = Date.now();
	await page.evaluate(`${E}.querySelector('g.node.r1 circle').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
	const e1 = await until(ego, (v) => v !== null && v.center === walkTo);
	step("clicking a neighbour walks to it (breadcrumb grows)", e1 !== null && e1.crumbs === 3, `${walkTo}: ${JSON.stringify(e1)} in ${Date.now() - t0}ms`);
	await page.evaluate(`document.querySelector('[data-testid="ego-hops-2"]').click()`);
	const e2 = await until(ego, (v) => v !== null && v.hops === "2" && v.r2 > 0);
	step("2 hops adds the faint second ring, capped", e2 !== null && e2.r2 <= 360, JSON.stringify(e2));
	const recentre = await page.evaluate(`(async () => { const hub = window.__bench.egoTrail()[0]; const t = performance.now(); window.__bench.ego(hub);
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return { ms: Math.round(performance.now() - t), center: ${E}?.dataset.center === hub }; })()`);
	step("re-centring on the 5k hub with 2 hops renders within 400ms", recentre.center && recentre.ms < 400, JSON.stringify(recentre));
	await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
	const gone = await until(() => page.evaluate(`${E} === null`), (v) => v === true);
	step("Esc returns to the full graph", gone === true);
}

async function jumps() {
	console.log("search jump into a far cluster not laid out yet (2000 concepts)");
	await open("n=2000&layout=force");
	const FAR_ID = `(() => { const ds = window.__bench.discs(); const g = window.__bench.graph();
		const d = [...ds].sort((a, b) => Math.hypot(b.x, b.y) - Math.hypot(a.x, a.y))[0];
		const dom = d.id.replace('@c:', ''); const m = g.nodes.find((n) => n.id !== dom && g.edges.some((e) => e.from === n.id && e.to === dom));
		return m?.id ?? dom; })()`;
	const farId = await page.evaluate(FAR_ID);
	const layoutsBefore = Number((await stats()).workerLayouts ?? 0);
	// The fewest edges with a route in any frame of the jump (the old ones stay until the new are routed).
	await page.evaluate(`(() => { const s = ${SVG}; const drawn = () => { const v = s.__edges?.(); return v ? v.filter((e) => e.d).length : s.querySelectorAll('g.edges > path:not(.probe)[d]').length; };
		const w = (window.__drawn = { before: drawn(), fewest: Infinity, frames: 0 }); const t0 = performance.now();
		const tick = () => { w.fewest = Math.min(w.fewest, drawn()); w.frames++; if (performance.now() - t0 < 1500) requestAnimationFrame(tick); }; requestAnimationFrame(tick); })()`);
	await page.evaluate(`window.__bench.select(${JSON.stringify(farId)})`);
	const farShown = await until(() => page.evaluate(`!!document.querySelector('g.node[data-id="${farId}"]')`), (v) => v === true, 60);
	await sleep(1200);
	const farJump = await page.evaluate(`(() => { const svg = ${SVG}; const r = svg.querySelector('g.node[data-id="${farId}"] circle.mark')?.getBoundingClientRect(); const b = svg.getBoundingClientRect();
		return { layouts: Number(svg.dataset.workerLayouts ?? 0), off: r ? Math.round(Math.hypot(r.x + r.width / 2 - (b.x + b.width / 2), r.y + r.height / 2 - (b.y + b.height / 2))) : null }; })()`);
	// Its layout comes from the worker (ahead of the queue, or already there): never laid out inline.
	step("a jump into a far cluster opens it, laid out by the worker, and centres the concept", farShown === true && farJump.layouts > 0 && farJump.layouts >= layoutsBefore && farJump.off !== null && farJump.off < 60, JSON.stringify({ far: farId, before: layoutsBefore, ...farJump }));
	// Bundling waits out the glide and the mount (one bundle at the end): once settled, every edge is routed.
	const farRouted = await until(
		() => page.evaluate(`(() => { const s = ${SVG}; if (s.dataset.settled !== '1') return null; const v = s.__edges?.(); const ds = v ? v.map((e) => e.d) : [...s.querySelectorAll('g.edges > path:not(.probe)')].map((p) => p.getAttribute('d'));
			return { edges: ds.length, unrouted: ds.filter((d) => !d).length }; })()`),
		(v) => v !== null && v.unrouted === 0,
		60,
	);
	step("after the far jump settles, every edge it shows has a route", farRouted !== null && farRouted.edges > 0 && farRouted.unrouted === 0, JSON.stringify(farRouted));

	const drawn = await page.evaluate(`window.__drawn`);
	step("the far jump never blanks the edges on its way", drawn.before > 0 && drawn.frames > 5 && drawn.fewest > 0, JSON.stringify(drawn));

	// Where a jump draws the opened cluster's edges: during the glide on a machine that can, else at
	// its end. Each path forced, on a slow glide, so neither hangs on how loaded this box is.
	// (5000 concepts: there the jump opens its cluster at once; at 2000 only as it arrives.)
	for (const early of [true, false]) {
		await open("n=5000&layout=force&mode=all");
		const target = await page.evaluate(FAR_ID);
		await page.evaluate(`(() => { const s = ${SVG}; s.__glideEdges(${early}, 2500);
			const routed = () => (s.__edges?.() ?? [...s.querySelectorAll('g.edges > path:not(.probe)')].map((p) => ({ key: p.dataset.key ?? '', d: p.getAttribute('d') }))).filter((e) => e.d).map((e) => e.key);
			const at = () => s.querySelector('g').getAttribute('transform'); let was = at(); const t0 = performance.now();
			const w = (window.__glide = { firstNew: null, lastMove: 0, fewest: Infinity, done: false });
			const tick = () => { const t = Math.round(performance.now() - t0); const now = at(); if (now !== was) { w.lastMove = t; was = now; }
				const keys = routed(); w.fewest = Math.min(w.fewest, keys.length);
				// (The target's own edges to other concepts: the overview draws none.)
				if (w.firstNew === null && keys.some((k) => { const p = k.split('|'); return p.length === 3 && (p[0] === ${JSON.stringify(target)} || p[2] === ${JSON.stringify(target)}); })) w.firstNew = t;
				if (t < 2500 || (s.dataset.settled !== '1' && t < 15000)) requestAnimationFrame(tick); else w.done = true; };
			requestAnimationFrame(tick); window.__bench.select(${JSON.stringify(target)}); })()`);
		const g = await until(() => page.evaluate(`({ ...window.__glide, path: ${SVG}.dataset.glideEdges })`), (v) => v.done, 200);
		const ok = g !== null && g.firstNew !== null && g.fewest > 0 && g.path === (early ? "early" : "late") && (early ? g.firstNew < g.lastMove : g.firstNew >= g.lastMove);
		step(early ? "a jump that can afford it shows the opened cluster's edges while the view still moves, never blank" : "a jump that can't shows them once the view stops, never blank", ok, JSON.stringify(g));
	}

	// A glide back to where a whole bundle is still cached (collapsed, the render set is the same
	// wherever the view is): it ends on the cached routes, with no new bundle, and must show the
	// map exactly as it was, cable-ties and trunk counts included, whatever early routes did.
	console.log("a jump back onto cached routes (2000 concepts, collapsed)");
	const { identifier: earlyScript } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
		source: `{ const Real = window.Worker; const b = (window.__bundles = { hold: false, held: [], final: 0, early: 0 });
			window.Worker = class extends Real { #fn = null;
				postMessage(m, t) { if (m && 'bundle' in m) b[String(m.bundle).startsWith('early#') ? 'early' : 'final']++; super.postMessage(m, t); }
				get onmessage() { return this.#fn; }
				set onmessage(fn) { this.#fn = fn; super.onmessage = (ev) => { if (b.hold && 'bundle' in ev.data && String(ev.data.bundle).startsWith('early#')) b.held.push(() => fn.call(this, ev)); else fn.call(this, ev); }; } }; }`,
	});
	for (const late of [true, false]) {
		await open("n=2000&mode=all&layout=force");
		await clickCtl("Collapse all");
		const target = await page.evaluate(FAR_ID);
		const still = () => until(() => page.evaluate(`${SVG}.dataset.settled === '1'`), (v) => v === true, 100);
		await page.evaluate(`window.__bench.select(${JSON.stringify(target)})`);
		await sleep(1500);
		await still();
		const shown = () => page.evaluate(`(() => { const s = ${SVG}; const edges = s.__edges?.() ?? [...s.querySelectorAll('g.edges > path:not(.probe)')].map((p) => ({ key: p.dataset.key ?? '', d: p.getAttribute('d') }));
			return { routes: edges.map((e) => e.key + ' ' + e.d).sort(), ties: [...s.querySelectorAll('g.ties path')].map((p) => p.getAttribute('d')), trunks: [...s.querySelectorAll('text.weight.trunk')].map((t) => [t.textContent, t.getAttribute('x'), t.getAttribute('y')].join(' ')) }; })()`);
		const before = await shown();
		// Drag the map well away, so its edges leave the view: each time from the empty spot nearest the bottom right.
		for (let i = 0; i < 12 && (await shown()).routes.length > 0; i++) {
			const from = await page.evaluate(`(() => { const s = ${SVG}; for (let y = innerHeight - 20; y > 200; y -= 20) for (let x = innerWidth - 20; x > 300; x -= 20) if (document.elementFromPoint(x, y) === s) return { x, y }; return null; })()`);
			if (!from) break;
			await page.mouse("mousePressed", from.x, from.y);
			await page.mouse("mouseMoved", from.x / 2, from.y / 2);
			await page.mouse("mouseMoved", 20, 20);
			await page.mouse("mouseReleased", 20, 20);
			await sleep(400);
		}
		await still();
		const away = (await shown()).routes.length;
		await page.evaluate(`(() => { window.__bundles.hold = ${late}; window.__bundles.final = window.__bundles.early = 0; ${SVG}.dataset.earlyRoutes = '0'; ${SVG}.__glideEdges(true, 1200); window.__bench.select(${JSON.stringify(target)}); })()`);
		await sleep(1600);
		await still();
		await page.evaluate("(() => { window.__bundles.hold = false; for (const go of window.__bundles.held.splice(0)) go(); })()");
		await sleep(400);
		const after = await shown();
		const got = await page.evaluate(`({ early: window.__bundles.early, final: window.__bundles.final, applied: Number(${SVG}.dataset.earlyRoutes) })`);
		const same = ["routes", "ties", "trunks"].filter((k) => JSON.stringify(before[k]) === JSON.stringify(after[k]));
		const setup = before.ties.length > 0 && before.trunks.length > 0 && away < before.routes.length && got.early > 0 && got.final === 0;
		step(late ? "early routes that arrive after the glide are dropped: the cached map stands" : "a glide that drew early routes ends on the cached map, ties and trunk counts included", setup && same.length === 3 && (late || got.applied > 0),
			JSON.stringify({ ...got, same, routes: [before.routes.length, away, after.routes.length], ties: [before.ties.length, after.ties.length], trunks: [before.trunks.length, after.trunks.length] }));
	}
	await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: earlyScript });
}

async function queuedLayouts() {
	console.log("a pan right after a save waits for the new map (2000 concepts)");
	await open("n=2000&layout=force");
	const dom2 = await page.evaluate(`window.__bench.graph().nodes.find((n) => n.type === 'domain').id`);
	await page.evaluate(`(() => { window.__bench.grow(${JSON.stringify(dom2)}, 3); window.__bench.select('grown-1'); })()`);
	await until(() => page.evaluate(`!!document.querySelector('g.node[data-id="grown-1"]') && ${SVG}.dataset.settled === '1'`), (v) => v === true, 80);
	await sleep(1500);
	const saved = await page.evaluate(`(() => { const svg = ${SVG}; const r = svg.querySelector('g.node[data-id="grown-1"] circle.mark')?.getBoundingClientRect(); const b = svg.getBoundingClientRect();
		return r ? Math.round(Math.hypot(r.x + r.width / 2 - (b.x + b.width / 2), r.y + r.height / 2 - (b.y + b.height / 2))) : null; })()`);
	step("the saved concept is centred on the new map", saved !== null && saved < 60, `off-centre ${saved}px`);

	console.log("clusters whose layout is still queued in the worker (2000 concepts)");
	// Keep the member-layout queue's replies back (the first worker the Graph starts): its
	// clusters stay not laid out until __release(). Jumps' own layouts and bundles get through.
	const { identifier: holdScript } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
		source: `{ const Real = window.Worker; let first = true; let hold = true; const held = []; window.__held = held;
			window.Worker = class extends Real { #fn = null; #queue = first; constructor(...a) { super(...a); first = false; }
				get onmessage() { return this.#fn; }
				set onmessage(fn) { this.#fn = fn; super.onmessage = (ev) => { if (hold && this.#queue && 'cid' in ev.data) held.push(() => fn.call(this, ev), ev.data); else fn.call(this, ev); }; } };
			// Let the replies through: all of them (and any later one), or only these clusters'.
			window.__release = (only) => { if (!only) hold = false; for (let i = 0; i < held.length; i += 2) if (held[i] && (!only || only.includes(held[i + 1].cid))) { const go = held[i]; held[i] = null; go(); } };
			// Where the held layouts put each concept, relative to its cluster's centre.
			window.__heldPos = () => { const m = new Map(); for (const h of held) if (h && typeof h !== 'function') h.ids.forEach((id, i) => m.set(id, { cid: h.cid, x: h.xy[2 * i], y: h.xy[2 * i + 1] })); return m; }; }`,
	});
	const heldCount = () => page.evaluate("window.__held.length / 2");
	/** Wait until no more layouts come in (the queue has run dry). */
	const allHeld = async () => {
		let n = -1;
		for (let i = 0; i < 100; i++) {
			const next = await heldCount();
			if (next > 0 && next === n) return next;
			n = next;
			await sleep(500);
		}
		return n;
	};

	// A cluster zoomed into view stays a bubble while its layout is queued; the reply opens it.
	await open("n=2000&mode=all&layout=force");
	await zoomTo(1);
	const heldShut = await allHeld();
	await sleep(700);
	const shut = await stats();
	await page.evaluate("window.__release()"); // no input after this: only the replies can open it
	const opened = await until(stats, (v) => v.expanded !== "" && Number(v.rendered) > 5, 40);
	step("a cluster held shut for its queued layout opens when the reply lands", heldShut > 0 && shut.expanded === "" && Number(shut.bubbles) > 0 && opened !== null, JSON.stringify({ held: heldShut, before: shut.expanded, bubbles: shut.bubbles, after: opened?.expanded ?? null, rendered: opened?.rendered ?? null }));

	// A selected concept's neighbours are always mounted, at their cluster's centre while its layout
	// is queued. Pick the concept with the most neighbours in other clusters, well off their centres.
	const calm = () => page.evaluate(`${SVG}.dataset.settled === '1'`);
	const selectAcross = async () => {
		await open("n=2000&mode=all&layout=force");
		await allHeld();
		const id = await page.evaluate(`(() => { const pos = window.__heldPos(); const n = new Map();
			for (const e of window.__bench.graph().edges) { const a = pos.get(e.from), b = pos.get(e.to); if (!a || !b || a.cid === b.cid) continue;
				for (const [x, y] of [[e.from, b], [e.to, a]]) if (Math.hypot(y.x, y.y) > 80) n.set(x, (n.get(x) ?? 0) + 1); }
			return [...n].sort((x, y) => y[1] - x[1])[0][0]; })()`);
		await page.evaluate(`window.__bench.select(${JSON.stringify(id)})`);
		await sleep(1000);
		await until(calm, (v) => v === true);
		return id;
	};
	// Every concept end of an edge: at its cluster's centre, or at the concept's own place?
	const edgeEnds = () => page.evaluate(`(() => { const s = ${SVG}; const pos = window.__heldPos(); const discs = new Map(window.__bench.discs().map((d) => [d.id, d])); const out = [];
		const v = s.__edges?.() ?? [...s.querySelectorAll('g.edges > path:not(.probe)')].map((p) => ({ key: p.dataset.key ?? '', d: p.getAttribute('d') }));
		for (const { key, d } of v) { const parts = key.split('|'); if (!d || parts.length !== 3 || key.startsWith('~')) continue;
			const n = d.split('M').filter(Boolean)[0].match(/-?\\d*\\.?\\d+(?:e[-+]?\\d+)?/g).map(Number);
			for (const [id, x, y] of [[parts[0], n[0], n[1]], [parts[2], n[n.length - 2], n[n.length - 1]]]) {
				const p = pos.get(id); const c = p && discs.get(p.cid); if (!c || Math.hypot(p.x, p.y) <= 80) continue;
				out.push({ end: key + '>' + id, cid: p.cid, centre: Math.hypot(x - c.x, y - c.y) < 40, own: Math.hypot(x - c.x - p.x, y - c.y - p.y) < 40 }); } }
		return out; })()`);
	await selectAcross();
	const atCentre = (await edgeEnds()).filter((e) => e.centre && !e.own);
	const viewBefore = (await stats()).expanded;
	// Only those clusters' replies: any other could open a cluster on screen and re-route everything.
	await page.evaluate(`window.__release(${JSON.stringify([...new Set(atCentre.map((e) => e.cid))])})`);
	await sleep(1000);
	await until(calm, (v) => v === true);
	const endsNow = new Map((await edgeEnds()).map((e) => [e.end, e]));
	const atOwn = atCentre.filter((e) => endsNow.get(e.end)?.own);
	step("edges to off-screen neighbours move from their cluster's centre to the concepts once its layout lands", atCentre.length > 0 && atOwn.length === atCentre.length, JSON.stringify({ atCentre: atCentre.length, thenAtConcept: atOwn.length, sameClustersOpen: (await stats()).expanded === viewBefore }));

	// Close the selection: the neighbours are gone when their layouts land. One late re-route (the map reads as
	// unsettled until it has run), after which no edge ends at a centre in place of its concept.
	await selectAcross();
	const theirs = [...new Set((await edgeEnds()).filter((e) => e.centre && !e.own).map((e) => e.cid))];
	await page.evaluate("window.__bench.close()");
	await sleep(1000);
	await until(calm, (v) => v === true);
	const armed = await page.evaluate(`(() => { window.__release(${JSON.stringify(theirs)}); return ${SVG}.dataset.settled === '0'; })()`);
	const rested = await until(calm, (v) => v === true, 50);
	const late = await edgeEnds();
	step("layouts landing for clusters no longer on show re-route once, late, and leave every edge end in place", theirs.length > 0 && armed && rested === true && late.length > 0 && late.every((e) => e.own), JSON.stringify({ clusters: theirs.length, armed, rested, ends: late.length, atConcept: late.filter((e) => e.own).length }));
	await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: holdScript });
}

try {
	for (const checks of PARTS[partName]) await checks();
	step("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} finally {
	await page.close();
	server.close();
}
console.log(`\npart ${partName}: ${passed} passed, ${failed} failed`);
if (process.send) process.send({ passed, failed }, () => process.disconnect());
