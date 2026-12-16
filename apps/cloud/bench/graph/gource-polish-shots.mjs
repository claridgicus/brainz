#!/usr/bin/env node
// Stills and clip frames of the Gource polish (entry intro, quiet-day jumps,
// crisp glimmering points, the project centre) from a built bench. WebGL: run
// it on a GPU box, e.g.
//   MREMOTE_GPU=1 MREMOTE_PULL=apps/cloud/bench/graph/shots mremote -- sh -c 'cd apps/cloud && npx vite build --config bench/graph/vite.config.ts && node bench/graph/gource-polish-shots.mjs after'
// Writes bench/graph/shots/<label>/*.png (entry-NNN and replay-NNN are clip frames).
// `node gource-polish-shots.mjs <label> [distDir]`: distDir defaults to bench/graph/dist.
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, serveDir } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const label = process.argv[2] ?? "after";
const dist = process.argv[3] ? path.resolve(process.argv[3]) : path.join(here, "dist");
const out = path.join(here, "shots", label);
mkdirSync(out, { recursive: true });
if (!process.env.CHROME_FLAGS) process.env.CHROME_FLAGS = "--ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --enable-gpu-rasterization";
// A stand-in project favicon (generic: a teal disc with a white chevron).
const ICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#14b8a6"/><path d="M20 40 32 22l12 18" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>`)}`;
const server = await serveDir(dist);
const page = await launch({ width: 1440, height: 900 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const G = `document.querySelector('[data-testid="gource-scene"]')`;
const ready = async () => {
	for (let i = 0; i < 200 && !(await page.evaluate(`${G}?.dataset.loaded === 'true'`)); i++) await sleep(50);
};
const shot = (name) => page.screenshot(path.join(out, `${name}.png`));
/** Frames for a clip: `n` screenshots, `gap` ms apart (plus the capture's own time). */
const frames = async (prefix, n, gap) => {
	for (let i = 0; i < n; i++) {
		await shot(`${prefix}-${String(i).padStart(3, "0")}`);
		if (gap) await sleep(gap);
	}
};
try {
	// 1. The entry: frames from the first paint.
	await page.navigate(`${server.url}/?n=2000&view=gource`);
	await frames("entry", 28, 0);
	await ready();
	await sleep(1500);
	await shot("live-2k");

	// 2. The whole 5k sphere, then a close-up at DPR 2 (crisp discs; the glimmer, twice).
	await page.navigate(`${server.url}/?n=5000&view=gource`);
	await ready();
	await sleep(2500);
	await shot("live-5k");
	await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
	await page.navigate(`${server.url}/?n=5000&view=gource`);
	await ready();
	await sleep(2200);
	for (let i = 0; i < 6; i++) await page.wheel(560, 380, -260);
	await sleep(1800);
	await shot("closeup-dpr2-a");
	await sleep(700);
	await shot("closeup-dpr2-b");
	await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

	// 3. Replay over a bursty history: the quiet days jump ("… N quiet days …").
	await page.navigate(`${server.url}/?n=2000&view=gource&mode=replay&speed=10&bursts=6`);
	await ready();
	await sleep(1800);
	await shot("replay-scrubber");
	await page.evaluate(`document.querySelector('[data-testid="gource-play"]').click()`);
	await frames("replay", 70, 40);
	let note = false;
	for (let i = 0; i < 120 && !note; i++) {
		note = await page.evaluate(`!!document.querySelector('[data-testid="gource-quiet"]')`);
		if (!note) await sleep(50);
	}
	if (note) await shot("replay-quiet-note");

	// 4. The centre: the project's favicon, or the vault name alone (Gource, then Radial).
	await page.navigate(`${server.url}/?n=600&view=gource&icon=${encodeURIComponent(ICON)}`);
	await ready();
	await sleep(2200);
	for (let i = 0; i < 5; i++) await page.wheel(720, 450, -260);
	await sleep(1600);
	await shot("centre-gource-icon");
	// Off axis: zoomed toward a point away from the centre, the name still sits under the disc.
	await page.navigate(`${server.url}/?n=600&view=gource&icon=${encodeURIComponent(ICON)}`);
	await ready();
	await sleep(2200);
	for (let i = 0; i < 5; i++) await page.wheel(830, 370, -260);
	await sleep(1600);
	await shot("centre-gource-icon-offaxis");
	await page.navigate(`${server.url}/?n=600&view=gource`);
	await ready();
	await sleep(2200);
	for (let i = 0; i < 5; i++) await page.wheel(720, 450, -260);
	await sleep(1600);
	await shot("centre-gource-name");
	await page.navigate(`${server.url}/?n=600&layout=radial&mode=all&icon=${encodeURIComponent(ICON)}`);
	await sleep(2500);
	await shot("centre-radial-icon");
	await page.navigate(`${server.url}/?n=600&layout=radial&mode=all`);
	await sleep(2500);
	await shot("centre-radial-name");
	console.log("shots in", out, note ? "(quiet note seen)" : "(no quiet note seen)");
} finally {
	await page.close();
	server.close();
}
