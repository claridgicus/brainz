#!/usr/bin/env node
/**
 * Post-build sanity check for the marketing site (run `npm run build` first):
 *   1. every prerendered page links to the app's signup + login URLs;
 *   2. no external http(s) ASSET references anywhere in the build —
 *      scripts, stylesheets, images, fonts, iframes must all be self-hosted.
 *      (Anchor hrefs to the app / GitHub are expected and allowed.)
 *   3. SEO head is complete on every prerendered page (canonical, OG tags,
 *      og:image, large twitter card, JSON-LD), the social-card PNGs exist at
 *      their expected dimensions, and sitemap.xml covers exactly the
 *      prerendered pages.
 *   4. /changelog renders src/lib/changelog.json (mchangelog's json shape),
 *      the Atom feed has one entry per day, nav + footer link it everywhere.
 *   5. the MCP Registry auth record ships as the bare record, typed text/plain.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_TOOLS } from "@brainz/contracts";

const buildDir = fileURLToPath(new URL("../build", import.meta.url));

function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walk(p));
		else out.push(p);
	}
	return out;
}

let files;
try {
	files = walk(buildDir);
} catch {
	console.error(`check-build: ${buildDir} not found — run \`npm run build\` first.`);
	process.exit(1);
}

const htmlFiles = files.filter((f) => extname(f) === ".html");
const cssFiles = files.filter((f) => extname(f) === ".css");
const errors = [];

if (htmlFiles.length === 0) errors.push("no HTML files found in build/");

// --- 1. CTA links present on the prerendered pages -------------------------
const SIGNUP = "https://brainz.brownmatter.ai/signup";
const LOGIN = "https://brainz.brownmatter.ai/login";
for (const page of ["index.html", "docs.html"]) {
	const file = htmlFiles.find((f) => f.endsWith(`/${page}`) || f.endsWith(`\\${page}`));
	if (!file) {
		errors.push(`expected prerendered page missing: ${page}`);
		continue;
	}
	const html = readFileSync(file, "utf8");
	if (!html.includes(SIGNUP)) errors.push(`${page}: missing signup URL ${SIGNUP}`);
	if (!html.includes(LOGIN)) errors.push(`${page}: missing login URL ${LOGIN}`);
	// Brand model: Brownmatter is the company, Brainz the product. The footer
	// (rendered on every page) must carry the attribution line, and the retired
	// brain.* host must never appear.
	if (!html.includes("Brainz is a Brownmatter product")) {
		errors.push(`${page}: missing the "Brainz is a Brownmatter product" footer line`);
	}
	if (/https?:\/\/brain\.brownmatter\.ai/.test(html)) {
		errors.push(`${page}: references the retired brain.brownmatter.ai host`);
	}
}

// --- 1b. agent-driven signup is visible ------------------------------------
// Landing page carries the self-provisioning feature card; docs carry the
// agent-signup section (anchor target of the landing-page link). The retired
// Wave G copy (signup returning a loginUrl) must never resurface: signup
// returns { apiKey, vaultSlug, expiresAt, claimEmailSent } — no URL of any
// kind; the claim approval link is only ever EMAILED to the human.
{
	const index = htmlFiles.find((f) => f.endsWith("/index.html") || f.endsWith("\\index.html"));
	const docs = htmlFiles.find((f) => f.endsWith("/docs.html") || f.endsWith("\\docs.html"));
	if (index) {
		const html = readFileSync(index, "utf8");
		if (!html.includes("No signup form required")) {
			errors.push("index.html: missing the agent self-provisioning feature card");
		}
		if (!/tools\/call signup/.test(html)) {
			errors.push("index.html: missing the signup tool transcript snippet");
		}
	}
	if (docs) {
		const html = readFileSync(docs, "utf8");
		if (!html.includes('id="agent-signup"')) {
			errors.push("docs.html: missing the #agent-signup section");
		}
	}
	for (const [file, name] of [[index, "index.html"], [docs, "docs.html"]]) {
		if (!file) continue;
		const html = readFileSync(file, "utf8");
		if (html.includes("loginUrl")) {
			errors.push(`${name}: mentions "loginUrl" — retired Wave G copy; signup returns no URL of any kind`);
		}
	}
}

// --- 1c. onboarding, the task queue, and teams are documented ----------------
// Docs carry the "Onboard your product" section, list every tool of the MCP
// registry with its exact title and description, and document vault membership.
{
	const docs = htmlFiles.find((f) => f.endsWith("/docs.html") || f.endsWith("\\docs.html"));
	if (docs) {
		const html = readFileSync(docs, "utf8");
		if (!html.includes('id="onboard"')) {
			errors.push("docs.html: missing the #onboard section");
		}
		const text = html
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&quot;", '"')
			.replaceAll("&#39;", "'")
			.replaceAll("&amp;", "&");
		for (const tool of MCP_TOOLS) {
			if (!text.includes(`>${tool.name}</code>`) || !text.includes(`>${tool.title}</div>`) || !text.includes(tool.description)) {
				errors.push(`docs.html: the tools table doesn't show ${tool.name} as the MCP registry has it`);
			}
		}
		if (!html.includes("The MCP tools")) {
			errors.push("docs.html: tools section heading should say The MCP tools");
		}
		if (!html.includes('id="teams"')) {
			errors.push("docs.html: missing the #teams (vault membership) section");
		}
	}
}

// --- 1d. legal + support pages ----------------------------------------------
// Connector directories (Anthropic, OpenAI) require public privacy, terms and
// support URLs; the footer on every page links all three, and each page names
// the operator and the support contact.
for (const page of ["privacy.html", "terms.html", "support.html"]) {
	const file = htmlFiles.find((f) => f.endsWith(`/${page}`) || f.endsWith(`\\${page}`));
	if (!file) {
		errors.push(`expected prerendered page missing: ${page}`);
		continue;
	}
	const html = readFileSync(file, "utf8");
	if (!html.includes("support@brownmatter.ai")) errors.push(`${page}: missing support@brownmatter.ai`);
	if (page !== "support.html" && !html.includes("Plutocracy Pty Ltd")) {
		errors.push(`${page}: missing the operator name (Plutocracy Pty Ltd)`);
	}
}
for (const file of htmlFiles.filter((f) => !f.endsWith("404.html"))) {
	const html = readFileSync(file, "utf8");
	for (const href of ['href="/privacy"', 'href="/terms"', 'href="/support"']) {
		if (!html.includes(href)) errors.push(`${file.slice(buildDir.length + 1)}: footer missing ${href}`);
	}
}

// --- 1e. changelog -----------------------------------------------------------
// /changelog renders src/lib/changelog.json, which the merge orchestrator's
// `mchangelog` (format: json) rewrites after every landing: check the data
// keeps mchangelog's shape, the page renders every day with an item, the nav
// and footer link the page everywhere, and the Atom feed carries one entry per day.
{
	const GROUP_KEYS = ["added", "fixed", "improved", "changed"];
	const dataFile = fileURLToPath(new URL("../src/lib/changelog.json", import.meta.url));
	let data;
	try {
		data = JSON.parse(readFileSync(dataFile, "utf8"));
	} catch (e) {
		errors.push(`src/lib/changelog.json: unreadable (${e.message})`);
	}
	const days = [];
	if (data) {
		if (typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.days)) {
			errors.push("src/lib/changelog.json: must be an object with a `days` array (mchangelog format: json)");
		} else {
			if (typeof data.mchangelog !== "string" || !/^[0-9a-f]{7,40}$/.test(data.mchangelog)) {
				errors.push("src/lib/changelog.json: `mchangelog` must be the sha marker of the last commit read");
			}
			data.days.forEach((day, i) => {
				const where = `src/lib/changelog.json days[${i}]`;
				if (!/^\d{4}-\d{2}-\d{2}$/.test(day?.date ?? "")) errors.push(`${where}: date must be YYYY-MM-DD`);
				let n = 0;
				for (const key of GROUP_KEYS) {
					const items = day?.[key] ?? [];
					if (!Array.isArray(items)) {
						errors.push(`${where}.${key}: must be an array`);
						continue;
					}
					for (const it of items) {
						n++;
						if (typeof it?.text !== "string" || !it.text) errors.push(`${where}.${key}: item without text`);
						if (!(it?.pr === null || Number.isInteger(it?.pr))) errors.push(`${where}.${key}: pr must be a number or null`);
						if (typeof it?.breaking !== "boolean") errors.push(`${where}.${key}: breaking must be a boolean`);
						if (typeof it?.sha !== "string" || !/^[0-9a-f]{7,40}$/.test(it.sha)) errors.push(`${where}.${key}: sha must be a commit hash`);
					}
				}
				if (n > 0) days.push(day);
			});
			if (days.length === 0) errors.push("src/lib/changelog.json: no entries; the page would be empty");
		}
	}

	const page = htmlFiles.find((f) => f.endsWith("/changelog.html") || f.endsWith("\\changelog.html"));
	if (!page) {
		errors.push("expected prerendered page missing: changelog.html");
	} else {
		const html = readFileSync(page, "utf8");
		for (const day of days) {
			if (!html.includes(`<time datetime="${day.date}"`)) errors.push(`changelog.html: missing the ${day.date} section`);
		}
		const prs = days.flatMap((d) => GROUP_KEYS.flatMap((k) => d[k] ?? [])).filter((it) => it.pr);
		for (const it of prs) {
			if (!html.includes(`/pull/${it.pr}"`)) errors.push(`changelog.html: missing the link to PR #${it.pr}`);
		}
		if (!html.includes('type="application/atom+xml"')) errors.push("changelog.html: missing the Atom feed <link rel=alternate>");
	}

	try {
		const xml = readFileSync(join(buildDir, "changelog.xml"), "utf8");
		if (!xml.includes('<feed xmlns="http://www.w3.org/2005/Atom">')) errors.push("changelog.xml: not an Atom feed");
		const entries = (xml.match(/<entry>/g) ?? []).length;
		// A date listed twice is one day (changelogDays merges it): one entry per date.
		const dates = new Set(days.map((d) => d.date)).size;
		if (entries !== dates) errors.push(`changelog.xml: ${entries} entries, expected ${dates} (one per day)`);
		for (const u of xml.match(/<updated>[^<]*<\/updated>/g) ?? []) {
			if (!/^<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/updated>$/.test(u)) errors.push(`changelog.xml: bad ${u}`);
		}
	} catch {
		errors.push("changelog.xml: missing from build/");
	}

	for (const file of htmlFiles.filter((f) => !f.endsWith("404.html"))) {
		const html = readFileSync(file, "utf8");
		const links = (html.match(/href="\/changelog"/g) ?? []).length;
		if (links < 2) errors.push(`${file.slice(buildDir.length + 1)}: nav and footer must both link /changelog (found ${links})`);
	}
}

// --- 1f. build version ---------------------------------------------------------
// build/version.json names the commit the site was built from; the deploy smoke
// check (apps/cloud/scripts/smoke-prod.mjs --marketing-sha) requires it.
try {
	const v = JSON.parse(readFileSync(join(buildDir, "version.json"), "utf8"));
	if (!(v.sha === null || /^[0-9a-f]{40}$/.test(v.sha))) errors.push("version.json: sha must be a full commit hash or null");
} catch (e) {
	errors.push(`version.json: missing or unreadable (${e.message}); npm run build writes it`);
}

// --- 1g. MCP Registry auth record -----------------------------------------------
// The registry reads /.well-known/mcp-registry-auth to verify that we own the
// ai.brownmatter/* namespace. The file must be the bare record (public key
// only), and _headers must type it, since it has no extension.
{
	const RECORD_PATH = "/.well-known/mcp-registry-auth";
	try {
		const record = readFileSync(join(buildDir, RECORD_PATH), "utf8");
		const key = record.match(/^v=MCPv1; k=ed25519; p=([A-Za-z0-9+/]{43}=)$/)?.[1];
		if (!key) errors.push(`${RECORD_PATH}: must be exactly "v=MCPv1; k=ed25519; p=<base64 32-byte public key>"`);
	} catch {
		errors.push(`${RECORD_PATH}: missing from build/`);
	}
	try {
		const headers = readFileSync(join(buildDir, "_headers"), "utf8");
		if (!headers.includes(`${RECORD_PATH}\n  Content-Type: text/plain`)) {
			errors.push(`_headers: must serve ${RECORD_PATH} as text/plain`);
		}
	} catch {
		errors.push("_headers: missing from build/");
	}
}

// --- 2. no external assets --------------------------------------------------
// HTML: any resource-loading tag whose src/href/srcset points off-origin.
const RESOURCE_TAG =
	/<(script|link|img|source|video|audio|iframe|embed|object)\b[^>]*>/gis;
const EXTERNAL_URL = /(?:src|href|srcset|data)\s*=\s*["'](?:https?:)?\/\//i;
// <link> rels that are pure metadata — the browser never fetches them.
const NON_FETCHING_LINK = /<link\b[^>]*rel\s*=\s*["'](?:canonical|alternate|me|license)["']/i;
for (const file of htmlFiles) {
	const html = readFileSync(file, "utf8");
	for (const [tag] of html.matchAll(RESOURCE_TAG)) {
		if (NON_FETCHING_LINK.test(tag)) continue;
		if (EXTERNAL_URL.test(tag)) {
			errors.push(`${file.slice(buildDir.length + 1)}: external asset reference: ${tag.slice(0, 120)}`);
		}
	}
}

// CSS: url(...) and @import pointing at http(s).
for (const file of cssFiles) {
	const css = readFileSync(file, "utf8");
	if (/url\(\s*["']?(?:https?:)?\/\//i.test(css) || /@import\s+["'(]*\s*(?:https?:)?\/\//i.test(css)) {
		errors.push(`${file.slice(buildDir.length + 1)}: external URL in CSS`);
	}
}

// --- 3. SEO head on every prerendered page ----------------------------------
// 404.html is the client-rendered fallback shell — its head is empty by design.
const SITE_URL = "https://brownmatter.ai";
const OG_IMAGE = `${SITE_URL}/og.png`;
const prerendered = htmlFiles.filter((f) => !f.endsWith("404.html"));
for (const file of prerendered) {
	const name = file.slice(buildDir.length + 1);
	const html = readFileSync(file, "utf8");
	const required = [
		['<link rel="canonical"', "canonical link"],
		['property="og:title"', "og:title"],
		['property="og:description"', "og:description"],
		[`property="og:image" content="${OG_IMAGE}"`, `og:image pointing at ${OG_IMAGE}`],
		['name="twitter:card" content="summary_large_image"', "twitter:card summary_large_image"],
		['<script type="application/ld+json">', "JSON-LD structured data"],
		['<meta name="description"', "meta description"],
	];
	for (const [needle, label] of required) {
		if (!html.includes(needle)) errors.push(`${name}: missing ${label}`);
	}
	// Every canonical/og:url must be a SITE_URL page, never a *.pages.dev or localhost.
	const canonical = html.match(/<link rel="canonical" href="([^"]*)"/)?.[1];
	if (canonical && !canonical.startsWith(SITE_URL)) {
		errors.push(`${name}: canonical points off-site: ${canonical}`);
	}
}

// --- 4. social-card PNGs exist at the expected dimensions --------------------
function pngSize(path) {
	const buf = readFileSync(path);
	return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
for (const [file, width, height] of [
	["og.png", 1200, 630],
	["apple-touch-icon.png", 180, 180],
]) {
	try {
		const got = pngSize(join(buildDir, file));
		if (got.width !== width || got.height !== height) {
			errors.push(`${file}: is ${got.width}×${got.height}, expected ${width}×${height}`);
		}
	} catch {
		errors.push(`${file}: missing from build/ — run \`node scripts/generate-og.mjs\` and commit`);
	}
}

// --- 5. sitemap.xml covers exactly the prerendered pages ---------------------
{
	const expected = prerendered
		.map((f) => {
			const rel = f.slice(buildDir.length + 1).replaceAll("\\", "/");
			if (rel === "index.html") return `${SITE_URL}/`;
			return `${SITE_URL}/${rel.replace(/\/index\.html$/, "").replace(/\.html$/, "")}`;
		})
		.sort();
	let inSitemap = [];
	try {
		const xml = readFileSync(join(buildDir, "sitemap.xml"), "utf8");
		inSitemap = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]).sort();
	} catch {
		errors.push("sitemap.xml: missing from build/ — `npm run build` generates it");
	}
	if (inSitemap.length > 0 && JSON.stringify(inSitemap) !== JSON.stringify(expected)) {
		errors.push(
			`sitemap.xml out of sync — has [${inSitemap.join(", ")}], pages are [${expected.join(", ")}]`,
		);
	}
	try {
		const robots = readFileSync(join(buildDir, "robots.txt"), "utf8");
		if (!robots.includes(`Sitemap: ${SITE_URL}/sitemap.xml`)) {
			errors.push("robots.txt: missing the Sitemap directive");
		}
	} catch {
		errors.push("robots.txt: missing from build/");
	}
}

if (errors.length > 0) {
	console.error(`check-build: FAILED (${errors.length} problem${errors.length === 1 ? "" : "s"})`);
	for (const e of errors) console.error(`  - ${e}`);
	process.exit(1);
}

console.log(
	`check-build: OK — ${htmlFiles.length} HTML files, CTA links present, no external asset references, SEO head + social cards + sitemap verified.`,
);
