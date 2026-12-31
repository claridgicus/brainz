#!/usr/bin/env node
// Screenshots of the Gource sphere in the bench (WebGL: run on a GPU box):
//   MREMOTE_GPU=1 MREMOTE_PULL=apps/cloud/bench/graph/shots mremote -- sh -c 'cd apps/cloud && npx vite build --config bench/graph/vite.config.ts && node bench/graph/gource-shots.mjs'
// Writes bench/graph/shots/<label>-{live,early,replay,epic,follow,click}.png.
//   node bench/graph/gource-shots.mjs [n=5000] [label=gource] [extra query, e.g. "&shape=product"] [bench dist]
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, serveDir } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const [n = "5000", label = "gource", extra = "", dist = path.join(here, "dist")] = process.argv.slice(2);
const out = path.join(here, "shots");
mkdirSync(out, { recursive: true });
if (!process.env.CHROME_FLAGS) process.env.CHROME_FLAGS = "--ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --enable-gpu-rasterization";
const server = await serveDir(path.resolve(dist));
const page = await launch({ width: 1440, height: 900 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (name) => page.screenshot(path.join(out, `${label}-${name}.png`));
const open = async (query = "") => {
	await page.navigate(`${server.url}/?n=${n}&view=gource${extra}${query}`);
	for (let i = 0; i < 150; i++) {
		const d = await page.evaluate(`(() => { const d = document.querySelector('[data-testid="gource-scene"]')?.dataset; return !!d && d.loaded === 'true' && d.intro !== 'true' && Number(d.frames) > 0; })()`);
		if (d) break;
		await sleep(100);
	}
	await sleep(1500);
};
/** Choose option `index`; false (nothing to shoot) when the vault doesn't have it. */
const pick = async (id, index) => {
	if (!(await page.evaluate(`(document.querySelector('[data-testid="${id}"]')?.options.length ?? 0) > ${index}`))) return false;
	await page.evaluate(`(() => { const s = document.querySelector('[data-testid="${id}"]'); s.value = s.options[${index}].value; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
	await sleep(2000);
	return true;
};
const seek = async (f) => {
	await page.evaluate(`(() => { const t = document.querySelector('[data-testid="gource-track"]'); const r = t.getBoundingClientRect();
		for (const type of ['pointerdown', 'pointerup']) t.dispatchEvent(new PointerEvent(type, { clientX: r.left + r.width * ${f}, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true })); })()`);
	await sleep(2000);
};
try {
	await open();
	await shot("live");
	if (await pick("gource-epic", 1)) await shot("epic");
	await pick("gource-epic", 0);
	if (await pick("gource-follow", 1)) await shot("follow");
	await pick("gource-follow", 0);
	const id = await page.evaluate(`window.__bench.graph().nodes.find((x) => x.type === "feature" && x.degree > 8)?.id ?? window.__bench.graph().nodes.find((x) => x.type === "feature").id`);
	await page.evaluate(`window.__bench.focus(${JSON.stringify(id)})`);
	await sleep(2500);
	await shot("click");
	await open("&mode=replay&speed=100");
	await seek(0.04);
	await shot("early");
	await seek(0.45);
	await shot("replay");
	console.log("shots in", out);
} finally {
	await page.close();
	server.close();
}
