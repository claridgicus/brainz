// The Gource scene's canvas renderer (SPEC-CLOUD "Gource mode"). Canvas 2D,
// built to hold 60fps at 5k concepts: the branches and node cores are cached
// as one Path2D per colour (rebuilt only when the set of grown concepts
// changes), glow is a pre-baked sprite per colour drawn additively, and only
// labels, pulses and actors are computed per frame.

import { DARK, sceneColor, withAlpha } from "./palette";
import type { Playhead, SceneEvent } from "./timeline";

type P = { x: number; y: number };

/** A concept as the renderer sees it. */
export interface SceneNode {
	id: string;
	title: string;
	type: string;
	/** Ring index (1 = domain); 0 for unplaced concepts. */
	depth: number;
	/** Tree parent id (the vault root is `rootId`); null when unplaced. */
	parent: string | null;
	x: number;
	y: number;
	/** Angle from the vault (radians), for label placement. */
	angle: number;
}

/** An actor ready to draw (positions are animated by the caller). */
export interface ActorSprite {
	name: string;
	x: number;
	y: number;
	/** The concept they're beaming at, or null (idle: no beam). */
	beamTo: string | null;
	/** What they did there, for the caption ("took", "completed", …). */
	verb: string | null;
	alpha: number;
	/** A person (not an agent): a bone orb with an initial instead of a live-green orb. */
	person: boolean;
	followed: boolean;
}

export interface Camera {
	/** World point at the canvas centre. */
	x: number;
	y: number;
	/** Scale: screen px per world unit. */
	k: number;
}

export interface FrameOptions {
	playhead: Playhead;
	camera: Camera;
	width: number;
	height: number;
	actors: readonly ActorSprite[];
	/** Touches younger than this (sim ms) still pulse. */
	pulseWindow: number;
	hoverId: string | null;
	selectedId: string | null;
	/** Real-time clock (ms) for gentle idle motion. */
	now: number;
	/** Burn the HUD into the frame (video export): date line + counters. */
	burnIn?: { title: string; subtitle: string; counters: Array<[string, string]> } | null;
}

const ROOT_SIZE = 44;
/** Most pulses drawn per frame (the newest win). */
export const MAX_PULSES = 120;
/** Births fold into the static layer at most this often (ms); in between they draw live. */
export const APPEND_MS = 250;

/** World radius of a concept's core disc. */
export function coreRadius(n: Pick<SceneNode, "depth" | "type">): number {
	if (n.type === "domain" || n.depth === 1) return 9;
	if (n.type === "epic" || n.type === "feature" || n.depth === 2) return 6.5;
	if (n.type === "task") return 3.2;
	return 4;
}

export const VERB: Record<string, string> = {
	born: "created",
	created: "created",
	taken: "took",
	released: "released",
	done: "completed",
	reopened: "reopened",
	edited: "edited",
	decision: "decided",
	lane: "is working on",
	deleted: "deleted",
};

/** Pulse colour per touch. */
function pulseColor(e: SceneEvent, typeColor: string): string {
	switch (e.kind) {
		case "decision":
			return DARK.warn;
		case "done":
			return DARK.done;
		case "taken":
		case "lane":
			return DARK.live;
		default:
			return typeColor;
	}
}

/** Axis-aligned label boxes, first come first served. */
export class LabelBoxes {
	private boxes: Array<[number, number, number, number]> = [];
	/** Claim a box; false when it overlaps one already placed. */
	claim(x: number, y: number, w: number, h: number): boolean {
		for (const [bx, by, bw, bh] of this.boxes) if (bx < x + w && x < bx + bw && by < y + h && y < by + bh) return false;
		this.boxes.push([x, y, w, h]);
		return true;
	}
}

export class GourceRenderer {
	private readonly ctx: CanvasRenderingContext2D;
	private nodes: SceneNode[] = [];
	private index = new Map<string, number>();
	private palette: Record<string, string> = {};
	private readonly sprites = new Map<string, CanvasImageSource>();
	/** Farthest grown concept from the vault (world units): the auto-fit radius. */
	extent = 0;
	private grid = new Map<string, number[]>();
	private domains: SceneNode[] = [];
	private readonly cell = 64;
	private mark: HTMLImageElement | null = null;
	rootLabel = "Vault";

	constructor(readonly canvas: HTMLCanvasElement) {
		const ctx = canvas.getContext("2d", { alpha: false });
		if (!ctx) throw new Error("no 2d context");
		this.ctx = ctx;
	}

	setMark(img: HTMLImageElement | null): void {
		this.mark = img;
	}

	/** Load a scene (a new layout or palette). */
	setScene(nodes: readonly SceneNode[], palette: Record<string, string>): void {
		this.nodes = [...nodes];
		this.index = new Map(this.nodes.map((n, i) => [n.id, i]));
		this.palette = palette;
		this.sceneVersion++;
		this.domains = this.nodes.filter((n) => n.depth === 1);
		this.grid.clear();
		this.nodes.forEach((n, i) => {
			const key = `${Math.floor(n.x / this.cell)},${Math.floor(n.y / this.cell)}`;
			let list = this.grid.get(key);
			if (!list) this.grid.set(key, (list = []));
			list.push(i);
		});
	}

	position(id: string): P | null {
		const i = this.index.get(id);
		if (i === undefined) return id === "@vault" ? { x: 0, y: 0 } : null;
		return this.nodes[i]!;
	}

	node(id: string): SceneNode | null {
		const i = this.index.get(id);
		return i === undefined ? null : this.nodes[i]!;
	}

	/** The grown concept under a screen point, if any. */
	pick(sx: number, sy: number, cam: Camera, w: number, h: number, ph: Playhead): string | null {
		const wx = cam.x + (sx - w / 2) / cam.k;
		const wy = cam.y + (sy - h / 2) / cam.k;
		const slop = 6 / cam.k;
		let best: string | null = null;
		let bestD = Number.POSITIVE_INFINITY;
		const cx = Math.floor(wx / this.cell);
		const cy = Math.floor(wy / this.cell);
		const reach = Math.max(1, Math.ceil(slop / this.cell));
		for (let gx = cx - reach; gx <= cx + reach; gx++) {
			for (let gy = cy - reach; gy <= cy + reach; gy++) {
				for (const i of this.grid.get(`${gx},${gy}`) ?? []) {
					const n = this.nodes[i]!;
					if (!ph.isBorn(n.id)) continue;
					const d = Math.hypot(n.x - wx, n.y - wy);
					const r = Math.max(coreRadius(n), 3 / cam.k) + slop;
					if (d <= r && d < bestD) (bestD = d), (best = n.id);
				}
			}
		}
		return best;
	}

	/**
	 * The glow sprite for a colour, baked once. An ImageBitmap where the
	 * browser has OffscreenCanvas: drawing a canvas element snapshots it on
	 * every drawImage, which dominated a 5k replay's frame.
	 */
	private sprite(color: string): CanvasImageSource {
		let s = this.sprites.get(color);
		if (s) return s;
		const paint = (g: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => {
			const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
			grad.addColorStop(0, withAlpha(color, 0.6));
			grad.addColorStop(0.35, withAlpha(color, 0.2));
			grad.addColorStop(1, withAlpha(color, 0));
			g.fillStyle = grad;
			g.fillRect(0, 0, 64, 64);
		};
		if (typeof OffscreenCanvas !== "undefined") {
			const off = new OffscreenCanvas(64, 64);
			paint(off.getContext("2d")!);
			s = off.transferToImageBitmap();
		} else {
			const c = document.createElement("canvas");
			c.width = c.height = 64;
			paint(c.getContext("2d")!);
			s = c;
		}
		this.sprites.set(color, s);
		return s;
	}

	/**
	 * The static layer: branches, glow and cores of every grown concept,
	 * rendered once into an offscreen canvas at `layerCam` and blitted (scaled
	 * and shifted to the live camera) every frame. It is re-rendered only when
	 * the zoom drifts past 10%, the view pans a fifth of the canvas away, the
	 * canvas resizes, the scene changes or playback rewinds; concepts born
	 * since are drawn onto it in place (`appendLayer`).
	 */
	private layer: HTMLCanvasElement | null = null;
	private layerCam: Camera = { x: 0, y: 0, k: 1 };
	private layerSize = { w: 0, h: 0, dpr: 0 };
	private layerCursor = -1;
	private layerBorn = -1;
	private sceneVersion = 0;
	private layerVersion = -1;
	private appendedAt = 0;
	/** Layer re-renders so far (the bench reads it). */
	layerRenders = 0;

	private needsLayer(ph: Playhead, cam: Camera, w: number, h: number, dpr: number): boolean {
		if (!this.layer || this.layerVersion !== this.sceneVersion) return true;
		if (this.layerSize.w !== w || this.layerSize.h !== h || this.layerSize.dpr !== dpr) return true;
		if (ph.cursor < this.layerCursor) return true; // rewound
		if (Math.abs(Math.log(cam.k / this.layerCam.k)) > 0.1) return true;
		const shift = Math.hypot(cam.x - this.layerCam.x, cam.y - this.layerCam.y) * cam.k;
		return shift > Math.min(w, h) * 0.2;
	}

	/**
	 * Draw the concepts born since the layer was rendered onto it, at the
	 * layer's own camera: a replay grows the tree without re-rendering it.
	 */
	private appendLayer(ph: Playhead, w: number, h: number): void {
		const fresh = ph.bornSince(this.layerCursor);
		this.layerCursor = ph.cursor;
		this.layerBorn = ph.bornCount;
		if (fresh.length === 0) return;
		const g = this.layer!.getContext("2d")!;
		const { dpr } = this.layerSize;
		const cam = this.layerCam;
		const branches = new Map<string, Path2D>();
		const cores = new Map<string, Path2D>();
		const nodes: SceneNode[] = [];
		const path = (m: Map<string, Path2D>, c: string) => {
			let p = m.get(c);
			if (!p) m.set(c, (p = new Path2D()));
			return p;
		};
		for (const id of fresh) {
			const n = this.node(id);
			if (!n) continue;
			nodes.push(n);
			this.extent = Math.max(this.extent, Math.hypot(n.x, n.y));
			const color = sceneColor(n.type, this.palette);
			if (n.parent !== null) this.branchTo(path(branches, color), n);
			const r = coreRadius(n);
			const c = path(cores, color);
			c.moveTo(n.x + r, n.y);
			c.arc(n.x, n.y, r, 0, Math.PI * 2);
		}
		const world = () => g.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, dpr * (w / 2 - cam.x * cam.k), dpr * (h / 2 - cam.y * cam.k));
		world();
		g.lineCap = "round";
		g.globalCompositeOperation = "lighter";
		for (const [color, p] of branches) {
			g.strokeStyle = withAlpha(color, 0.12);
			g.lineWidth = 5 / cam.k;
			g.stroke(p);
		}
		g.globalCompositeOperation = "source-over";
		for (const [color, p] of branches) {
			g.strokeStyle = withAlpha(color, 0.45);
			g.lineWidth = 1.1 / cam.k;
			g.stroke(p);
		}
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.globalCompositeOperation = "lighter";
		const many = ph.bornCount > 1500;
		for (const n of nodes) this.glow(g, n, sceneColor(n.type, this.palette), cam, w, h, many);
		g.globalCompositeOperation = "source-over";
		world();
		for (const [color, p] of cores) {
			g.fillStyle = color;
			g.fill(p);
		}
	}

	private renderLayer(ph: Playhead, cam: Camera, w: number, h: number, dpr: number): void {
		if (!this.layer) this.layer = document.createElement("canvas");
		const L = this.layer;
		if (L.width !== Math.round(w * dpr) || L.height !== Math.round(h * dpr)) {
			L.width = Math.round(w * dpr);
			L.height = Math.round(h * dpr);
		}
		const g = L.getContext("2d")!;
		g.setTransform(1, 0, 0, 1, 0, 0);
		g.clearRect(0, 0, L.width, L.height);
		const branches = new Map<string, Path2D>();
		const cores = new Map<string, Path2D>();
		const sprites: Array<[SceneNode, string]> = [];
		let extent = 0;
		const path = (m: Map<string, Path2D>, c: string) => {
			let p = m.get(c);
			if (!p) m.set(c, (p = new Path2D()));
			return p;
		};
		for (const n of this.nodes) {
			if (!ph.isBorn(n.id)) continue;
			extent = Math.max(extent, Math.hypot(n.x, n.y));
			const color = sceneColor(n.type, this.palette);
			if (n.parent !== null) this.branchTo(path(branches, color), n);
			const r = coreRadius(n);
			const c = path(cores, color);
			c.moveTo(n.x + r, n.y);
			c.arc(n.x, n.y, r, 0, Math.PI * 2);
			sprites.push([n, color]);
		}
		this.extent = extent;
		const world = () => g.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, dpr * (w / 2 - cam.x * cam.k), dpr * (h / 2 - cam.y * cam.k));
		world();
		g.lineCap = "round";
		g.globalCompositeOperation = "lighter";
		for (const [color, p] of branches) {
			g.strokeStyle = withAlpha(color, 0.12);
			g.lineWidth = 5 / cam.k;
			g.stroke(p);
		}
		g.globalCompositeOperation = "source-over";
		for (const [color, p] of branches) {
			g.strokeStyle = withAlpha(color, 0.45);
			g.lineWidth = 1.1 / cam.k;
			g.stroke(p);
		}
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.globalCompositeOperation = "lighter";
		const many = sprites.length > 1500;
		for (const [n, color] of sprites) this.glow(g, n, color, cam, w, h, many);
		g.globalCompositeOperation = "source-over";
		world();
		for (const [color, p] of cores) {
			g.fillStyle = color;
			g.fill(p);
		}
		this.layerCam = { ...cam };
		this.layerSize = { w, h, dpr };
		this.layerCursor = ph.cursor;
		this.layerBorn = ph.bornCount;
		this.layerVersion = this.sceneVersion;
		this.layerRenders++;
	}

	/** A branch from a concept's tree parent: a gentle curve along the child's ray. */
	private branchTo(p: Path2D | CanvasRenderingContext2D, n: SceneNode): void {
		const par = this.position(n.parent!) ?? { x: 0, y: 0 };
		const mr = (Math.hypot(par.x, par.y) + Math.hypot(n.x, n.y)) / 2;
		p.moveTo(par.x, par.y);
		p.quadraticCurveTo(mr * Math.cos(n.angle), mr * Math.sin(n.angle), n.x, n.y);
	}

	/** A concept's glow sprite (skipped for sub-pixel leaves on a big vault). */
	private glow(g: CanvasRenderingContext2D, n: SceneNode, color: string, cam: Camera, w: number, h: number, many: boolean): void {
		const r = coreRadius(n) * cam.k;
		if (many && r < 1 && n.depth > 2) return;
		const sx = (n.x - cam.x) * cam.k + w / 2;
		const sy = (n.y - cam.y) * cam.k + h / 2;
		if (sx < -60 || sy < -60 || sx > w + 60 || sy > h + 60) return;
		const gr = Math.max(7, r * 5.5);
		g.drawImage(this.sprite(color), sx - gr, sy - gr, gr * 2, gr * 2);
	}

	draw(o: FrameOptions): void {
		const { ctx } = this;
		const { camera: cam, width: w, height: h, playhead: ph } = o;
		const dpr = this.canvas.width / Math.max(1, w);
		if (this.needsLayer(ph, cam, w, h, dpr)) this.renderLayer(ph, cam, w, h, dpr);
		// Fold new births into the layer a few times a second, not every frame:
		// writing to a canvas just drawn from copies its whole buffer.
		else if (ph.bornCount !== this.layerBorn && o.now - this.appendedAt > APPEND_MS) {
			this.appendLayer(ph, w, h);
			this.appendedAt = o.now;
		}

		// Ground: near-black with a brain-pink bloom behind the vault.
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.globalCompositeOperation = "source-over";
		ctx.globalAlpha = 1;
		ctx.fillStyle = "#070707";
		ctx.fillRect(0, 0, w, h);
		const toScreen = (p: P): P => ({ x: (p.x - cam.x) * cam.k + w / 2, y: (p.y - cam.y) * cam.k + h / 2 });
		const root = toScreen({ x: 0, y: 0 });
		const rootGlow = Math.max(120, Math.min(420, this.extent * cam.k * 0.5));
		const vg = ctx.createRadialGradient(root.x, root.y, 0, root.x, root.y, rootGlow);
		vg.addColorStop(0, withAlpha(DARK.shell, 0.22));
		vg.addColorStop(1, withAlpha(DARK.shell, 0));
		ctx.fillStyle = vg;
		ctx.fillRect(0, 0, w, h);

		// The static layer, mapped from its camera to the live one.
		const L = this.layer!;
		const sc = cam.k / this.layerCam.k;
		const tx = w / 2 - sc * (w / 2) + (this.layerCam.x - cam.x) * cam.k;
		const ty = h / 2 - sc * (h / 2) + (this.layerCam.y - cam.y) * cam.k;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.drawImage(L, tx * dpr, ty * dpr, L.width * sc, L.height * sc);

		// Births since the last fold-in, drawn live (one path per colour).
		const fresh = ph.bornSince(this.layerCursor);
		if (fresh.length > 0) {
			const branches = new Map<string, Path2D>();
			const cores = new Map<string, Path2D>();
			const path = (m: Map<string, Path2D>, c: string) => {
				let p = m.get(c);
				if (!p) m.set(c, (p = new Path2D()));
				return p;
			};
			const freshNodes: SceneNode[] = [];
			for (const id of fresh) {
				const n = this.node(id);
				if (!n) continue;
				freshNodes.push(n);
				this.extent = Math.max(this.extent, Math.hypot(n.x, n.y));
				const color = sceneColor(n.type, this.palette);
				if (n.parent !== null) this.branchTo(path(branches, color), n);
				const r = coreRadius(n);
				const c = path(cores, color);
				c.moveTo(n.x + r, n.y);
				c.arc(n.x, n.y, r, 0, Math.PI * 2);
			}
			ctx.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, dpr * (w / 2 - cam.x * cam.k), dpr * (h / 2 - cam.y * cam.k));
			ctx.lineCap = "round";
			for (const [color, p] of branches) {
				ctx.strokeStyle = withAlpha(color, 0.45);
				ctx.lineWidth = 1.1 / cam.k;
				ctx.stroke(p);
			}
			for (const [color, p] of cores) {
				ctx.fillStyle = color;
				ctx.fill(p);
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			ctx.globalCompositeOperation = "lighter";
			const many = ph.bornCount > 1500;
			for (const n of freshNodes) this.glow(ctx, n, sceneColor(n.type, this.palette), cam, w, h, many);
			ctx.globalCompositeOperation = "source-over";
		}

		// Task state rings: taken = live green (an agent on it now).
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.lineWidth = 1.5;
		for (const [id, st] of ph.taskState) {
			if (st !== "taken" || !ph.isBorn(id)) continue;
			const n = this.node(id);
			if (!n) continue;
			const s = toScreen(n);
			ctx.strokeStyle = withAlpha(DARK.live, 0.9);
			ctx.beginPath();
			ctx.arc(s.x, s.y, coreRadius(n) * cam.k + 3.5, 0, Math.PI * 2);
			ctx.stroke();
		}

		// Pulses: touches inside the window expand and fade. A birth only
		// flares (in its type colour, over a shorter window); touches by an
		// actor also ring. The newest MAX_PULSES draw, so a fast replay of a
		// busy vault reads as sparks, not a wall of rings.
		ctx.globalCompositeOperation = "lighter";
		const stream = ph.timeline.stream;
		const first = ph.recentStart(o.pulseWindow);
		for (let i = ph.cursor - 1, drawn = 0; i >= first && drawn < MAX_PULSES; i--) {
			const e = stream[i]!;
			const n = this.node(e.concept);
			if (!n || !ph.isBorn(n.id)) continue;
			const born = e.kind === "born";
			const win = born ? o.pulseWindow * 0.45 : o.pulseWindow;
			const f = (ph.t - e.at) / Math.max(1, win);
			if (f < 0 || f > 1) continue;
			drawn++;
			const s = toScreen(n);
			if (s.x < -40 || s.y < -40 || s.x > w + 40 || s.y > h + 40) continue;
			const base = coreRadius(n) * cam.k;
			const c = pulseColor(e, sceneColor(n.type, this.palette));
			const flare = Math.max(born ? 7 : 10, base * (born ? 4 : 6)) * (1 - f * 0.5);
			ctx.globalAlpha = (1 - f) * (born ? 0.7 : 1);
			ctx.drawImage(this.sprite(c), s.x - flare, s.y - flare, flare * 2, flare * 2);
			if (born) continue;
			ctx.strokeStyle = c;
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.arc(s.x, s.y, base + 4 + f * 14, 0, Math.PI * 2);
			ctx.stroke();
		}
		ctx.globalAlpha = 1;
		ctx.globalCompositeOperation = "source-over";

		// The vault root: the mark on its ink tile.
		ctx.fillStyle = "#111111";
		ctx.strokeStyle = DARK.shell;
		ctx.lineWidth = 1.5;
		ctx.fillRect(root.x - ROOT_SIZE / 2, root.y - ROOT_SIZE / 2, ROOT_SIZE, ROOT_SIZE);
		ctx.strokeRect(root.x - ROOT_SIZE / 2 + 0.75, root.y - ROOT_SIZE / 2 + 0.75, ROOT_SIZE - 1.5, ROOT_SIZE - 1.5);
		if (this.mark?.complete) ctx.drawImage(this.mark, root.x - 15, root.y - 15, 30, 30);

		// Selection + hover rings (pink = selected).
		for (const [id, color, width] of [
			[o.hoverId, DARK.text, 1.25],
			[o.selectedId, DARK.accent, 2.5],
		] as const) {
			if (!id) continue;
			const n = this.node(id);
			if (!n || !ph.isBorn(id)) continue;
			const s = toScreen(n);
			ctx.strokeStyle = color;
			ctx.lineWidth = width;
			ctx.beginPath();
			ctx.arc(s.x, s.y, coreRadius(n) * cam.k + 7, 0, Math.PI * 2);
			ctx.stroke();
		}

		// Labels: the vault, domains, then the hovered/selected/beamed-at concepts.
		const boxes = new LabelBoxes();
		ctx.textBaseline = "middle";
		ctx.lineJoin = "round";
		const label = (text: string, x: number, y: number, align: CanvasTextAlign, font: string, color: string): boolean => {
			ctx.font = font;
			ctx.textAlign = align;
			const tw = ctx.measureText(text).width;
			let bx = align === "left" ? x : align === "right" ? x - tw : x - tw / 2;
			// Keep labels on the canvas (a phone's narrow view clips them otherwise).
			const nx = Math.max(4, Math.min(w - tw - 4, bx));
			x += nx - bx;
			bx = nx;
			if (!boxes.claim(bx - 3, y - 9, tw + 6, 18)) return false;
			ctx.lineWidth = 4;
			ctx.strokeStyle = "#070707";
			ctx.strokeText(text, x, y);
			ctx.fillStyle = color;
			ctx.fillText(text, x, y);
			return true;
		};
		ctx.textAlign = "center";
		label(this.rootLabel.toUpperCase(), root.x, root.y + ROOT_SIZE / 2 + 14, "center", "800 14px Archivo, sans-serif", DARK.text);
		const named = (n: SceneNode, font: string, color: string, caps: boolean) => {
			const s = toScreen(n);
			const out = Math.cos(n.angle) >= 0;
			const off = coreRadius(n) * cam.k + 8;
			const t = n.title.length > 34 ? `${n.title.slice(0, 33)}…` : n.title;
			label(caps ? t.toUpperCase() : t, s.x + off * Math.cos(n.angle), s.y + off * Math.sin(n.angle), out ? "left" : "right", font, color);
		};
		for (const id of [o.selectedId, o.hoverId]) {
			const n = id ? this.node(id) : null;
			if (n && ph.isBorn(n.id)) named(n, "700 12.5px Archivo, sans-serif", DARK.text, false);
		}
		for (const n of this.domains) if (ph.isBorn(n.id)) named(n, "800 12.5px Archivo, sans-serif", DARK.text, true);

		// Actors: a beam to what they touch, an orb, a mono label and a caption.
		for (const a of o.actors) {
			if (a.alpha <= 0.01) continue;
			const s = toScreen(a);
			const target = a.beamTo ? this.node(a.beamTo) : null;
			const hue = a.person ? DARK.text : DARK.live;
			ctx.globalAlpha = a.alpha;
			if (target && ph.isBorn(target.id)) {
				const ts = toScreen(target);
				ctx.globalCompositeOperation = "lighter";
				const beam = ctx.createLinearGradient(s.x, s.y, ts.x, ts.y);
				beam.addColorStop(0, withAlpha(hue, 0.95));
				beam.addColorStop(1, withAlpha(hue, 0.15));
				ctx.strokeStyle = beam;
				ctx.lineWidth = 2;
				ctx.beginPath();
				ctx.moveTo(s.x, s.y);
				ctx.lineTo(ts.x, ts.y);
				ctx.stroke();
				ctx.lineWidth = 8;
				ctx.globalAlpha = a.alpha * 0.18;
				ctx.stroke();
				ctx.globalAlpha = a.alpha;
				ctx.drawImage(this.sprite(hue), s.x - 22, s.y - 22, 44, 44);
				ctx.globalCompositeOperation = "source-over";
			}
			ctx.fillStyle = hue;
			ctx.beginPath();
			ctx.arc(s.x, s.y, a.person ? 9 : 6, 0, Math.PI * 2);
			ctx.fill();
			ctx.strokeStyle = "#070707";
			ctx.lineWidth = 2;
			ctx.stroke();
			if (a.person) {
				ctx.fillStyle = "#111111";
				ctx.font = "800 10px Archivo, sans-serif";
				ctx.textAlign = "center";
				ctx.fillText((a.name.trim()[0] ?? "?").toUpperCase(), s.x, s.y + 0.5);
			}
			if (a.followed) {
				ctx.strokeStyle = DARK.accent;
				ctx.lineWidth = 1.5;
				ctx.setLineDash([3, 3]);
				ctx.beginPath();
				ctx.arc(s.x, s.y, 15, 0, Math.PI * 2);
				ctx.stroke();
				ctx.setLineDash([]);
			}
			ctx.font = "500 10.5px 'Martian Mono', monospace";
			ctx.textAlign = "left";
			const tw = ctx.measureText(a.name).width;
			// The tag sits right of the orb, or left of it near the canvas's right edge.
			const lx = s.x + 13 + tw + 10 > w - 4 ? s.x - 13 - tw - 10 : s.x + 13;
			boxes.claim(lx - 1, s.y - 9, tw + 12, 18);
			ctx.fillStyle = "rgba(11,11,10,0.82)";
			ctx.fillRect(lx, s.y - 9, tw + 10, 18);
			ctx.strokeStyle = withAlpha(hue, 0.45);
			ctx.lineWidth = 1;
			ctx.strokeRect(lx + 0.5, s.y - 8.5, tw + 9, 17);
			ctx.fillStyle = hue;
			ctx.fillText(a.name, lx + 5, s.y + 0.5);
			if (target && a.verb) {
				const t = target.title.length > 30 ? `${target.title.slice(0, 29)}…` : target.title;
				ctx.font = "600 11px Archivo, sans-serif";
				const cap = `${a.verb} · ${t}`;
				const cw = ctx.measureText(cap).width;
				const cx = Math.max(4, Math.min(w - cw - 4, lx + 5));
				if (boxes.claim(cx - 2, s.y + 9, cw + 4, 16)) {
					ctx.lineWidth = 3;
					ctx.strokeStyle = "#070707";
					ctx.strokeText(cap, cx, s.y + 17);
					ctx.fillStyle = DARK.dim;
					ctx.fillText(cap, cx, s.y + 17);
				}
			}
			ctx.globalAlpha = 1;
		}

		if (o.burnIn) this.drawBurnIn(o.burnIn, w, h);
	}

	/** The HUD drawn into the frame, for exported video (the DOM HUD isn't in the canvas). */
	private drawBurnIn(b: NonNullable<FrameOptions["burnIn"]>, w: number, _h: number): void {
		const { ctx } = this;
		ctx.textAlign = "left";
		ctx.textBaseline = "alphabetic";
		ctx.fillStyle = DARK.text;
		ctx.font = "850 48px Archivo, sans-serif";
		ctx.fillText(b.title.toUpperCase(), 24, 64);
		ctx.fillStyle = DARK.dim;
		ctx.font = "500 13px 'Martian Mono', monospace";
		ctx.fillText(b.subtitle, 24, 88);
		let x = w - 24;
		ctx.textAlign = "right";
		for (const [value, name] of [...b.counters].reverse()) {
			ctx.font = "500 11px 'Martian Mono', monospace";
			const nw = ctx.measureText(name).width;
			ctx.fillStyle = DARK.dim;
			ctx.fillText(name, x, 70);
			ctx.font = "800 24px Archivo, sans-serif";
			ctx.fillStyle = DARK.text;
			ctx.fillText(value, x, 50);
			x -= Math.max(nw, ctx.measureText(value).width) + 28;
		}
	}
}
