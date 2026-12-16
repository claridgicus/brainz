// Gource sphere mocks (decision-gource-sphere). ?v=a|b|c
//  a · TYPE SHELLS, dense:   core = vault + domains, middle = epics/features/specs/decisions, outer = tasks + leaves
//  b · HOP SHELLS, sparse:   shell n = hop distance from the vault (as Radial); domains are longitude "segments"
//  c · CLICK / EGO on a:     sphere turned to face a feature, its links lit as arcs, outer shell faded (flown in one level)
import * as THREE from "three";

const V = new URLSearchParams(location.search).get("v") ?? "a";
let seed = 11;
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const pick = (a) => a[Math.floor(rnd() * a.length)];

// ---------- synthetic vault shaped like Brainz's own (labelled synthetic) ----------
const DOMAINS = ["Knowledge graph", "Tasks & orchestration", "Graph workspace", "Cloud platform", "MCP server", "Auth & accounts", "Dreaming", "Marketing site", "Search & embeddings", "Distribution", "Brand & identity", "Board", "Burndown", "Local CLI"];
const FEATS = ["Radial layout", "Task feed", "Epics", "View prefs", "Dream sweep", "Remote MCP", "Feature tree", "Last access", "Create guard", "Changelog", "Lane badges", "Hybrid search", "Better Auth", "Cowork plugin", "Viewport culling", "Node focus", "Burndown chart", "Durable Objects", "Share pages", "Onboarding", "Gource sphere", "Git datamodel"];
const MID = ["feature", "feature", "spec", "decision", "epic"];
const LEAF = ["task", "task", "task", "task", "task", "constraint", "story", "pattern", "glossary", "workflow"];
const COL = { domain: "#78a6ff", feature: "#4fd39a", spec: "#3fd0bd", decision: "#f2c14e", epic: "#ff8aa0", task: "#e0a43a", constraint: "#f2787d", story: "#b5d94a", pattern: "#45c8e6", glossary: "#f08cbf", workflow: "#f5965a", concept: "#a594f9" };
const nodes = [];
const edges = [];
let fi = 0;
DOMAINS.forEach((title, di) => {
	const d = { id: "d" + di, title, type: "domain", hop: 1, dom: di, parent: null };
	nodes.push(d);
	const nm = 3 + Math.floor(rnd() * 7);
	for (let m = 0; m < nm; m++) {
		const type = pick(MID);
		const mid = { id: `m${di}-${m}`, title: type === "feature" || type === "epic" ? FEATS[fi++ % FEATS.length] : type === "spec" ? `Spec ${di}.${m}` : `Decision ${di}.${m}`, type, hop: 2, dom: di, parent: d.id };
		nodes.push(mid);
		edges.push([mid.id, d.id, true]);
		const nl = 6 + Math.floor(rnd() * 26);
		for (let l = 0; l < nl; l++) {
			const lt = pick(LEAF);
			const deep = rnd() < 0.25;
			const leaf = { id: `l${di}-${m}-${l}`, title: `${lt[0].toUpperCase()}${lt.slice(1)} ${di}.${m}.${l}`, type: lt, hop: deep ? 4 : 3, dom: di, parent: mid.id };
			nodes.push(leaf);
			edges.push([leaf.id, mid.id, true]);
		}
	}
});
const byId = new Map(nodes.map((n) => [n.id, n]));
// cross links (realizes / governs / references) — mostly within a domain, some across
for (let k = 0; k < nodes.length * 0.35; k++) {
	const a = pick(nodes), b = rnd() < 0.8 ? pick(nodes.filter((x) => x.dom === a.dom)) : pick(nodes);
	if (a !== b) edges.push([a.id, b.id, false]);
}

// ---------- shells ----------
const R = { core: 1.0, mid: 2.15, outer: 3.3, h4: 4.2 };
const shellOf = (n) => {
	if (V === "b") return n.hop === 1 ? R.core : n.hop === 2 ? R.mid : n.hop === 3 ? R.outer : R.h4;
	if (n.type === "domain") return R.core;
	if (["epic", "feature", "spec", "decision"].includes(n.type)) return R.mid;
	return R.outer;
};
// Domain directions: a Fibonacci sphere (a) or longitude segments (b).
const D = DOMAINS.length;
const domDir = DOMAINS.map((_, i) => {
	if (V === "b") {
		const lon = (i / D) * Math.PI * 2;
		return new THREE.Vector3(Math.cos(lon), 0, Math.sin(lon));
	}
	const y = 1 - (2 * (i + 0.5)) / D, r = Math.sqrt(1 - y * y), th = i * Math.PI * (3 - Math.sqrt(5));
	return new THREE.Vector3(Math.cos(th) * r, y, Math.sin(th) * r);
});
const domSize = DOMAINS.map((_, i) => nodes.filter((n) => n.dom === i).length);
const tmp = new THREE.Vector3();
for (const n of nodes) {
	const c = domDir[n.dom];
	const r = shellOf(n);
	if (n.type === "domain") {
		n.pos = c.clone().multiplyScalar(r);
		continue;
	}
	// scatter around the domain's direction: a cap whose size grows with the domain (a) or a lon band (b)
	let dir;
	if (V === "b") {
		const lon = Math.atan2(c.z, c.x) + (rnd() - 0.5) * ((Math.PI * 2) / D) * 0.86;
		const lat = (rnd() - 0.5) * Math.PI * 0.82;
		dir = new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
	} else {
		const cap = 0.22 + 0.5 * Math.sqrt(domSize[n.dom] / 220);
		const u = new THREE.Vector3().crossVectors(c, Math.abs(c.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
		const w = new THREE.Vector3().crossVectors(c, u);
		const a = rnd() * Math.PI * 2, rr = Math.sqrt(rnd()) * cap * (n.type === "domain" ? 0 : 1);
		dir = c.clone().add(u.multiplyScalar(Math.cos(a) * rr)).add(w.multiplyScalar(Math.sin(a) * rr)).normalize();
	}
	n.pos = dir.multiplyScalar(r * (1 + (rnd() - 0.5) * 0.04));
}

// ---------- page ----------
const SEL = "m6-0"; // a feature in "Dreaming"
const selNode = byId.get(SEL);
const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="20" height="20"><path fill="#F58EA8" d="M32 20A13 13 0 0 1 54 13A13 13 0 0 1 76 20A12 12 0 0 1 91 33A10.2 10.2 0 0 0 76 46A6.1 6.1 0 0 0 76 58A7.7 7.7 0 0 0 88 67A14 14 0 0 1 68 86A13 13 0 0 1 44 88A13 13 0 0 1 22 80A13 13 0 0 1 10 60A12 12 0 0 1 12 38A15 15 0 0 1 32 20Z"/><g fill="none" stroke="#C24D6F" stroke-width="7" stroke-linecap="round"><path d="M55 14C50 24 57 32 49 44"/><path d="M22 42C33 35 31 52 42 47"/><path d="M33 69C44 62 42 77 55 71"/></g><circle fill="#A4C93F" cx="92" cy="48" r="3.4"/><circle fill="#A4C93F" cx="96" cy="59" r="2.4"/></svg>`;
const panel = V === "c";
const W = panel ? 1440 - 380 : 1440, H = 900 - 52 - 49;
const counts = { concepts: nodes.length, open: nodes.filter((n) => n.type === "task").length - 214, lanes: 6 };
document.getElementById("root").innerHTML = `<section class="frame">
 <div class="bar"><span class="tile">${MARK}</span><span class="word">Brainz</span><span class="crumb">Brainz</span><nav class="tabs"><span class="on">Graph</span><span>Board</span><span>Features</span><span>Burndown</span><span>Settings</span></nav><span class="right"><span>Support</span><span>◐ Dark</span><b>Sign out</b></span></div>
 <div class="tool"><span class="search">Search concepts…</span><span class="seg"><span class="on">Gource</span><span>Radial</span><span>Force</span></span>
  ${["domain", "feature", "task", "decision", "spec"].map((t) => `<span class="chip"><i style="background:${COL[t]}"></i>${t[0].toUpperCase() + t.slice(1)}</span>`).join("")}<span class="sp"></span><span class="btn">+ New concept</span></div>
 <div class="work"><div class="scene" id="scene"><canvas id="gl"></canvas><div class="labels" id="labels"></div>
  <div class="hud clock"><b>${V === "c" ? "Live" : "Thu 11 Dec"}</b><span>${V === "c" ? "2026-12-15 19:58" : "2026-12-11 14:22 · replay 100× (4.2 d/s)"}</span>
   <div style="display:flex;gap:6px;margin-top:14px"><span class="seg"><span class="${V === "c" ? "on live" : "live"}"><i></i>Live</span><span class="${V === "c" ? "" : "on"}">Replay</span></span><span class="chip">Follow: none ▾</span></div></div>
  <div class="shellkey">${V === "b" ? "<b>shell 1</b> domains<br><b>shell 2</b> 2 hops<br><b>shell 3</b> 3 hops<br><b>shell 4</b> 4+ hops" : "<b>core</b> vault + domains<br><b>middle</b> epics · features · specs · decisions<br><b>outer</b> tasks + leaves"}</div>
  <div class="hud counters"><div><b>${counts.concepts}</b>concepts</div><div><b>${counts.open}</b>open tasks</div><div class="lv"><b>${counts.lanes}</b>live lanes</div></div>
  <div class="navhint">drag rotate · right-drag pan · scroll fly in</div>
  <div class="depth">${(V === "b" ? ["Shell 4", "Shell 3", "Shell 2", "Shell 1"] : ["Outer", "Middle", "Core"]).map((s, i) => `<span class="${(V === "c" ? i === 1 : i === 0) ? "on" : ""}">${s}</span>`).join("")}</div>
  ${V === "c" ? "" : `<div class="transport"><span class="tbtn">❚❚</span><span class="speed"><span>1×</span><span>10×</span><span class="on">100×</span><span>1000×</span></span><div class="track"><canvas id="trk"></canvas><div class="tlabels"><span>12 Nov</span><span>21 Nov</span><span>30 Nov</span><span>9 Dec</span><span>15 Dec</span></div></div><span class="share">Share range</span><span class="share">Export video</span></div>`}
 </div>
 ${panel ? `<aside class="side"><span class="badge"><i style="background:${COL[selNode.type]}"></i>${selNode.type}</span><span class="lane"><i></i>herdr:gource</span><h2>${selNode.title}</h2><p>Its links light up as arcs across the shells: up to its domain in the core, out to its tasks on the outer shell, across to related features.</p><h4>Path to the vault</h4><div class="hist"><div><span>core</span>${DOMAINS[selNode.dom]}</div><div><span>middle</span>${selNode.title}</div></div><h4>Links (${edges.filter((e) => e[0] === SEL || e[1] === SEL).length})</h4><div class="hist"><div><span>part of</span>${DOMAINS[selNode.dom]}</div><div><span>realized by</span>Tasks × ${edges.filter((e) => e[1] === SEL && e[2]).length}</div><div><span>references</span>cross links</div></div></aside>` : ""}
 </div></section>`;

// ---------- three ----------
const canvas = document.getElementById("gl");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(2);
renderer.setSize(W, H, false);
canvas.style.width = W + "px";
canvas.style.height = H + "px";
renderer.setClearColor(0x070707);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, W / H, 0.1, 100);
const group = new THREE.Group();
scene.add(group);

// Face the selection (c) or a pleasant tilt (a, b).
const camDist = V === "c" ? 7.6 : V === "b" ? 12.4 : 11.6;
if (V === "c") {
	const target = selNode.pos.clone().normalize();
	const q = new THREE.Quaternion().setFromUnitVectors(target, new THREE.Vector3(0, 0, 1));
	group.quaternion.copy(q);
	group.rotateOnWorldAxis(new THREE.Vector3(1, 0, 0), -0.12);
	group.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), 0.18);
} else {
	group.rotation.set(0.38, V === "b" ? 0.4 : -0.5, 0.06);
}
camera.position.set(V === "c" ? 0.9 : 0, V === "c" ? 0.25 : 0.2, camDist);
camera.lookAt(V === "c" ? 0.9 : 0, V === "c" ? 0.15 : 0, 0);

// glow sprite
const spriteTex = (() => {
	const c = document.createElement("canvas");
	c.width = c.height = 64;
	const g = c.getContext("2d");
	const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
	gr.addColorStop(0, "rgba(255,255,255,1)");
	gr.addColorStop(0.18, "rgba(255,255,255,0.9)");
	gr.addColorStop(0.32, "rgba(255,255,255,0.28)");
	gr.addColorStop(1, "rgba(255,255,255,0)");
	g.fillStyle = gr;
	g.fillRect(0, 0, 64, 64);
	return new THREE.CanvasTexture(c);
})();

const neighbours = new Set();
for (const [a, b] of edges) {
	if (a === SEL) neighbours.add(b);
	if (b === SEL) neighbours.add(a);
}
const lit = (n) => V !== "c" || n.id === SEL || neighbours.has(n.id);
const outerFade = V === "c" ? 0.12 : 1;

// shell guides: faint wire spheres
const shells = V === "b" ? [R.core, R.mid, R.outer, R.h4] : [R.core, R.mid, R.outer];
shells.forEach((r, i) => {
	const geo = new THREE.SphereGeometry(r, 48, 24);
	const wire = new THREE.LineSegments(new THREE.WireframeGeometry(geo), new THREE.LineBasicMaterial({ color: 0x2b2a28, transparent: true, opacity: (V === "a" ? 0.14 : 0.22) * (V === "c" && i === shells.length - 1 ? 0.35 : 1), depthWrite: false }));
	group.add(wire);
	const haze = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x0f0f0e, transparent: true, opacity: 0.05, side: THREE.BackSide, depthWrite: false }));
	group.add(haze);
});

// edges: tree edges per colour, additive; cross links fainter
function addLines(list, color, opacity) {
	const pos = new Float32Array(list.length * 6);
	list.forEach(([a, b], i) => {
		const p = byId.get(a).pos, q = byId.get(b).pos;
		pos.set([p.x, p.y, p.z, q.x, q.y, q.z], i * 6);
	});
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
	group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false })));
}
const tree = edges.filter((e) => e[2]);
const byType = new Map();
for (const e of tree) {
	const t = byId.get(e[0]).type;
	if (!byType.has(t)) byType.set(t, []);
	byType.get(t).push(e);
}
for (const [t, list] of byType) addLines(list, COL[t], (V === "a" ? 0.2 : V === "b" ? 0.1 : 0.05) * (t === "task" && V === "c" ? outerFade * 3 : 1));
if (V !== "c") addLines(edges.filter((e) => !e[2]).slice(0, V === "a" ? 140 : 60), 0x6a6863, 0.07);
// vault spokes
{
	const pos = [];
	for (const n of nodes.filter((x) => x.type === "domain")) pos.push(0, 0, 0, n.pos.x, n.pos.y, n.pos.z);
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xe2457a, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false })));
}

// ego arcs (c): bright curves from the selection to each neighbour, lifted between the shells
if (V === "c") {
	for (const id of neighbours) {
		const a = selNode.pos, b = byId.get(id).pos;
		const mid = a.clone().add(b).multiplyScalar(0.5);
		const lift = mid.clone().normalize().multiplyScalar(Math.max(a.length(), b.length()) * 1.08 + a.distanceTo(b) * 0.18);
		const curve = new THREE.QuadraticBezierCurve3(a, lift, b);
		const g = new THREE.BufferGeometry().setFromPoints(curve.getPoints(40));
		const tree = edges.some((e) => e[2] && ((e[0] === SEL && e[1] === id) || (e[1] === SEL && e[0] === id)));
		group.add(new THREE.Line(g, new THREE.LineBasicMaterial({ color: tree ? 0xf27aa3 : 0xa594f9, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false })));
	}
}

// nodes: one Points cloud (instanced points), per-vertex colour and size
{
	const pos = [], col = [], size = [];
	const c = new THREE.Color();
	for (const n of nodes) {
		pos.push(n.pos.x, n.pos.y, n.pos.z);
		const on = lit(n);
		const fade = V === "c" && !on ? (shellOf(n) === R.outer ? 0.06 : 0.22) : 1;
		c.set(COL[n.type] ?? COL.concept).multiplyScalar(fade);
		col.push(c.r, c.g, c.b);
		const s = n.type === "domain" ? 1.25 : shellOf(n) === R.mid || n.hop === 2 ? 0.62 : 0.32;
		size.push(n.id === SEL ? 1.6 : on && V === "c" ? s * 1.5 : s);
	}
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
	g.setAttribute("size", new THREE.Float32BufferAttribute(size, 1));
	const mat = new THREE.ShaderMaterial({
		uniforms: { tex: { value: spriteTex }, scale: { value: H * 0.9 } },
		vertexShader: `attribute float size; varying vec3 vColor; uniform float scale;
			void main() { vColor = color; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = size * scale * 0.06 / -mv.z * 6.0; gl_Position = projectionMatrix * mv; }`,
		fragmentShader: `uniform sampler2D tex; varying vec3 vColor; void main() { vec4 t = texture2D(tex, gl_PointCoord); gl_FragColor = vec4(vColor * t.rgb, t.a); }`,
		vertexColors: true,
		transparent: true,
		depthWrite: false,
		blending: THREE.AdditiveBlending,
	});
	group.add(new THREE.Points(g, mat));
}

// the vault at the centre: the mark on its ink tile, as a sprite
const vaultTex = await new Promise((res) => {
	const img = new Image();
	img.onload = () => {
		const c = document.createElement("canvas");
		c.width = c.height = 128;
		const g = c.getContext("2d");
		const gl = g.createRadialGradient(64, 64, 0, 64, 64, 64);
		gl.addColorStop(0, "rgba(226,69,122,0.55)");
		gl.addColorStop(1, "rgba(226,69,122,0)");
		g.fillStyle = gl;
		g.fillRect(0, 0, 128, 128);
		g.fillStyle = "#111";
		g.fillRect(40, 40, 48, 48);
		g.strokeStyle = "#e2457a";
		g.lineWidth = 2;
		g.strokeRect(41, 41, 46, 46);
		g.drawImage(img, 47, 47, 34, 34);
		res(new THREE.CanvasTexture(c));
	};
	img.src = "data:image/svg+xml;utf8," + encodeURIComponent(MARK);
});
const vault = new THREE.Sprite(new THREE.SpriteMaterial({ map: vaultTex, depthTest: false, transparent: true }));
vault.scale.set(0.9, 0.9, 0.9);
group.add(vault);

renderer.render(scene, camera);

// ---------- HTML labels + actors projected onto the canvas ----------
const labels = document.getElementById("labels");
const proj = (p) => {
	const v = p.clone().applyMatrix4(group.matrixWorld).project(camera);
	return { x: ((v.x + 1) / 2) * W, y: ((1 - v.y) / 2) * H, front: v.z < 1, depth: p.clone().applyMatrix4(group.matrixWorld).z };
};
group.updateMatrixWorld();
const boxes = [];
const place = (cls, text, p, dx = 0, dy = 0) => {
	const s = proj(p);
	if (s.x < 30 || s.x > W - 30 || s.y < 30 || s.y > H - 90) return null;
	const w = text.length * 7.5, box = [s.x + dx - w / 2, s.y + dy - 8, w, 16];
	if (boxes.some((b) => b[0] < box[0] + box[2] && box[0] < b[0] + b[2] && b[1] < box[1] + box[3] && box[1] < b[1] + b[3])) return null;
	boxes.push(box);
	const el = document.createElement("div");
	el.className = cls;
	el.textContent = text;
	el.style.left = s.x + dx + "px";
	el.style.top = s.y + dy + "px";
	labels.append(el);
	return el;
};
place("lbl", "Brainz", new THREE.Vector3(0, 0, 0), 0, 34);
if (V === "c") {
	place("lbl sel", selNode.title, selNode.pos, 0, -20);
	[...neighbours].slice(0, 10).forEach((id) => place("lbl leaf", byId.get(id).title, byId.get(id).pos, 0, -14));
}
nodes.filter((n) => n.type === "domain").sort((a, b) => proj(b.pos).depth - proj(a.pos).depth).forEach((n) => place("lbl", n.title, n.pos, 0, -16));
if (V !== "b") nodes.filter((n) => n.type === "feature" || n.type === "epic").sort((a, b) => proj(b.pos).depth - proj(a.pos).depth).slice(0, V === "c" ? 0 : 6).forEach((n) => place("lbl leaf", n.title, n.pos, 0, -13));

// actors: orbs near what they touch, with beams drawn on a 2D overlay
const ACT = V === "c" ? [["herdr:gource", SEL, "took", false]] : [["herdr:gource", "m6-0", "took", false], ["herdr:followups", "l2-1-3", "edited", false], ["herdr:git-core", "m0-1", "completed", false], ["james", "m3-0", "decided", true], ["herdr:sec-deps", "l5-0-2", "created", false]];
const over = document.createElement("canvas");
over.width = W * 2;
over.height = H * 2;
over.style.cssText = `position:absolute;inset:0;width:${W}px;height:${H}px;pointer-events:none`;
labels.before(over);
const g2 = over.getContext("2d");
g2.scale(2, 2);
for (const [name, id, verb, person] of ACT) {
	const n = byId.get(id);
	if (!n) continue;
	const t = proj(n.pos);
	const ax = t.x + (t.x > W / 2 ? 70 : -150), ay = t.y - 46;
	g2.globalCompositeOperation = "lighter";
	const gr = g2.createLinearGradient(ax + 6, ay, t.x, t.y);
	gr.addColorStop(0, person ? "rgba(241,240,236,.95)" : "rgba(181,217,74,.95)");
	gr.addColorStop(1, person ? "rgba(241,240,236,.15)" : "rgba(181,217,74,.15)");
	g2.strokeStyle = gr;
	g2.lineWidth = 2;
	g2.beginPath();
	g2.moveTo(ax + 6, ay);
	g2.lineTo(t.x, t.y);
	g2.stroke();
	g2.strokeStyle = person ? "#f2c14e" : "#b5d94a";
	g2.lineWidth = 1.5;
	g2.beginPath();
	g2.arc(t.x, t.y, 9, 0, 7);
	g2.stroke();
	const el = document.createElement("div");
	el.className = "actor" + (person ? " person" : "");
	el.innerHTML = `<i></i><b>${name}</b><em>${verb} · ${n.title}</em>`;
	el.style.left = ax + "px";
	el.style.top = ay + "px";
	labels.append(el);
}

// scrubber histogram (a, b)
const trk = document.getElementById("trk");
if (trk) {
	const w = trk.parentElement.clientWidth, h = 34;
	trk.width = w * 2;
	trk.height = h * 2;
	const g = trk.getContext("2d");
	g.scale(2, 2);
	for (let i = 0; i < 180; i++) {
		const v = Math.pow(rnd(), 1.6) * (0.3 + i / 260);
		g.fillStyle = i / 180 < 0.62 ? "#6a6863" : "#2b2a28";
		g.fillRect((i * w) / 180, h - v * (h - 10), w / 180 - 1, v * (h - 10));
		if (rnd() < 0.08) {
			g.fillStyle = "rgba(242,193,78,.8)";
			g.fillRect((i * w) / 180, 0, 1, 5);
		}
	}
	g.fillStyle = "#f27aa3";
	g.fillRect(0.62 * w - 1, 0, 2, h);
}
document.body.dataset.ready = "1";
