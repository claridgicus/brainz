// The 60fps gate's profiler (decision-graph-60fps; SPEC-CLOUD "Graph performance"):
// every view x interaction at n concepts over the bench harness. Gource: mount +
// intro, live idle/rotate/pan/hover/zoom-to-cursor, click-to-face, arcs, Esc,
// replay 100x/1000x, scrubbing. Radial and Force: load, pan, hover, zoom-to-cursor,
// zoomed pan, ego open/close, layout switch. Per phase: rAF frame p50/p95/max,
// frames over 18ms, long tasks, the main-thread split and three.js renderer.info;
// a second pass under the V8 sampling profiler adds the top self-time functions
// and the longest busy stretch (what a hitch was doing).
//
//   node bench/graph/profile60.mjs <bench dist> <out dir> <device label> [n=5000]
//   env: PASSES=metrics,profile  VIEWS=gource,radial,force  REPEAT=1  APPONLY=1
// The gate runs it on the T4 (MREMOTE_GPU=1 mremote, CHROME_BIN=$BROWSER_PATH)
// and the M1 Max (mhost), over an unminified bench so the profile names read.
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { launch, serveDir } from "./cdp.mjs";

const [distArg, outArg, device = "unknown", nArg = "5000"] = process.argv.slice(2);
// QS: an extra query on every bench URL (e.g. "&proxied=1": the graph as the workspace passes it).
const QS = process.env.QS ?? "";
const n = Number(nArg);
const outDir = path.resolve(outArg);
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PH = 3000;
const W = 1600, H = 1000;

const server = await serveDir(path.resolve(distArg));
const page = await launch({ width: W, height: H });
const G = `document.querySelector('[data-testid="gource-scene"]')`;
const SVG = `document.querySelector('svg[aria-label="Concept graph"]')`;

const INSTALL = `(() => {
	if (window.__pm) return;
	let frames = [], last = 0, on = false, lts = [];
	try { new PerformanceObserver((l) => { if (on) for (const e of l.getEntries()) lts.push(e.duration); }).observe({ type: 'longtask', buffered: false }); } catch {}
	const loop = (t) => { if (on) { if (last) frames.push(t - last); last = t; requestAnimationFrame(loop); } };
	window.__pm = {
		start() { frames = []; lts = []; last = 0; on = true; requestAnimationFrame(loop); },
		stop() {
			on = false;
			const s = [...frames].sort((a, b) => a - b);
			const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
			const r = (x) => Math.round(x * 10) / 10;
			return { frames: s.length, p50: r(q(0.5)), p95: r(q(0.95)), max: r(s[s.length - 1] ?? 0),
				over17: s.filter((f) => f > 18).length, over33: s.filter((f) => f > 34).length,
				longTasks: lts.length, longMax: r(Math.max(0, ...lts)), longSum: Math.round(lts.reduce((a, b) => a + b, 0)) };
		},
	};
})()`;

let profiling = false;
async function phase(view, name, drive) {
	await page.evaluate(INSTALL);
	if (profiling) {
		await page.send("Profiler.enable");
		await page.send("Profiler.setSamplingInterval", { interval: 200 });
		await page.send("Profiler.start");
	}
	await page.evaluate("window.__pm.start()");
	const m0 = await page.metrics();
	const t0 = Date.now();
	await drive();
	const secs = (Date.now() - t0) / 1000;
	const m1 = await page.metrics();
	const f = await page.evaluate("window.__pm.stop()");
	const d = (k) => Math.round((((m1[k] ?? 0) - (m0[k] ?? 0)) / secs) * 1000);
	const row = { view, phase: name, ...f, jsMsPerS: d("ScriptDuration"), styleLayoutMsPerS: d("RecalcStyleDuration") + d("LayoutDuration"), taskMsPerS: d("TaskDuration") };
	row.gl = await page.evaluate(`(() => { const r = ${G}?.gourceRenderer; if (!r) return null; const i = r.renderer.info; return { calls: i.render.calls, points: i.render.points, lines: i.render.lines, tris: i.render.triangles, geoms: i.memory.geometries }; })()`);
	row.dom = await page.evaluate(`document.getElementsByTagName('*').length`);
	if (profiling) {
		const { profile } = await page.send("Profiler.stop");
		row.top = topSelf(profile);
		row.spike = longestBusy(profile);
	}
	console.log(`${view.padEnd(7)} ${name.padEnd(18)} p50 ${String(row.p50).padStart(5)} p95 ${String(row.p95).padStart(5)} max ${String(row.max).padStart(6)} >17 ${String(row.over17).padStart(3)}/${row.frames} LT ${row.longTasks}(${row.longMax}) js ${row.jsMsPerS} sl ${row.styleLayoutMsPerS} task ${row.taskMsPerS}${row.top ? "\n        " + row.top.slice(0, 6).map((t) => `${t.ms}ms ${t.fn}`).join(" | ") : ""}${row.spike && (row.spike.ms > 30 || row.max > 40) ? `\n        spike ${row.spike.ms}ms self: ${row.spike.self.slice(0, 5).map((t) => `${t.ms} ${t.fn}`).join(" | ")}\n        spike incl: ${row.spike.incl.slice(0, process.env.APPONLY ? 40 : 8).map((t) => `${t.ms} ${t.fn}`).join(" | ")}` : ""}`);
	return row;
}

const frameKey = (cf) => {
	const file = cf.url ? cf.url.split("/").pop().replace(/-[A-Za-z0-9_]{8}\.js$/, ".js") : "";
	return `${cf.functionName || "(anon)"} ${file}${cf.url ? `:${cf.lineNumber + 1}` : ""}`;
};

/** The longest run of non-idle samples (a long task or a hitch): its self and inclusive top functions. */
function longestBusy(profile) {
	const byId = new Map(profile.nodes.map((n) => [n.id, n]));
	const parent = new Map();
	for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
	const ids = profile.samples ?? [];
	const deltas = profile.timeDeltas ?? [];
	const idle = (id) => /^\((idle)\)$/.test(byId.get(id)?.callFrame.functionName ?? "");
	let best = [0, 0, 0], start = -1, acc = 0;
	for (let i = 0; i <= ids.length; i++) {
		const busy = i < ids.length && !idle(ids[i]);
		if (busy) {
			if (start < 0) (start = i), (acc = 0);
			acc += deltas[i + 1] ?? 0;
		} else if (start >= 0) {
			if (acc > best[2]) best = [start, i, acc];
			start = -1;
		}
	}
	const self = new Map(), incl = new Map();
	for (let i = best[0]; i < best[1]; i++) {
		const us = deltas[i + 1] ?? 0;
		const k = frameKey(byId.get(ids[i]).callFrame);
		self.set(k, (self.get(k) ?? 0) + us);
		const seen = new Set();
		for (let id = ids[i]; id !== undefined; id = parent.get(id)) {
			const kk = frameKey(byId.get(id).callFrame);
			if (seen.has(kk)) continue;
			seen.add(kk);
			incl.set(kk, (incl.get(kk) ?? 0) + us);
		}
	}
	const top = (m) => [...m].sort((a, b) => b[1] - a[1]).filter(([k]) => !/^\((root|program)\)/.test(k) && (!process.env.APPONLY || /index\.js:(9\d{3}|1[0-5]\d{3}|4\d{4})$/.test(k))).slice(0, process.env.APPONLY ? 40 : 14).map(([fn, us]) => ({ fn, ms: Math.round(us / 1000) }));
	return { ms: Math.round(best[2] / 1000), self: top(self), incl: top(incl) };
}

function topSelf(profile) {
	const dt = new Map();
	const ids = profile.samples ?? [];
	const deltas = profile.timeDeltas ?? [];
	for (let i = 0; i < ids.length; i++) dt.set(ids[i], (dt.get(ids[i]) ?? 0) + (deltas[i + 1] ?? deltas[i] ?? 0));
	const agg = new Map();
	for (const node of profile.nodes) {
		const us = dt.get(node.id) ?? 0;
		if (!us) continue;
		const cf = node.callFrame;
		const file = cf.url ? cf.url.split("/").pop().replace(/-[A-Za-z0-9_]{8}\.js$/, ".js") : "";
		const key = `${cf.functionName || "(anon)"} ${file}${cf.url ? `:${cf.lineNumber + 1}` : ""}`;
		agg.set(key, (agg.get(key) ?? 0) + us);
	}
	return [...agg].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([fn, us]) => ({ fn, ms: Math.round(us / 1000) }));
}

const mouse = page.mouse;
async function dragLoop(x, y, rx, ry, button = "left") {
	const buttons = button === "right" ? 2 : 1;
	await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	await mouse("mousePressed", x, y, { button, buttons });
	const t0 = Date.now();
	while (Date.now() - t0 < PH) {
		const a = (Date.now() - t0) / 400;
		await mouse("mouseMoved", x + Math.cos(a) * rx, y + Math.sin(a) * ry, { button, buttons });
		await sleep(8);
	}
	await mouse("mouseReleased", x, y, { button, buttons: 0 });
}
async function hoverLoop(x, y, rx, ry) {
	const t0 = Date.now();
	while (Date.now() - t0 < PH) {
		const a = (Date.now() - t0) / 300;
		await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + Math.cos(a) * rx, y: y + Math.sin(a * 1.3) * ry, buttons: 0 });
		await sleep(8);
	}
}
async function wheelLoop(x, y, step = 40) {
	const t0 = Date.now();
	while (Date.now() - t0 < PH) {
		await page.wheel(x, y, (Date.now() - t0) % 3000 < 1500 ? -step : step);
		await sleep(12);
	}
}
const until = async (expr, n = 200) => {
	for (let i = 0; i < n; i++) {
		if (await page.evaluate(expr)) return true;
		await sleep(100);
	}
	return false;
};

async function gource() {
	const rows = [];
	// The entry: navigate and measure straight away (mount, setScene, intro).
	await page.navigate(`${server.url}/?n=${n}&view=gource&mode=live${QS}`);
	await page.evaluate(INSTALL);
	rows.push(await phase("gource", "mount+intro", () => sleep(2000)));
	await until(`${G}?.dataset.loaded === 'true' && ${G}?.dataset.intro !== 'true'`);
	await sleep(500);
	const cx = W * 0.5, cy = H * 0.5;
	rows.push(await phase("gource", "live idle", () => sleep(PH)));
	rows.push(await phase("gource", "live rotate", () => dragLoop(cx, cy, 220, 160)));
	rows.push(await phase("gource", "live pan", () => dragLoop(cx, cy, 200, 140, "right")));
	rows.push(await phase("gource", "live hover", () => hoverLoop(cx, cy, 300, 220)));
	rows.push(await phase("gource", "live zoom-to-cursor", () => wheelLoop(W * 0.38, H * 0.44)));
	await page.evaluate(`${G}.gourceRenderer.unfocus()`);
	await sleep(1500);
	// The filters: each narrows the view, then clears it (the shells reshape and the concepts glide).
	for (const pick of ["epic", "follow"]) {
		const set = (i) => page.evaluate(`(() => { const s = document.querySelector('[data-testid="gource-${pick}"]'); if (!s) return; s.value = s.options[${i}].value; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
		if (!(await page.evaluate(`(document.querySelector('[data-testid="gource-${pick}"]')?.options.length ?? 0) > 1`))) continue;
		rows.push(await phase("gource", `${pick} filter`, async () => { await set(1); await sleep(1500); await set(0); await sleep(1500); }));
	}
	const hub = await page.evaluate(`(() => { const g = window.__bench.graph(); return [...g.nodes].filter((n) => n.type === 'feature').sort((a, b) => b.degree - a.degree)[0]?.id ?? ''; })()`);
	rows.push(await phase("gource", "click-to-face", async () => { await page.evaluate(`window.__bench.focus(${JSON.stringify(hub)})`); await sleep(2500); }));
	rows.push(await phase("gource", "faced rotate (arcs)", () => dragLoop(cx, cy, 160, 120)));
	rows.push(await phase("gource", "Esc back out", async () => { await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(2500); }));
	// Replay.
	await page.navigate(`${server.url}/?n=${n}&view=gource&mode=replay&speed=100${QS}`);
	await until(`${G}?.dataset.loaded === 'true' && ${G}?.dataset.intro !== 'true'`);
	await page.evaluate(`document.querySelector('[data-testid="gource-play"]').click()`);
	await sleep(300);
	rows.push(await phase("gource", "replay 100x", () => sleep(PH)));
	await page.evaluate(`[...document.querySelectorAll('.speed button')].find((b) => b.textContent.trim().startsWith('1000'))?.click()`);
	await sleep(300);
	rows.push(await phase("gource", "replay 1000x", () => sleep(PH)));
	rows.push(await phase("gource", "replay rotate 1000x", () => dragLoop(cx, cy, 220, 160)));
	const tr = await page.evaluate(`(() => { const r = document.querySelector('[data-testid="gource-track"]').getBoundingClientRect(); return [r.left, r.top + r.height / 2, r.width]; })()`);
	rows.push(await phase("gource", "scrub drag 1000x", async () => {
		await mouse("mousePressed", tr[0] + tr[2] * 0.5, tr[1]);
		const t0 = Date.now();
		while (Date.now() - t0 < PH) {
			const u = 0.5 + 0.45 * Math.sin((Date.now() - t0) / 500);
			await mouse("mouseMoved", tr[0] + tr[2] * u, tr[1]);
			await sleep(8);
		}
		await mouse("mouseReleased", tr[0] + tr[2] * 0.5, tr[1], { buttons: 0 });
	}));
	return rows;
}

async function emptyPoint() {
	return page.evaluate(`(() => {
		const svg = ${SVG};
		for (let r = 0; r < 400; r += 12) for (let a = 0; a < 6.28; a += 0.5) {
			const x = innerWidth / 2 + Math.cos(a) * r, y = innerHeight / 2 + Math.sin(a) * r;
			const el = document.elementFromPoint(x, y);
			if (el === svg || (el && el.closest('g.hull'))) return [x, y];
		}
		return [innerWidth / 2, innerHeight / 2];
	})()`);
}

// ABLATE_CSS (scratch measurements): a stylesheet injected after each Force/Radial load.
const ablate = () => (process.env.ABLATE_CSS ? page.evaluate(`(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(process.env.ABLATE_CSS)}; document.head.append(s); })()`) : null);
async function svgView(layout) {
	const rows = [];
	const url = `${server.url}/?n=${n}&layout=${layout}${QS}`;
	await page.navigate(url);
	await ablate();
	await page.evaluate(INSTALL);
	rows.push(await phase(layout, "load", () => sleep(PH)));
	await until(`${SVG}?.dataset.settled === '1'`, 150);
	await sleep(300);
	let [x, y] = await emptyPoint();
	rows.push(await phase(layout, "pan", () => dragLoop(x, y, 260, 180)));
	rows.push(await phase(layout, "hover", () => hoverLoop(W / 2, H / 2, 300, 220)));
	rows.push(await phase(layout, "zoom-to-cursor", () => wheelLoop(W * 0.55, H * 0.45)));
	// Zoomed in (the force layout at k≈1; radial at 12x its fit), then pan.
	await page.navigate(url);
	await ablate();
	await until(`${SVG}?.dataset.settled === '1'`, 150);
	await page.evaluate(`(() => {
		const svg = ${SVG};
		const m = /scale\\(([\\d.]+)\\)/.exec(svg.querySelector('g').getAttribute('transform'));
		const k = m ? Number(m[1]) : 1;
		const target = svg.dataset.layout === 'radial' ? Math.min(1, k * 12) : 1;
		const steps = Math.max(0, Math.round(Math.log(target / k) / 0.0022 / 60));
		for (let i = 0; i < steps; i++) svg.dispatchEvent(new WheelEvent('wheel', { deltaY: -60, clientX: innerWidth * 0.55, clientY: innerHeight * 0.45, bubbles: true, cancelable: true }));
	})()`);
	await sleep(1500);
	[x, y] = await emptyPoint();
	rows.push(await phase(layout, "zoomed pan", () => dragLoop(x, y, 260, 180)));
	await page.navigate(url);
	await until(`${SVG}?.dataset.settled === '1'`, 150);
	const hub = await page.evaluate(`(() => { const g = window.__bench.graph(); return [...g.nodes].sort((a, b) => b.degree - a.degree)[0]?.id ?? ''; })()`);
	rows.push(await phase(layout, "click node (ego)", async () => { await page.evaluate(`window.__bench.ego(${JSON.stringify(hub)})`); await sleep(2500); }));
	rows.push(await phase(layout, "ego close", async () => { await page.evaluate(`window.__bench.ego(null)`); await sleep(2000); }));
	// Type chips (manual filter): drop a type, then bring it back.
	await page.navigate(`${server.url}/?n=${n}&layout=${layout}&mode=all${QS}`);
	await ablate();
	await until(`${SVG}?.dataset.settled === '1'`, 150);
	await sleep(500);
	const types = await page.evaluate(`[...new Set(window.__bench.graph().nodes.map((x) => x.type))]`);
	rows.push(await phase(layout, "chip off (task)", async () => { await page.evaluate(`window.__bench.setTypes(${JSON.stringify(types.filter((t) => t !== "task"))})`); await sleep(2500); }));
	rows.push(await phase(layout, "chip on (task)", async () => { await page.evaluate(`window.__bench.setTypes(${JSON.stringify(types)})`); await sleep(2500); }));
	await page.navigate(url);
	await until(`${SVG}?.dataset.settled === '1'`, 150);
	const other = layout === "radial" ? "force" : "radial";
	rows.push(await phase(layout, `switch to ${other} and back`, async () => {
		await page.evaluate(`window.__bench.setLayout(${JSON.stringify(other)})`);
		await sleep(1500);
		await page.evaluate(`window.__bench.setLayout(${JSON.stringify(layout)})`);
		await sleep(1500);
	}));
	return rows;
}

const renderer = await page.evaluate("(() => { const c = document.createElement('canvas').getContext('webgl2'); const d = c && c.getExtension('WEBGL_debug_renderer_info'); return d ? c.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'unknown'; })()");
const cpus = (await import("node:os")).cpus();
console.log(`device ${device}: ${renderer}; ${cpus.length}x ${cpus[0]?.model}; n=${n}`);
const out = { device, renderer, cpu: `${cpus.length}x ${cpus[0]?.model}`, n, at: new Date().toISOString(), passes: {} };
try {
	for (const pass of (process.env.PASSES ?? "metrics,profile").split(",")) {
		profiling = pass === "profile";
		console.log(`--- pass: ${pass}`);
		const rows = [];
		for (let rep = 0; rep < Number(process.env.REPEAT ?? 1); rep++) {
		const views = { gource, radial: () => svgView("radial"), force: () => svgView("force") };
		for (const v of (process.env.VIEWS ?? "gource,radial,force").split(",").map((k) => views[k])) {
			try {
				rows.push(...(await v()));
			} catch (e) {
				console.log(`view failed: ${e.message}`);
				rows.push({ error: String(e.message) });
			}
		}
		}
		out.passes[pass] = rows;
		writeFileSync(path.join(outDir, `${device}.json`), JSON.stringify(out, null, 1));
	}
} finally {
	await page.close();
	server.close();
}
