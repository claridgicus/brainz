#!/usr/bin/env node
// Screenshots of the Gource sphere in the bench (WebGL: run on a GPU box):
//   MREMOTE_GPU=1 MREMOTE_PULL=apps/cloud/bench/graph/shots mremote -- sh -c 'cd apps/cloud && npx vite build --config bench/graph/vite.config.ts && node bench/graph/gource-shots.mjs'
// Writes bench/graph/shots/gource-{live,replay,click}.png.
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, serveDir } from "./cdp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "shots");
mkdirSync(out, { recursive: true });
if (!process.env.CHROME_FLAGS) process.env.CHROME_FLAGS = "--ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --enable-gpu-rasterization";
const n = process.argv[2] ?? "5000";
const server = await serveDir(path.join(here, "dist"));
const page = await launch({ width: 1440, height: 900 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ready = async () => {
	for (let i = 0; i < 150 && !(await page.evaluate(`document.querySelector('[data-testid="gource-scene"]')?.dataset.loaded === 'true'`)); i++) await sleep(100);
};
try {
	await page.navigate(`${server.url}/?n=${n}&view=gource`);
	await ready();
	await sleep(2500);
	await page.screenshot(path.join(out, "gource-live.png"));
	await page.navigate(`${server.url}/?n=${n}&view=gource&mode=replay&speed=100`);
	await ready();
	await page.evaluate(`document.querySelector('[data-testid="gource-play"]').click()`);
	await sleep(4500);
	await page.screenshot(path.join(out, "gource-replay.png"));
	await page.navigate(`${server.url}/?n=${n}&view=gource`);
	await ready();
	const id = await page.evaluate(`window.__bench.graph().nodes.find((x) => x.type === "feature" && x.degree > 8)?.id ?? window.__bench.graph().nodes.find((x) => x.type === "feature").id`);
	await page.evaluate(`window.__bench.focus(${JSON.stringify(id)})`);
	await sleep(2500);
	await page.screenshot(path.join(out, "gource-click.png"));
	console.log("shots in", out);
} finally {
	await page.close();
	server.close();
}
