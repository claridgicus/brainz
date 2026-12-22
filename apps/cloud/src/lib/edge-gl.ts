// The graph's edges on the GPU (decision-graph-60fps, stage 4: James's fallback
// after compositor pan). The SVG keeps every edge path for hit-testing, tooltips
// and tests, unpainted; this layer, a WebGL2 canvas under the SVG, draws them:
// each path tessellated once into line segments, all segments one instanced draw.
// Panning and zooming change a uniform, never the geometry, so a pan frame costs
// one draw call instead of a repaint of every SVG path.

import { isSoftwareRenderer } from "./gource/glimmer.js";
import { nearestSegment } from "./virtual-edge.js";

/** One edge to draw: SVG path data (absolute M, L, C, Q), its colour and width. */
export interface EdgeStroke {
	d: string;
	/** sRGB 0..1, alpha already including the stroke's opacity. */
	rgba: [number, number, number, number];
	/** Stroke width in graph units (the SVG's user units): `width + widthSw × sw`. */
	width: number;
	/**
	 * The part of the width that scales with `sw`, the view's screen-pixel size in graph
	 * units (1/k: the graph's `--sw`), so a zoom changes a uniform, not every instance.
	 */
	widthSw?: number;
	/** Round line caps (stroke-linecap: round: the cable ties' capsules); butt otherwise. */
	round?: boolean;
}

/**
 * Tessellate SVG path data (absolute M, L, C, Q; Z closes) into polylines of
 * [x0, y0, x1, y1, …]. Curves are split into `perCurve` straight pieces. Any other
 * command (relative, H/V/S/T/A) gives no geometry at all rather than misread numbers:
 * the edge generators write only absolute M/L/C/Q (a new one must extend this).
 */
export function tessellate(d: string, perCurve = 12): number[][] {
	const out: number[][] = [];
	let cur: number[] | null = null;
	let x = 0;
	let y = 0;
	let sx = 0;
	let sy = 0;
	const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
	let i = 0;
	const num = (): number => Number(tokens[i++]);
	const isNum = (): boolean => i < tokens.length && !/^[A-Za-z]$/.test(tokens[i]!);
	let cmd = "";
	while (i < tokens.length) {
		if (/^[A-Za-z]$/.test(tokens[i]!)) {
			cmd = tokens[i++]!;
			if (!"MLCQZz".includes(cmd)) return [];
			if (cmd === "z") cmd = "Z";
		}
		switch (cmd) {
			case "M":
				x = num();
				y = num();
				sx = x;
				sy = y;
				cur = [x, y];
				out.push(cur);
				// Extra pairs after M are line-tos.
				while (isNum()) {
					x = num();
					y = num();
					cur.push(x, y);
				}
				break;
			case "L":
				while (isNum()) {
					x = num();
					y = num();
					(cur ??= (out.push([x, y]), out[out.length - 1]!)).push(x, y);
				}
				break;
			case "C":
				while (isNum()) {
					const [x1, y1, x2, y2, x3, y3] = [num(), num(), num(), num(), num(), num()];
					cur ??= (out.push([x, y]), out[out.length - 1]!);
					for (let k = 1; k <= perCurve; k++) {
						const t = k / perCurve, u = 1 - t;
						cur.push(u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
					}
					x = x3;
					y = y3;
				}
				break;
			case "Q":
				while (isNum()) {
					const [x1, y1, x2, y2] = [num(), num(), num(), num()];
					cur ??= (out.push([x, y]), out[out.length - 1]!);
					for (let k = 1; k <= perCurve; k++) {
						const t = k / perCurve, u = 1 - t;
						cur.push(u * u * x + 2 * u * t * x1 + t * t * x2, u * u * y + 2 * u * t * y1 + t * t * y2);
					}
					x = x2;
					y = y2;
				}
				break;
			case "Z":
				if (cur) cur.push(sx, sy);
				x = sx;
				y = sy;
				cur = null;
				break;
			default:
				return []; // numbers before any command
		}
	}
	return out.filter((p) => p.length >= 4);
}

/** Floats per segment instance: x0, y0, x1, y1, width, widthSw, r, g, b, a, round. */
const STRIDE = 11;

/** Pack strokes into segment instances (pure: the renderer uploads the result). */
export function packSegments(strokes: readonly EdgeStroke[], cache?: Map<string, Float32Array>, reuse?: Float32Array): Float32Array {
	let n = 0;
	const segs = strokes.map((s) => {
		let g = cache?.get(s.d);
		if (!g) {
			g = segmentsOf(tessellate(s.d));
			cache?.set(s.d, g);
		}
		n += g.length / 4;
		return g;
	});
	// Into the front of a big enough buffer (no 2MB allocation per restyle), or a new one.
	const out = reuse && reuse.length >= n * STRIDE ? reuse.subarray(0, n * STRIDE) : new Float32Array(n * STRIDE);
	let o = 0;
	strokes.forEach((s, k) => {
		const [r, g, b, a] = s.rgba;
		const w = s.width;
		const ws = s.widthSw ?? 0;
		const seg = segs[k]!;
		const from = o / STRIDE;
		for (let j = 0; j < seg.length; j += 4) {
			out[o] = seg[j]!;
			out[o + 1] = seg[j + 1]!;
			out[o + 2] = seg[j + 2]!;
			out[o + 3] = seg[j + 3]!;
			out[o + 4] = w;
			out[o + 5] = ws;
			out[o + 6] = r;
			out[o + 7] = g;
			out[o + 8] = b;
			out[o + 9] = a;
			o += STRIDE;
		}
		setCaps(out, from, o / STRIDE, !!s.round);
	});
	return out;
}

/**
 * Round caps only where a polyline starts or ends (bit 1: the segment's start, bit 2: its
 * end), never at a joint between two of its segments: a cap there would blend twice and
 * bead a translucent curve. A joint is where a segment starts at the previous one's end.
 */
export function setCaps(out: Float32Array, from: number, to: number, round: boolean): void {
	for (let j = from; j < to; j++) {
		const o = j * STRIDE;
		if (!round) {
			out[o + 10] = 0;
			continue;
		}
		const joinedStart = j > from && out[o - STRIDE + 2] === out[o] && out[o - STRIDE + 3] === out[o + 1];
		const joinedEnd = j + 1 < to && out[o + 2] === out[o + STRIDE] && out[o + 3] === out[o + STRIDE + 1];
		out[o + 10] = (joinedStart ? 0 : 1) + (joinedEnd ? 0 : 2);
	}
}

/** A stroke's look, for a slot. */
export interface SlotStyle {
	rgba: [number, number, number, number];
	width: number;
	widthSw?: number;
	round?: boolean;
}
/** One edge to keep in a SlotBuffer: its identity, path data, look and draw-order stamp. */
export interface SlotItem {
	id: object;
	d: string;
	style: SlotStyle;
	/** The look's cache key: a different key restyles the slot in place. */
	key: string;
	/** Bumped when the edge is raised: it moves to the top of the draw order. */
	seq: number;
	/** Hover can pick it (false: drawn only, like the cable ties). */
	pickable?: boolean;
}
interface Slot {
	off: number;
	len: number;
	d: string;
	key: string;
	seq: number;
}

/**
 * The edge layer's instance data kept per edge (decision-graph-60fps stage 5): each
 * edge owns a range of segments. A changed path is tessellated again and appended,
 * a restyle rewrites its look in place, a removed edge's range goes transparent, and
 * only the range that changed is uploaded. Repacking all ~65k segments on every
 * change was a far jump's long task right after a load. Holes are compacted away
 * once they are half the buffer. Draw order is append order: a raised edge moves
 * to the top.
 */
export class SlotBuffer {
	data = new Float32Array(STRIDE * 4096);
	/** Segments in use, holes included (the draw count). */
	hw = 0;
	private holes = 0;
	private readonly slots = new Map<object, Slot>();
	/** Per segment, the edge that owns it (null: a hole). */
	private owner: Array<object | null> = [];
	/** Per segment, whether hover can pick it. */
	private pick: boolean[] = [];
	private tess = new Map<string, Float32Array>();
	/** The segment range written since the last takeDirty (lo..hi exclusive). */
	private lo = Infinity;
	private hi = -1;
	/** The buffer was reallocated or compacted: upload it whole. */
	grown = true;

	/**
	 * Bring the buffer to these edges. New path data past `budgetMs` of tessellation
	 * waits (that edge keeps its old geometry, or stays undrawn): returns false then.
	 * With `keepGone`, removed edges stay drawn until that call returns true, so a swap of
	 * the whole set never shows neither.
	 */
	sync(items: readonly SlotItem[], budgetMs = Infinity, now: () => number = () => performance.now(), keepGone = false): boolean {
		const t0 = now();
		const live = new Set<object>();
		for (const it of items) live.add(it.id);
		const dropGone = (): void => {
			for (const [id, s] of this.slots) {
				if (!live.has(id)) {
					this.clear(s);
					this.slots.delete(id);
				}
			}
		};
		if (!keepGone) dropGone();
		let complete = true;
		for (const it of items) {
			const s = this.slots.get(it.id);
			if (s && s.d === it.d && s.seq === it.seq) {
				if (s.key !== it.key) {
					this.restyle(s, it.style);
					s.key = it.key;
				}
				continue;
			}
			let g = this.tess.get(it.d);
			if (!g) {
				if (now() - t0 > budgetMs) {
					complete = false;
					continue;
				}
				g = segmentsOf(tessellate(it.d));
				this.tess.set(it.d, g);
			}
			if (s) this.clear(s);
			const len = g.length / 4;
			this.reserve(this.hw + len);
			const off = this.hw;
			this.write(off, g, it.style);
			for (let j = 0; j < len; j++) {
				this.owner[off + j] = it.id;
				this.pick[off + j] = it.pickable !== false;
			}
			this.hw += len;
			this.mark(off, off + len);
			this.slots.set(it.id, { off, len, d: it.d, key: it.key, seq: it.seq });
		}
		if (keepGone && complete) dropGone();
		// (Compacting keeps only these items: not while removed edges are still on show.)
		if ((complete || !keepGone) && this.hw > 2048 && this.holes * 2 > this.hw) this.compact(items);
		return complete;
	}

	/** Tessellate path data ahead of its first sync, within `budgetMs` (false: more to do). */
	warm(ds: Iterable<string>, budgetMs: number, now: () => number = () => performance.now()): boolean {
		const t0 = now();
		for (const d of ds) {
			if (this.tess.has(d)) continue;
			if (now() - t0 > budgetMs) return false;
			this.tess.set(d, segmentsOf(tessellate(d)));
		}
		return true;
	}

	/** The edge whose drawn segment is nearest (x, y) within `tol` graph units, or null. */
	hit(x: number, y: number, tol: number): object | null {
		const j = nearestSegment(this.data, this.hw, STRIDE, x, y, tol, 9, (k) => !this.pick[k]);
		return j >= 0 ? (this.owner[j] ?? null) : null;
	}

	/** The range to upload since the last call (in floats), or null. */
	takeDirty(): [number, number] | null {
		if (this.hi <= this.lo) return null;
		const r: [number, number] = [this.lo * STRIDE, this.hi * STRIDE];
		this.lo = Infinity;
		this.hi = -1;
		return r;
	}

	get size(): number {
		return this.slots.size;
	}

	private mark(a: number, b: number): void {
		this.lo = Math.min(this.lo, a);
		this.hi = Math.max(this.hi, b);
	}
	private reserve(segs: number): void {
		if (segs * STRIDE <= this.data.length) return;
		const next = new Float32Array(Math.ceil(segs * 1.5) * STRIDE);
		next.set(this.data.subarray(0, this.hw * STRIDE));
		this.data = next;
		this.grown = true;
	}
	private write(off: number, seg: Float32Array, st: SlotStyle): void {
		const out = this.data;
		const [r, g, b, a] = st.rgba;
		for (let j = 0; j < seg.length / 4; j++) {
			const o = (off + j) * STRIDE;
			out[o] = seg[j * 4]!;
			out[o + 1] = seg[j * 4 + 1]!;
			out[o + 2] = seg[j * 4 + 2]!;
			out[o + 3] = seg[j * 4 + 3]!;
			out[o + 4] = st.width;
			out[o + 5] = st.widthSw ?? 0;
			out[o + 6] = r;
			out[o + 7] = g;
			out[o + 8] = b;
			out[o + 9] = a;
		}
		setCaps(out, off, off + seg.length / 4, !!st.round);
	}
	private restyle(s: Slot, st: SlotStyle): void {
		const out = this.data;
		const [r, g, b, a] = st.rgba;
		for (let j = s.off; j < s.off + s.len; j++) {
			const o = j * STRIDE;
			out[o + 4] = st.width;
			out[o + 5] = st.widthSw ?? 0;
			out[o + 6] = r;
			out[o + 7] = g;
			out[o + 8] = b;
			out[o + 9] = a;
		}
		setCaps(out, s.off, s.off + s.len, !!st.round);
		this.mark(s.off, s.off + s.len);
	}
	private clear(s: Slot): void {
		for (let j = s.off; j < s.off + s.len; j++) {
			this.data[j * STRIDE + 9] = 0;
			this.owner[j] = null;
		}
		this.holes += s.len;
		this.mark(s.off, s.off + s.len);
	}
	/** Rebuild without holes, in these items' order (the paths are all tessellated). */
	private compact(items: readonly SlotItem[]): void {
		const old = new Map(this.slots);
		this.slots.clear();
		this.owner = [];
		this.pick = [];
		this.hw = 0;
		this.holes = 0;
		const keep = new Map<string, Float32Array>();
		for (const it of items) {
			const prev = old.get(it.id);
			const g = prev ? this.tess.get(prev.d) : undefined;
			if (!prev || !g) continue;
			keep.set(prev.d, g);
			const len = g.length / 4;
			this.reserve(this.hw + len);
			this.write(this.hw, g, it.style);
			for (let j = 0; j < len; j++) {
				this.owner[this.hw + j] = it.id;
				this.pick[this.hw + j] = it.pickable !== false;
			}
			this.slots.set(it.id, { ...prev, off: this.hw, key: it.key });
			this.hw += len;
		}
		this.tess = keep;
		this.lo = 0;
		this.hi = this.hw;
		this.grown = true;
	}
}

/** Same paths with the same look, in the same order? */
export function sameStrokes(a: readonly EdgeStroke[], b: readonly EdgeStroke[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!, y = b[i]!;
		if (x.d !== y.d || x.width !== y.width || x.widthSw !== y.widthSw || x.round !== y.round) return false;
		if (x.rgba !== y.rgba && (x.rgba[0] !== y.rgba[0] || x.rgba[1] !== y.rgba[1] || x.rgba[2] !== y.rgba[2] || x.rgba[3] !== y.rgba[3])) return false;
	}
	return true;
}

/** Polylines as flat segments (x0, y0, x1, y1 each). */
function segmentsOf(lines: number[][]): Float32Array {
	let n = 0;
	for (const line of lines) n += Math.max(0, line.length / 2 - 1);
	const out = new Float32Array(n * 4);
	let o = 0;
	for (const line of lines) {
		for (let j = 0; j + 3 < line.length; j += 2) {
			out[o++] = line[j]!;
			out[o++] = line[j + 1]!;
			out[o++] = line[j + 2]!;
			out[o++] = line[j + 3]!;
		}
	}
	return out;
}

const VS = `#version 300 es
in vec2 corner;
in vec4 seg;
in vec2 width;      // graph units: fixed part, part per sw
in vec4 color;
in float cap;       // round caps: bit 1 at the start, bit 2 at the end
uniform vec3 view;  // translate x, translate y (CSS px), scale k
uniform vec2 size;  // canvas size (CSS px)
uniform float sw;   // one screen pixel in graph units (1/k)
out vec4 vColor;
out float vAcross;
out float vHalf;
out float vAlong;
out float vLen;
out vec2 vCap;
void main() {
	vec2 a = seg.xy * view.z + view.xy;
	vec2 b = seg.zw * view.z + view.xy;
	vec2 dir = b - a;
	float len = max(length(dir), 1e-4);
	vec2 t = dir / len;
	vec2 n = vec2(-t.y, t.x);
	// At least one CSS px wide, plus a pixel of anti-aliasing either side.
	float half_ = max((width.x + width.y * sw) * view.z, 1.0) * 0.5;
	vHalf = half_;
	float w = half_ + 1.0;
	// Past each end: half a pixel (butt), or the cap's radius and its anti-aliasing (round).
	float capS = mod(cap, 2.0);
	float capE = cap >= 1.5 ? 1.0 : 0.0;
	float s = corner.x * 2.0 - 1.0;
	float ext = (corner.x < 0.5 ? capS : capE) > 0.5 ? w : 0.5;
	vec2 p = mix(a, b, corner.x) + n * (corner.y * w) + t * (s * ext);
	vAcross = corner.y * w;
	vAlong = corner.x * len + s * ext;
	vLen = len;
	vCap = vec2(capS, capE);
	vColor = color;
	gl_Position = vec4(p / size * 2.0 - 1.0, 0.0, 1.0) * vec4(1.0, -1.0, 1.0, 1.0);
}`;
const FS = `#version 300 es
precision mediump float;
in vec4 vColor;
in float vAcross;
in float vHalf;
in float vAlong;
in float vLen;
in vec2 vCap;
out vec4 frag;
void main() {
	// Distance from the segment: across it (butt), or to the segment itself (round caps).
	float past = vAlong < 0.0 ? (vCap.x > 0.5 ? -vAlong : 0.0) : (vCap.y > 0.5 ? max(vAlong - vLen, 0.0) : 0.0);
	float d = length(vec2(past, vAcross));
	float cover = clamp(vHalf + 0.5 - d, 0.0, 1.0);
	float a = vColor.a * cover;
	frag = vec4(vColor.rgb * a, a);
}`;

/** The WebGL2 edge renderer over a canvas. `ok` is false when WebGL2 isn't available. */
export class EdgeLayer {
	readonly ok: boolean;
	private gl: WebGL2RenderingContext | null;
	private prog: WebGLProgram | null = null;
	private vao: WebGLVertexArrayObject | null = null;
	private inst: WebGLBuffer | null = null;
	private count = 0;
	/** Tessellated segments per path d, for the paths last drawn. */
	private tess = new Map<string, Float32Array>();
	/** The instance data last uploaded (reused when the next one is the same size). */
	private data: Float32Array | null = null;
	/** The strokes last drawn in full (null after a partial sync). */
	private drawn: readonly EdgeStroke[] | null = null;
	/** Per drawn stroke, where its segments start (the last entry: the total). */
	private offsets: Int32Array | null = null;
	private uView: WebGLUniformLocation | null = null;
	private uSize: WebGLUniformLocation | null = null;
	private uSw: WebGLUniformLocation | null = null;

	/** The context renders on the CPU (SwiftShader, llvmpipe…): the SVG paints edges faster there. */
	readonly software: boolean;

	constructor(readonly canvas: HTMLCanvasElement) {
		this.gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: true, alpha: true });
		const gl = this.gl;
		const info = gl?.getExtension("WEBGL_debug_renderer_info");
		this.software = !!gl && isSoftwareRenderer(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
		this.ok = !!gl && this.init();
	}

	private init(): boolean {
		const gl = this.gl!;
		const sh = (type: number, src: string): WebGLShader | null => {
			const s = gl.createShader(type)!;
			gl.shaderSource(s, src);
			gl.compileShader(s);
			return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
		};
		const vs = sh(gl.VERTEX_SHADER, VS);
		const fs = sh(gl.FRAGMENT_SHADER, FS);
		if (!vs || !fs) return false;
		const prog = gl.createProgram()!;
		gl.attachShader(prog, vs);
		gl.attachShader(prog, fs);
		gl.linkProgram(prog);
		if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
		this.prog = prog;
		this.uView = gl.getUniformLocation(prog, "view");
		this.uSize = gl.getUniformLocation(prog, "size");
		this.uSw = gl.getUniformLocation(prog, "sw");
		this.vao = gl.createVertexArray();
		gl.bindVertexArray(this.vao);
		// The unit quad: x along the segment (0..1), y across it (-1..1).
		const quad = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, quad);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]), gl.STATIC_DRAW);
		const corner = gl.getAttribLocation(prog, "corner");
		gl.enableVertexAttribArray(corner);
		gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
		this.inst = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
		const bytes = STRIDE * 4;
		const attr = (name: string, size: number, offset: number): void => {
			const loc = gl.getAttribLocation(prog, name);
			gl.enableVertexAttribArray(loc);
			gl.vertexAttribPointer(loc, size, gl.FLOAT, false, bytes, offset * 4);
			gl.vertexAttribDivisor(loc, 1);
		};
		attr("seg", 4, 0);
		attr("width", 2, 4);
		attr("color", 4, 6);
		attr("cap", 1, 10);
		gl.bindVertexArray(null);
		return true;
	}

	/**
	 * Replace the edges (only when they change: routes, styles, the render set). Paths
	 * that didn't change keep their tessellation (a hover or a class change re-reads every
	 * path, but only restyles). New paths are tessellated within `budgetMs`: past it the
	 * rest wait, undrawn, and this returns false (call again next frame), so a layout
	 * switch's thousand new paths are a few frames' work, not one long task.
	 */
	setStrokes(strokes: readonly EdgeStroke[], budgetMs = Infinity): boolean {
		if (!this.ok) return true;
		// The same edges as drawn (a pass that touched nothing the layer shows): nothing to do.
		if (this.drawn && sameStrokes(this.drawn, strokes)) return true;
		const gl = this.gl!;
		// The same paths, only restyled (a hover, a selection, a focus): rewrite those strokes'
		// style in place and upload the range that changed, not every segment.
		if (this.drawn && this.restyle(strokes)) return true;
		const t0 = performance.now();
		const cache = new Map<string, Float32Array>();
		let ready: EdgeStroke[] | null = null;
		let need = 0;
		for (let k = 0; k < strokes.length; k++) {
			const st = strokes[k]!;
			let g = this.tess.get(st.d) ?? cache.get(st.d);
			if (!g && performance.now() - t0 > budgetMs) {
				ready ??= strokes.slice(0, k);
				continue;
			}
			g ??= segmentsOf(tessellate(st.d));
			cache.set(st.d, g);
			need += (g.length / 4) * STRIDE;
			ready?.push(st);
		}
		this.tess = cache;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
		// The GPU buffer grows (with headroom) and is otherwise overwritten in place.
		if (!this.data || this.data.length < need) {
			this.data = new Float32Array(Math.ceil(need * 1.5) + STRIDE);
			gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
		}
		const data = packSegments(ready ?? strokes, cache, this.data);
		this.count = data.length / STRIDE;
		if (data.length) gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
		this.drawn = ready === null ? strokes : null;
		if (this.drawn) {
			// Where each stroke's segments start, for restyle().
			const at = new Int32Array(strokes.length + 1);
			for (let k = 0; k < strokes.length; k++) at[k + 1] = at[k]! + cache.get(strokes[k]!.d)!.length / 4;
			this.offsets = at;
		}
		return ready === null;
	}

	/** Restyle in place when only the look changed (same paths, same order); false otherwise. */
	private restyle(strokes: readonly EdgeStroke[]): boolean {
		const drawn = this.drawn!;
		const at = this.offsets;
		const data = this.data;
		if (!at || !data || drawn.length !== strokes.length) return false;
		for (let k = 0; k < strokes.length; k++) if (drawn[k]!.d !== strokes[k]!.d) return false;
		let lo = Infinity;
		let hi = -1;
		for (let k = 0; k < strokes.length; k++) {
			const a = drawn[k]!, b = strokes[k]!;
			if (a.width === b.width && a.widthSw === b.widthSw && a.round === b.round && (a.rgba === b.rgba || (a.rgba[0] === b.rgba[0] && a.rgba[1] === b.rgba[1] && a.rgba[2] === b.rgba[2] && a.rgba[3] === b.rgba[3]))) continue;
			const [r, g, bl, al] = b.rgba;
			for (let j = at[k]!; j < at[k + 1]!; j++) {
				const o = j * STRIDE;
				data[o + 4] = b.width;
				data[o + 5] = b.widthSw ?? 0;
				data[o + 6] = r;
				data[o + 7] = g;
				data[o + 8] = bl;
				data[o + 9] = al;
			}
			setCaps(data, at[k]!, at[k + 1]!, !!b.round);
			lo = Math.min(lo, at[k]!);
			hi = Math.max(hi, at[k + 1]!);
		}
		if (hi > lo) {
			const gl = this.gl!;
			gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
			gl.bufferSubData(gl.ARRAY_BUFFER, lo * STRIDE * 4, data, lo * STRIDE, (hi - lo) * STRIDE);
		}
		this.drawn = strokes;
		return true;
	}

	/** Per-edge slots (see SlotBuffer): the force layout's virtual edges. */
	private readonly slotBuf = new SlotBuffer();
	/**
	 * Bring the layer to these edges by slot: only what changed is written and uploaded
	 * (new path data past `budgetMs` waits: returns false, call again next frame).
	 */
	syncSlots(items: readonly SlotItem[], budgetMs = Infinity, keepGone = false): boolean {
		if (!this.ok) return true;
		const b = this.slotBuf;
		const done = b.sync(items, budgetMs, undefined, keepGone);
		const gl = this.gl!;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
		if (b.grown) {
			gl.bufferData(gl.ARRAY_BUFFER, b.data, gl.DYNAMIC_DRAW);
			b.grown = false;
			b.takeDirty();
		} else {
			const r = b.takeDirty();
			if (r) gl.bufferSubData(gl.ARRAY_BUFFER, r[0] * 4, b.data, r[0], r[1] - r[0]);
		}
		this.count = b.hw;
		this.drawn = null;
		return done;
	}
	/** Tessellate slotted edges' path data ahead of their first sync (see SlotBuffer.warm). */
	warmSlots(ds: Iterable<string>, budgetMs: number): boolean {
		return !this.ok || this.slotBuf.warm(ds, budgetMs);
	}
	/** The slotted edge nearest (x, y) in graph units within `tol`, or null. */
	hitSlot(x: number, y: number, tol: number): object | null {
		return this.slotBuf.hit(x, y, tol);
	}

	/**
	 * The drawn stroke nearest to (x, y) in graph units, within `tol`: its index in the
	 * strokes last passed in full to setStrokes, or -1 (also while a sync is partial).
	 */
	hit(x: number, y: number, tol: number): number {
		const at = this.offsets;
		if (!this.drawn || !at || !this.data) return -1;
		const j = nearestSegment(this.data, this.count, STRIDE, x, y, tol);
		if (j < 0) return -1;
		// The stroke whose segments hold j: at[k] <= j < at[k + 1].
		let lo = 0;
		let hi = this.drawn.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (at[mid]! <= j) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	}

	/**
	 * Tessellate these paths ahead of their first draw (within `budgetMs`; false: more to
	 * do), keeping what's cached: a hidden map's edges are ready when it shows.
	 */
	warm(ds: Iterable<string>, budgetMs: number): boolean {
		if (!this.ok) return true;
		const t0 = performance.now();
		for (const d of ds) {
			if (this.tess.has(d)) continue;
			if (performance.now() - t0 > budgetMs) return false;
			this.tess.set(d, segmentsOf(tessellate(d)));
		}
		return true;
	}

	/** Draw at a view (CSS px translate + scale) on a canvas of cssW × cssH at dpr. */
	draw(view: { x: number; y: number; k: number }, cssW: number, cssH: number, dpr: number): void {
		if (!this.ok) return;
		const gl = this.gl!;
		const w = Math.round(cssW * dpr);
		const h = Math.round(cssH * dpr);
		if (this.canvas.width !== w || this.canvas.height !== h) {
			this.canvas.width = w;
			this.canvas.height = h;
		}
		gl.viewport(0, 0, w, h);
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (this.count === 0) return;
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		gl.useProgram(this.prog);
		gl.uniform3f(this.uView, view.x, view.y, view.k);
		gl.uniform2f(this.uSize, cssW, cssH);
		gl.uniform1f(this.uSw, 1 / view.k);
		gl.bindVertexArray(this.vao);
		gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
		gl.bindVertexArray(null);
	}

	/** Segments in the current draw (the e2e and the bench read it). */
	get segments(): number {
		return this.count;
	}

	dispose(): void {
		this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
	}
}
