#!/usr/bin/env node
// Screenshot the sphere mocks (WebGL: run on a GPU box, e.g.
//   MREMOTE_GPU=1 MREMOTE_PULL=apps/cloud/.impeccable/mocks/sphere mremote -- node apps/cloud/.impeccable/mocks/sphere/capture.mjs
// ). Writes sphere-<v>.png beside this file.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { launch } from "../../../bench/graph/cdp.mjs";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png" };
/** Serve `dir` on a loopback port; anything missing is a 404. */
async function serve(dir) {
	const server = createServer((req, res) => {
		const file = path.join(dir, decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname));
		if (!file.startsWith(dir) || !existsSync(file)) return void res.writeHead(404).end();
		res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
		res.end(readFileSync(file));
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "../../../../.."); // the repo root (three comes from node_modules)
if (!process.env.CHROME_FLAGS) process.env.CHROME_FLAGS = "--ignore-gpu-blocklist --use-angle=vulkan --enable-features=Vulkan --enable-gpu-rasterization";
const server = await serve(appDir);
const page = await launch({ width: 1440, height: 900 });
try {
	console.log("renderer:", await page.evaluate("(() => { const c = document.createElement('canvas').getContext('webgl'); const d = c && c.getExtension('WEBGL_debug_renderer_info'); return d ? c.getParameter(d.UNMASKED_RENDERER_WEBGL) : String(!!c); })()"));
	for (const v of (process.argv[2] ?? "a,b,c").split(",")) {
		await page.navigate(`${server.url}/apps/cloud/.impeccable/mocks/sphere/sphere.html?v=${v}`);
		for (let i = 0; i < 100 && !(await page.evaluate("document.body.dataset.ready === '1'")); i++) await new Promise((r) => setTimeout(r, 100));
		await new Promise((r) => setTimeout(r, 600));
		await page.screenshot(path.join(here, `sphere-${v}.png`));
		console.log("captured", v);
	}
} finally {
	await page.close();
	server.close();
}
