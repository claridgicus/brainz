// Far-cluster jump right after a 5k Force load (decision-graph-60fps follow-up): the jump the
// user makes before the member layouts have all landed. Per jump: when the target cluster
// expands (tExp), when the concept's node mounts (tNode), the worst frame and every long task.
// With TRACE=1 each jump is also traced, and every task over 50ms is broken down by what ran
// in it (JS entry points by function, style, layout, paint, GC).
//
//   node bench/graph/far-jump.mjs <bench dist> <out dir> <label> [extra query, e.g. "&proxied=1"]
//   env: WAITS=0,8000 (ms after settle)  REPS=3  HOW=select,click  TRACE=1  PROF=1  THROTTLE=2  WORKER_MS=65  TOP=5  N=5000
//        EDGES=1 (count the edges every frame: fewest drawn, and when the opened cluster's first are; it costs
//        a little in each frame, so leave it off for gate numbers)  GLIDE=early|late (force that path)
//
// Build the dist first: npx vite build --config bench/graph/vite.config.ts --minify false
// (unminified, so traced function names read). Run it on the T4 gate box for the gate numbers.
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { launch, serveDir } from "./cdp.mjs";

const [distArg, outArg, label = "x", QS = ""] = process.argv.slice(2);
if (!distArg || !outArg) {
	console.error("usage: node bench/graph/far-jump.mjs <dist> <out> <label> [qs]");
	process.exit(2);
}
const out = path.resolve(outArg);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = 1600;
const H = 1000;
const N = Number(process.env.N ?? 5000);
const REPS = Number(process.env.REPS ?? 3);
const WAITS = (process.env.WAITS ?? "0,8000").split(",").map(Number);
const HOW = (process.env.HOW ?? "select,click").split(",");
const TRACE = !!process.env.TRACE;
/** Also save a CPU profile of each jump (<out>/<label>-w<wait>-<how>-r<rep>.cpuprofile). */
const PROF = !!process.env.PROF;
/** CDP CPU throttling (e.g. 2 on a fast desktop, to come nearer a 4-vCPU box); off by default. */
const THROTTLE = Number(process.env.THROTTLE ?? 1);
/** Walk the drawn edges every frame (see the header). */
const EDGES = !!process.env.EDGES;
/** Force where a jump draws the opened cluster's edges: during the glide or at its end (default: the Graph decides). */
const GLIDE = process.env.GLIDE ?? "";
/** Least ms between two replies of one layout worker (THROTTLE slows only the main thread): 65 is about the T4's pace. */
const WORKER_MS = Number(process.env.WORKER_MS ?? 0);

const server = await serveDir(path.resolve(distArg));
let page;
for (let i = 0; i < 4 && !page; i++) {
	try {
		page = await launch({ width: W, height: H });
	} catch (e) {
		console.log("launch retry", e.message);
		await sleep(3000);
	}
}
const errors = [];
page.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
if (THROTTLE > 1) await page.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
if (WORKER_MS > 0)
	await page.send("Page.addScriptToEvaluateOnNewDocument", {
		source: `{ const Real = window.Worker; window.Worker = class extends Real {
			#fn = null; #next = 0;
			get onmessage() { return this.#fn; }
			set onmessage(fn) { this.#fn = fn; super.onmessage = (ev) => { const now = performance.now(); const at = Math.max(now, this.#next); this.#next = at + ${WORKER_MS};
				if (at <= now) fn.call(this, ev); else setTimeout(() => fn.call(this, ev), at - now); }; } }; }`,
	});
let traceBuf = null;
let traceDone = null;
page.on("Tracing.dataCollected", (p) => traceBuf?.push(...p.value));
page.on("Tracing.tracingComplete", () => traceDone?.());

const SVG = `document.querySelector('svg[aria-label="Concept graph"]')`;
const url = (q) => `${server.url}/?n=${N}${QS}&${q}`;
const settled = async (cap = 400) => {
	for (let i = 0; i < cap; i++) {
		if (await page.evaluate(`${SVG}?.dataset.settled === '1'`)) return true;
		await sleep(50);
	}
	return false;
};

// From the moment the jump starts until its cluster is expanded and the concept's node is mounted.
const WATCH = `(cid, id) => { const t0 = performance.now(); const lts = []; let maxF = 0, last = t0, frames = 0;
	let po; try { po = new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.startTime + e.duration > t0 - 1000) lts.push({ at: Math.round(e.startTime - t0), ms: Math.round(e.duration) }); }); po.observe({ type: 'longtask', buffered: true }); } catch {}
	// Long animation frames: what ran in each, by script (cheap enough for the untraced gate runs).
	const loafs = []; let lo; try { lo = new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.startTime + e.duration > t0 - 1000) loafs.push({ at: Math.round(e.startTime - t0), ms: Math.round(e.duration), blocking: Math.round(e.blockingDuration), render: e.renderStart ? Math.round(e.startTime + e.duration - e.renderStart) : 0, style: e.styleAndLayoutStart ? Math.round(e.startTime + e.duration - e.styleAndLayoutStart) : 0,
		scripts: e.scripts.map((x) => ({ at: Math.round(x.startTime - e.startTime), ms: Math.round(x.duration), forced: Math.round(x.forcedStyleAndLayoutDuration), by: x.invoker, fn: x.sourceFunctionName, pos: x.sourceCharPosition })) }); }); lo.observe({ type: 'long-animation-frame', buffered: true }); } catch {}
	let minDrawn = null, minDrawnAt = 0; const seen = new Map();
	window.__far = { done: false, t0: performance.timeOrigin + t0 };
	const tick = (t) => { frames++; maxF = Math.max(maxF, t - last); last = t; const s = ${SVG};
		const exp = (s.dataset.expanded ?? '').split(',').includes(cid); const node = !!s.querySelector('g.node[data-id="' + CSS.escape(id) + '"]');
		if (exp && window.__far.tExp === undefined) window.__far.tExp = Math.round(t - t0);
		if (node && window.__far.tNode === undefined) window.__far.tNode = Math.round(t - t0);
		const el = t - t0;
		// Edges with a route this frame (a jump that blanks them shows as a low minimum).
		const ve = ${EDGES} ? s.__edges?.() : null; if (ve) { let n = 0; for (const e of ve) if (e.d) { n++; if (!seen.has(e.key)) seen.set(e.key, Math.round(el)); } if (minDrawn === null || n < minDrawn) { minDrawn = n; minDrawnAt = Math.round(el); } }
		if ((window.__far.tExp !== undefined && window.__far.tNode !== undefined && el > 1500) || el > 15000) { po?.disconnect(); lo?.disconnect();
			// The opened cluster's own edges (both ends inside its disc): when the first, and most of them, had a route.
			const disc = window.__bench.discs().find((d) => d.id === cid); const inside = new Set();
			if (disc) for (const g of s.querySelectorAll('g.node')) { const m = /translate\\(([-\\d.e]+),([-\\d.e]+)/.exec(g.getAttribute('transform') ?? ''); if (m && Math.hypot(m[1] - disc.x, m[2] - disc.y) <= disc.R * 1.05) inside.add(g.dataset.id); }
			const own = [...seen].filter(([k]) => { const p = k.split('|'); return p.length === 3 && inside.has(p[0]) && inside.has(p[2]); }).map(([, at]) => at).sort((a, b) => a - b);
			Object.assign(window.__far, { done: true, glide: s.dataset.glideEdges ?? null, ownEdges: own.length, ownFirst: own[0] ?? null, ownMost: own[Math.floor(own.length * 0.8)] ?? null, loafs, minDrawn, minDrawnAt, maxFrame: Math.round(maxF), frames, longTasks: lts.filter((l) => l.at >= 0).map((l) => l.ms), longTasksAt: lts, workerLayouts: s.dataset.workerLayouts ?? null, gl: s.classList.contains('gl-edges'), edges: s.dataset.edges ?? null }); return; }
		requestAnimationFrame(tick); };
	requestAnimationFrame(tick); }`;
// The cluster bubble furthest from the centre that is still on screen.
const PICK = `(() => { const s = ${SVG}; const r = s.getBoundingClientRect(); const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
	const ids = new Set(window.__bench.graph().nodes.map((n) => n.id)); let best = null;
	for (const g of s.querySelectorAll('g.cluster')) { const cid = g.dataset.cluster; const id = cid.slice(3); if (!ids.has(id)) continue;
		const b = g.getBoundingClientRect(); const x = b.x + b.width / 2, y = b.y + b.height / 2; const d = Math.hypot(x - cx, y - cy);
		if (x < r.x + 10 || x > r.right - 10 || y < r.y + 10 || y > r.bottom - 10) continue;
		if (!best || d > best.d) best = { cid, id, x: Math.round(x), y: Math.round(y), d: Math.round(d), count: Number(g.dataset.count) }; }
	return best; })()`;

const CATS = ["devtools.timeline", "disabled-by-default-devtools.timeline", "v8", "disabled-by-default-v8.gc"].join(",");
async function traceStart() {
	traceBuf = [];
	await page.send("Tracing.start", { categories: CATS, transferMode: "ReportEvents" });
}
async function traceStop() {
	const done = new Promise((r) => (traceDone = r));
	await page.send("Tracing.end");
	await done;
	const ev = traceBuf;
	traceBuf = null;
	return ev;
}

/** The page's longest main-thread tasks (the TOP longest), with what ran in each (ms, per kind and per JS entry). */
function longTasks(events, top = Number(process.env.TOP ?? 5)) {
	// The renderer main thread with the most tasks (the page's, not an extension's or a worklet's).
	const mains = events.filter((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain");
	const on0 = (m) => events.filter((e) => e.pid === m.pid && e.tid === m.tid && e.ph === "X");
	const main = mains.map((m) => ({ m, n: on0(m).length })).sort((a, b) => b.n - a.n)[0]?.m;
	if (!main) return [{ error: `no renderer main thread (${events.length} events)` }];
	const on = on0(main);
	const all = on.filter((e) => e.name === "RunTask");
	const t0 = Math.min(...all.map((e) => e.ts));
	const tasks = [...all].sort((a, b) => b.dur - a.dur).slice(0, top).sort((a, b) => a.ts - b.ts);
	const KINDS = /^(UpdateLayoutTree|Layout|PrePaint|Paint|Layerize|UpdateLayer|MajorGC|MinorGC|V8\.GC_.*|ParseHTML|HitTest|IntersectionObserverController::computeIntersections|ScheduleStyleRecalculation)$/;
	const ENTRY = /^(FunctionCall|TimerFire|FireAnimationFrame|EventDispatch|v8\.callFunction|RunMicrotasks|HandlePostMessage)$/;
	return tasks.map((t) => {
		const end = t.ts + t.dur;
		const inside = on.filter((e) => e !== t && e.ts >= t.ts && e.ts + e.dur <= end);
		const kinds = {};
		const js = {};
		for (const e of inside) {
			if (KINDS.test(e.name)) kinds[e.name] = (kinds[e.name] ?? 0) + e.dur / 1000;
			if (e.name === "FunctionCall") {
				const d = e.args?.data ?? {};
				const k = `${d.functionName || "(anon)"}@${(d.url ?? "").split("/").pop()}:${d.lineNumber ?? "?"}`;
				js[k] = (js[k] ?? 0) + e.dur / 1000;
			}
			if (ENTRY.test(e.name) && e.name !== "FunctionCall") kinds[e.name] = (kinds[e.name] ?? 0) + e.dur / 1000;
		}
		const round = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => [k, Math.round(v * 10) / 10]));
		return { at: Math.round((t.ts - t0) / 1000), ms: Math.round(t.dur / 1000), of: all.length, kinds: round(kinds), js: round(js) };
	});
}

const rows = [];
try {
	for (const wait of WAITS)
		for (let rep = 1; rep <= REPS; rep++)
			for (const how of HOW) {
				await page.navigate(url("layout=force&mode=all"));
				const ok = await settled();
				if (wait) await sleep(wait);
				const tgt = await page.evaluate(PICK);
				if (!ok || !tgt) {
					rows.push({ wait, rep, how, error: "no settle or no target", ok, tgt });
					console.log("far", how, rep, "no target");
					continue;
				}
				// (Set or not, it answers what the edge steps have cost on this page so far.)
				const costAtHit = await page.evaluate(`({ ...${SVG}.__glideEdges?.(${GLIDE ? GLIDE === "early" : null}) })`);
				if (TRACE) await traceStart();
				if (PROF) {
					await page.send("Profiler.enable");
					await page.send("Profiler.setSamplingInterval", { interval: 200 });
					await page.send("Profiler.start");
				}
				const atHit = await page.evaluate(`${SVG}.dataset.workerLayouts ?? null`);
				if (how === "select") await page.evaluate(`(${WATCH})(${JSON.stringify(tgt.cid)}, ${JSON.stringify(tgt.id)}); window.__bench.select(${JSON.stringify(tgt.id)});`);
				else {
					await page.evaluate(`(${WATCH})(${JSON.stringify(tgt.cid)}, ${JSON.stringify(tgt.id)})`);
					await page.click(tgt.x, tgt.y);
				}
				let f = null;
				for (let i = 0; i < 400; i++) {
					f = await page.evaluate("window.__far");
					if (f?.done) break;
					await sleep(50);
				}
				const traced = TRACE ? longTasks(await traceStop()) : undefined;
				// Once the map settles, every edge it shows has a route (none left without one).
				const settledAfter = await settled(200);
				const unrouted = await page.evaluate(`(() => { const s = ${SVG}; const v = s.__edges?.(); const ds = v ? v.map((e) => e.d) : [...s.querySelectorAll('g.edges > path:not(.probe)')].map((p) => p.getAttribute('d')); return ds.filter((d) => !d).length; })()`);
				if (PROF) {
					const { profile } = await page.send("Profiler.stop");
					writeFileSync(path.join(out, `${label}-w${wait}-${how}-r${rep}.cpuprofile`), JSON.stringify(profile));
				}
				const row = { wait, rep, how, target: tgt, layoutsAtHit: atHit, costAtHit, ...f, settledAfter, unrouted, traced };
				rows.push(row);
				console.log(`far wait${wait} ${how} r${rep} tExp ${f?.tExp} tNode ${f?.tNode} maxFrame ${f?.maxFrame} gl ${f?.gl} unrouted ${unrouted}/${f?.edges}${settledAfter ? "" : " NOT-SETTLED"} LT ${JSON.stringify(f?.longTasks)} edges ${f?.glide ?? "n/a"} target ${tgt.cid} n=${tgt.count} d=${tgt.d} layoutsAtHit ${atHit}`);
				if (f?.longTasksAt?.length) console.log(`   long tasks (from 1s before the jump): ${f.longTasksAt.map((l) => `${l.ms}ms @${l.at}`).join(", ")}`);
				if ("sync" in costAtHit) console.log(`   edge steps before the jump: ${["pack", "apply", "sync"].map((k) => `${k} ${costAtHit[k] === null ? "not measured" : `${costAtHit[k].toFixed(1)}ms`}`).join(", ")}`);
				if (EDGES) console.log(`   fewest drawn edges ${f?.minDrawn} at ${f?.minDrawnAt}ms; the cluster's ${f?.ownEdges} own: first at ${f?.ownFirst}ms, 80% at ${f?.ownMost}ms`);
				for (const l of f?.loafs ?? []) console.log(`   long frame ${l.ms}ms @${l.at} (blocking ${l.blocking}, render ${l.render}, style+layout+paint ${l.style}): ${l.scripts.map((x) => `${x.ms}ms ${x.by} ${x.fn}:${x.pos}${x.forced ? ` forced ${x.forced}` : ""} +${x.at}`).join(" | ")}`);
				for (const t of traced ?? []) console.log(t.error ? `   trace: ${t.error}` : `   task ${t.ms}ms @${t.at} (of ${t.of}): ${JSON.stringify(t.kinds)}\n      js ${JSON.stringify(t.js)}`);
			}
} catch (e) {
	rows.push({ error: String(e?.stack ?? e) });
	console.log("far-jump error", e?.stack ?? e);
} finally {
	const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : null);
	const summary = {};
	for (const wait of WAITS)
		for (const how of HOW) {
			const r = rows.filter((x) => x.wait === wait && x.how === how && x.done);
			summary[`w${wait}-${how}`] = {
				jumps: r.length,
				withLongTask: r.filter((x) => x.longTasks.some((d) => d > 50)).length,
				worstLongTask: Math.max(0, ...r.flatMap((x) => x.longTasks)),
				medianExp: med(r.map((x) => x.tExp).filter((x) => x !== undefined)),
				medianNode: med(r.map((x) => x.tNode).filter((x) => x !== undefined)),
				worstFrame: Math.max(0, ...r.map((x) => x.maxFrame)),
				unrouted: Math.max(0, ...r.map((x) => x.unrouted ?? 0)),
				notSettled: r.filter((x) => !x.settledAfter).length,
			};
		}
	console.log(`summary ${label} ${JSON.stringify(summary)}`);
	writeFileSync(path.join(out, `${label}-far-jump.json`), JSON.stringify({ label, qs: QS, summary, rows, pageErrors: errors.slice(0, 20) }, null, 1));
	await page.close();
	server.close();
}
