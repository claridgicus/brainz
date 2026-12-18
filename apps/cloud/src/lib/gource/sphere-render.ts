// The Gource sphere's renderer (SPEC-CLOUD "Gource mode"; decision-gource-
// sphere): WebGL through three.js. Every concept is one vertex of a single
// point cloud (per-vertex colour, size and alpha, updated in place), the tree
// edges one line set, the shells faint wire spheres; the click view draws
// arcs from the focused concept to each direct link. Labels, actor tags and
// the exported video's HUD draw on a 2D overlay canvas above the WebGL one.

import * as THREE from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { glimmerOf, isSoftwareRenderer } from "./glimmer";
import { DONE, introFrame, type IntroFrame } from "./intro";
import { DARK, sceneColor, withAlpha } from "./palette";
import { SHELL_NAMES, SHELL_RADII, type Shell, type SpherePoint } from "./sphere-layout";
import type { Playhead, SceneEvent } from "./timeline";
import { discBottomY } from "./scene";

/** An actor ready to draw: its world position is animated by the caller. */
export interface SphereActor {
	name: string;
	pos: THREE.Vector3;
	beamTo: string | null;
	verb: string | null;
	alpha: number;
	person: boolean;
	followed: boolean;
}

export interface SphereFrame {
	playhead: Playhead;
	actors: readonly SphereActor[];
	pulseWindow: number;
	hoverId: string | null;
	selectedId: string | null;
	/** The click view's centre: its links light up as arcs, the rest dims. */
	focusId: string | null;
	now: number;
	burnIn?: { title: string; subtitle: string; counters: Array<[string, string]>; note?: string | null } | null;
}

// The scene's colours are Autopsy Plate's sRGB tokens, written straight to
// the framebuffer by our own shaders: no linear conversion (it would darken them).
THREE.ColorManagement.enabled = false;

/** Most pulses drawn per frame (the newest win). */
export const MAX_PULSES = 160;
const FOV = 42;
/** The longest the first frame waits for the shaders to compile (see warm()). */
const WARM_TIMEOUT_MS = 2000;
const OUTER = SHELL_RADII[2];

// Points are crisp discs (an anti-aliased edge one device pixel wide, at any
// zoom or DPR), with a faint glimmer for referenced concepts: a soft halo and a
// lift whose strength (`glim`) and pace (`gfreq`) follow the in-degree, each
// on its own phase (`gphase`). `motion` 0 (reduced motion) holds the glimmer
// at a static brightness. During the entry each shell's points scale out from
// the centre (`shellScale`). `halo` 0 (a software renderer) draws every disc at
// its own size, no halo. A point too faint to show (alpha < 1/255: unborn, or
// on a shell the camera is inside) is clipped before it reaches a pixel.
const POINT_VS = `
#define DISC 0.34
attribute float size;
attribute float alpha;
attribute vec3 tint;
attribute float shell;
attribute float glim;
attribute float gfreq;
attribute float gphase;
varying vec3 vTint;
varying float vAlpha;
varying float vSize;
varying float vDisc;
varying float vGlow;
uniform float scale;
uniform float dpr;
uniform float time;
uniform float motion;
uniform vec3 shellScale;
uniform float halo;
void main() {
	vTint = tint;
	vAlpha = alpha;
	if (alpha < 0.004) {
		gl_PointSize = 0.0;
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	float k = shell < 0.5 ? shellScale.x : shell < 1.5 ? shellScale.y : shellScale.z;
	vec4 mv = modelViewMatrix * vec4(position * k, 1.0);
	// The twinkle: a slow swell with a sharper crest, never in step with a neighbour.
	float w = 0.5 + 0.5 * sin(time * gfreq * 6.2831853 + gphase);
	float tw = mix(0.5, w * w * (0.6 + 0.4 * sin(time * gfreq * 2.71 + gphase * 1.7)), motion);
	vGlow = glim * tw;
	// The disc is the old glow's visible core (a third of its sprite), so sizes read as before.
	float disc = max(1.6 * dpr, DISC * size * scale / -mv.z);
	// Room for the halo around a glimmering disc; a plain disc is drawn at its own size.
	float room = 1.0 + 1.6 * glim * halo;
	gl_PointSize = disc * room;
	vSize = gl_PointSize;
	vDisc = 1.0 / room;
	gl_Position = projectionMatrix * mv;
}`;
// Computed, not sampled: a texture sampled across a point sprite picks a mip
// level from gl_PointCoord's derivatives and can come out empty.
const POINT_FS = `
varying vec3 vTint;
varying float vAlpha;
varying float vSize;
varying float vDisc;
varying float vGlow;
void main() {
	float d = length(gl_PointCoord - 0.5) * 2.0;
	if (d > 1.0) discard;
	// One device pixel of anti-aliasing at the disc's edge (d spans 2 over the sprite).
	float px = 2.0 / vSize;
	float disc = 1.0 - smoothstep(vDisc - px, vDisc + px * 0.5, d);
	// The glimmer: a faint halo outside the disc, and a lift of the disc itself.
	float out_ = max(0.0, d - vDisc) / max(1e-3, 1.0 - vDisc);
	float halo = vGlow * 0.42 * pow(1.0 - out_, 3.0) * step(vDisc, d);
	vec3 col = vTint * (0.9 + 0.25 * vGlow) + vGlow * 0.12;
	float a = max(disc, halo);
	gl_FragColor = vec4(mix(vTint, col, disc), a * vAlpha);
}`;
// CULL_FAINT (the tree edges, whose two ends always share an alpha): an edge too
// faint to show (alpha < 1/255) is clipped whole. Flown inside a shell, its
// thousands of faded edges would otherwise still be rasterised across the
// screen. Beams fade along their length, so they keep both ends.
const LINE_VS = `
attribute float alpha;
attribute vec3 tint;
varying vec3 vTint;
varying float vAlpha;
void main() {
	vTint = tint;
	vAlpha = alpha;
#ifdef CULL_FAINT
	if (alpha < 0.004) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
#endif
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const LINE_FS = `
varying vec3 vTint;
varying float vAlpha;
void main() { gl_FragColor = vec4(vTint, vAlpha); }`;


/** The WebGL renderer's name (UNMASKED_RENDERER_WEBGL), from a throwaway context; null if hidden. */
function glRendererName(): string | null {
	try {
		const gl = document.createElement("canvas").getContext("webgl2");
		if (!gl) return null;
		const info = gl.getExtension("WEBGL_debug_renderer_info");
		const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
		gl.getExtension("WEBGL_lose_context")?.loseContext();
		return name;
	} catch {
		return null;
	}
}

/** Is WebGL available here? (The page falls back to Radial when not.) */
export function hasWebGL(): boolean {
	if (typeof document === "undefined") return false;
	try {
		const c = document.createElement("canvas");
		return !!(c.getContext("webgl2") ?? c.getContext("webgl"));
	} catch {
		return false;
	}
}

/** Label boxes, first come first served. */
class Boxes {
	private b: Array<[number, number, number, number]> = [];
	claim(x: number, y: number, w: number, h: number): boolean {
		for (const [bx, by, bw, bh] of this.b) if (bx < x + w && x < bx + bw && by < y + h && y < by + bh) return false;
		this.b.push([x, y, w, h]);
		return true;
	}
}

export class SphereRenderer {
	readonly renderer: THREE.WebGLRenderer;
	readonly scene = new THREE.Scene();
	readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 200);
	/** Everything that rotates with the sphere. */
	readonly world = new THREE.Group();
	private readonly overlay: CanvasRenderingContext2D;
	private points: SpherePoint[] = [];
	private index = new Map<string, number>();
	private palette: Record<string, string> = {};
	private pointGeo = new THREE.BufferGeometry();
	private lineGeo = new THREE.BufferGeometry();
	private pointObj: THREE.Points | null = null;
	private lineObj: THREE.LineSegments | null = null;
	/** Per point: the line-vertex index of its tree edge (child end), or -1. */
	private edgeOf: Int32Array = new Int32Array(0);
	private readonly shellWires: THREE.LineSegments[] = [];
	private readonly arcs = new THREE.Group();
	/** The click view's arcs: tree links and cross links, one batched draw each, materials made once. */
	private readonly arcTree: LineSegments2;
	private readonly arcCross: LineSegments2;
	/** Per point: when it is born (ms; Infinity never), for the timeline `bornFor`. */
	private bornAt: Float64Array = new Float64Array(0);
	private bornFor: unknown = null;
	/** Point indices of the core shell (domains): the labels the overlay always considers. */
	private coreIdx: number[] = [];
	/** Beam buffers, grown as needed (never reallocated per frame). */
	private beamCap = 0;
	/** Label widths by font and text: measureText once, not every frame. */
	private readonly textW = new Map<string, number>();
	/** Projection scratch: the world → clip matrix. */
	private readonly mvp = new THREE.Matrix4();
	/** Shaders compiled (compileAsync) before the first frame, so the entry doesn't hitch. */
	private ready = true;
	private introPending = false;
	/** Did last frame swell any pulses (their attributes then need re-uploading)? */
	private pulsed = false;
	private beamsDrawn = 0;
	private readonly beamTmp = new THREE.Vector3();
	private readonly beamColor = new THREE.Color();
	/** Scratch for the overlay's sorted domain labels. */
	private readonly coreOrder: number[] = [];
	private arcsFor: string | null = null;
	private readonly beams: THREE.LineSegments;
	private readonly beamGeo = new THREE.BufferGeometry();
	private readonly pointMat: THREE.ShaderMaterial;
	private vault: THREE.Sprite | null = null;
	private width = 1;
	private height = 1;
	/** Camera distance from the centre, and its eased target. */
	distance = 12;
	private targetDistance = 12;
	private targetQuat: THREE.Quaternion | null = null;
	/** Camera pan (screen-aligned, world units at the centre), and its eased target. */
	private pan = new THREE.Vector2(0, 0);
	private targetPan = new THREE.Vector2(0, 0);
	private readonly raycaster = new THREE.Raycaster();
	private readonly projected = new THREE.Vector3();
	private screen: Float32Array = new Float32Array(0);
	rootLabel = "Vault";
	/** Screen rects (the HUD's boxes) labels, tags and orbs keep out of. */
	avoid: Array<{ x: number; y: number; w: number; h: number }> = [];
	/** The click view's shell (the depth buttons show it), null outside the click view. */
	private focusShell: Shell | null = null;
	/** Frames drawn (the bench reads it). */
	frames = 0;
	/**
	 * A CPU rasteriser (SwiftShader, llvmpipe: CI and GPU-less boxes): no MSAA
	 * and no glimmer halo, so a frame costs a fraction of the pixels.
	 */
	readonly softwareGL: boolean;
	/** Reduced motion: no entry intro, and the glimmer holds still. */
	reducedMotion = false;
	/** When the entry intro started (performance.now), or null once done or skipped. */
	private introStart: number | null = null;
	private intro: IntroFrame = DONE;

	constructor(
		readonly canvas: HTMLCanvasElement,
		readonly overlayCanvas: HTMLCanvasElement,
	) {
		this.softwareGL = isSoftwareRenderer(glRendererName());
		this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !this.softwareGL, alpha: false, preserveDrawingBuffer: false });
		this.renderer.setClearColor(0x070707, 1);
		this.overlay = overlayCanvas.getContext("2d")!;
		this.scene.add(this.world);
		this.pointMat = new THREE.ShaderMaterial({
			uniforms: {
				scale: { value: 300 },
				dpr: { value: 1 },
				time: { value: 0 },
				motion: { value: 1 },
				shellScale: { value: new THREE.Vector3(1, 1, 1) },
				halo: { value: this.softwareGL ? 0 : 1 },
			},
			vertexShader: POINT_VS,
			fragmentShader: POINT_FS,
			transparent: true,
			depthWrite: false,
			// Normal blending keeps each disc its own colour (additive piled dense shells up to white).
			blending: THREE.NormalBlending,
		});
		SHELL_RADII.forEach((r) => {
			const wire = new THREE.LineSegments(
				new THREE.WireframeGeometry(new THREE.SphereGeometry(r, 40, 20)),
				new THREE.LineBasicMaterial({ color: 0x2b2a28, transparent: true, opacity: 0.18, depthWrite: false }),
			);
			this.shellWires.push(wire);
			this.world.add(wire);
		});
		const arcMat = (hex: string, width: number) =>
			// LineMaterial encodes its output to sRGB; colour management is off, so hand it the
			// token in linear space or it comes out one sRGB step too pale.
			new LineMaterial({ color: new THREE.Color(hex).convertSRGBToLinear(), linewidth: width, transparent: true, opacity: 0.92, depthWrite: false });
		// Thick, normally blended arcs: saturated pink (tree links) and violet (cross links), as in mock C.
		this.arcTree = new LineSegments2(new LineSegmentsGeometry(), arcMat(DARK.accent, 2.6));
		this.arcCross = new LineSegments2(new LineSegmentsGeometry(), arcMat("#a594f9", 2));
		for (const a of [this.arcTree, this.arcCross]) {
			a.frustumCulled = false;
			a.visible = false;
			this.arcs.add(a);
		}
		this.world.add(this.arcs);
		this.beams = new THREE.LineSegments(
			this.beamGeo,
			new THREE.ShaderMaterial({ vertexShader: LINE_VS, fragmentShader: LINE_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }),
		);
		this.scene.add(this.beams);
		this.world.rotation.set(0.38, -0.5, 0.06);
	}

	/**
	 * The centre node is the vault's project (decision-vault-core-favicon-or-
	 * name): its favicon crisp on a dark disc, the vault name beneath; with no
	 * icon (`null`), just the vault name, centred in condensed caps.
	 */
	setCore(img: HTMLImageElement | null): void {
		if (this.vault) {
			this.world.remove(this.vault);
			this.vault.material.map?.dispose();
			this.vault.material.dispose();
			this.vault = null;
		}
		if (!img || !img.complete || img.naturalWidth === 0) return;
		const c = document.createElement("canvas");
		c.width = c.height = 256;
		const g = c.getContext("2d")!;
		const bloom = g.createRadialGradient(128, 128, 60, 128, 128, 128);
		bloom.addColorStop(0, withAlpha(DARK.shell, 0.35));
		bloom.addColorStop(1, withAlpha(DARK.shell, 0));
		g.fillStyle = bloom;
		g.fillRect(0, 0, 256, 256);
		g.beginPath();
		g.arc(128, 128, 84, 0, Math.PI * 2);
		g.fillStyle = "#111111";
		g.fill();
		g.lineWidth = 3;
		g.strokeStyle = DARK.shell;
		g.stroke();
		// The icon at its own aspect, inside the disc, smoothed (most favicons are small rasters).
		const ar = img.naturalWidth / Math.max(1, img.naturalHeight);
		const box = 104;
		const [w, h] = ar >= 1 ? [box, box / ar] : [box * ar, box];
		g.imageSmoothingEnabled = true;
		g.imageSmoothingQuality = "high";
		try {
			g.drawImage(img, 128 - w / 2, 128 - h / 2, w, h);
		} catch {
			return; // an image the canvas can't draw: the name stands in
		}
		const tex = new THREE.CanvasTexture(c);
		tex.colorSpace = THREE.SRGBColorSpace;
		tex.anisotropy = 4;
		this.vault = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
		this.vault.scale.set(0.85, 0.85, 0.85);
		this.world.add(this.vault);
	}

	/**
	 * Screen y (CSS px) of the centre disc's bottom edge, or null without an
	 * icon. The sprite is `vault.scale` world units wide and its disc fills
	 * 84/128 of that half-width (see setCore); it faces the camera, so the edge
	 * is projected at the vault's view-space depth (`discBottomY`), which holds
	 * off-axis too (after a zoom toward the pointer).
	 */
	coreBottomY(height = this.height): number | null {
		if (!this.vault) return null;
		const r = (this.vault.scale.x / 2) * (84 / 128);
		this.camera.updateMatrixWorld();
		const c = new THREE.Vector3(0, 0, 0).applyMatrix4(this.world.matrixWorld).applyMatrix4(this.camera.matrixWorldInverse);
		return discBottomY(c, r, FOV, height);
	}

	/** Does the centre show an icon (else the vault name alone)? */
	get hasCoreIcon(): boolean {
		return this.vault !== null;
	}

	resize(width: number, height: number, dpr: number): void {
		this.width = Math.max(1, width);
		this.height = Math.max(1, height);
		this.renderer.setPixelRatio(dpr);
		this.renderer.setSize(this.width, this.height, false);
		this.overlayCanvas.width = Math.round(this.width * dpr);
		this.overlayCanvas.height = Math.round(this.height * dpr);
		this.camera.aspect = this.width / this.height;
		this.camera.updateProjectionMatrix();
		// gl_PointSize is in device pixels: scale by the DPR so a point is the same size on every screen.
		this.pointMat.uniforms["scale"]!.value = this.height * 0.42 * dpr;
		this.pointMat.uniforms["dpr"]!.value = dpr;
		for (const a of [this.arcTree, this.arcCross]) a.material.resolution.set(this.width, this.height);
		const fit = this.fitDistance();
		if (this.targetQuat === null && Math.abs(this.targetDistance - fit) > 0.01 && this.distance >= this.targetDistance - 0.01) this.targetDistance = fit;
	}

	/** The distance that frames the outer shell. */
	fitDistance(): number {
		const half = ((FOV / 2) * Math.PI) / 180;
		const fov = Math.min(half, Math.atan(Math.tan(half) * this.camera.aspect));
		return (OUTER * 1.12) / Math.sin(fov);
	}

	// ------------------------------------------------------------ entry intro
	/** Play the entry intro from `now` (performance.now); none with reduced motion. */
	startIntro(now: number): void {
		this.introStart = this.reducedMotion ? null : now;
		this.intro = this.introStart === null ? DONE : introFrame(0);
		// Shaders still compiling: the intro's clock starts with the first frame drawn.
		this.introPending = this.introStart !== null && !this.ready;
	}
	/** Any input: jump to the intro's end. */
	skipIntro(): void {
		this.introStart = null;
		this.introPending = false;
		this.intro = DONE;
	}
	/** Is the entry intro still playing? */
	get introPlaying(): boolean {
		return this.introStart !== null;
	}

	/** Load a scene (new layout, palette or in-degrees). */
	setScene(points: readonly SpherePoint[], palette: Record<string, string>, inDegree: ReadonlyMap<string, number> = new Map()): void {
		this.points = [...points];
		this.index = new Map(this.points.map((p, i) => [p.id, i]));
		this.palette = palette;
		this.screen = new Float32Array(this.points.length * 3);
		const n = this.points.length;
		const pos = new Float32Array(n * 3);
		const tint = new Float32Array(n * 3);
		const shell = new Float32Array(n);
		const glim = new Float32Array(n);
		const gfreq = new Float32Array(n);
		const gphase = new Float32Array(n);
		const c = new THREE.Color();
		this.points.forEach((p, i) => {
			pos.set([p.x, p.y, p.z], i * 3);
			c.set(sceneColor(p.type, palette));
			tint.set([c.r, c.g, c.b], i * 3);
			shell[i] = p.shell;
			const g = glimmerOf(p.id, inDegree.get(p.id) ?? 0);
			glim[i] = g.amp;
			gfreq[i] = g.freq;
			gphase[i] = g.phase;
		});
		this.pointGeo.dispose();
		this.pointGeo = new THREE.BufferGeometry();
		this.pointGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
		this.pointGeo.setAttribute("tint", new THREE.BufferAttribute(tint, 3));
		this.pointGeo.setAttribute("shell", new THREE.BufferAttribute(shell, 1));
		this.pointGeo.setAttribute("glim", new THREE.BufferAttribute(glim, 1));
		this.pointGeo.setAttribute("gfreq", new THREE.BufferAttribute(gfreq, 1));
		this.pointGeo.setAttribute("gphase", new THREE.BufferAttribute(gphase, 1));
		this.pointGeo.setAttribute("size", new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
		this.pointGeo.setAttribute("alpha", new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
		this.pointGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), OUTER * 1.2);
		if (this.pointObj) this.world.remove(this.pointObj);
		this.pointObj = new THREE.Points(this.pointGeo, this.pointMat);
		this.world.add(this.pointObj);

		// Tree edges: a segment from each concept to its parent (the vault at 0,0,0).
		const withParent = this.points.filter((p) => p.parent !== null);
		const lp = new Float32Array(withParent.length * 6);
		const lt = new Float32Array(withParent.length * 6);
		this.edgeOf = new Int32Array(n).fill(-1);
		withParent.forEach((p, k) => {
			const q = p.parent === "@vault" ? { x: 0, y: 0, z: 0 } : (this.points[this.index.get(p.parent!) ?? -1] ?? { x: 0, y: 0, z: 0 });
			lp.set([p.x, p.y, p.z, q.x, q.y, q.z], k * 6);
			c.set(p.parent === "@vault" ? DARK.shell : sceneColor(p.type, palette));
			lt.set([c.r, c.g, c.b, c.r, c.g, c.b], k * 6);
			this.edgeOf[this.index.get(p.id)!] = k * 2;
		});
		this.lineGeo.dispose();
		this.lineGeo = new THREE.BufferGeometry();
		this.lineGeo.setAttribute("position", new THREE.BufferAttribute(lp, 3));
		this.lineGeo.setAttribute("tint", new THREE.BufferAttribute(lt, 3));
		this.lineGeo.setAttribute("alpha", new THREE.BufferAttribute(new Float32Array(withParent.length * 2), 1).setUsage(THREE.DynamicDrawUsage));
		this.lineGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), OUTER * 1.2);
		if (this.lineObj) this.world.remove(this.lineObj);
		this.lineObj = new THREE.LineSegments(
			this.lineGeo,
			new THREE.ShaderMaterial({ vertexShader: LINE_VS, fragmentShader: LINE_FS, defines: { CULL_FAINT: "" }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }),
		);
		// Under the discs: the edges draw first, so no line streaks across a point.
		this.lineObj.renderOrder = -1;
		this.world.add(this.lineObj);
		this.arcsFor = "\u0000"; // rebuild arcs against the new scene
		this.coreIdx = [];
		this.points.forEach((p, i) => p.shell === 0 && this.coreIdx.push(i));
		this.bornFor = null;
	}

	/**
	 * Compile every shader the scene uses (points, edges, wires, arcs, beams)
	 * without blocking, where the browser can (KHR_parallel_shader_compile);
	 * draw() holds the first frame, and the entry intro's clock, until then.
	 */
	async warm(): Promise<void> {
		this.ready = false;
		const shown = [this.arcTree.visible, this.arcCross.visible];
		this.arcTree.visible = this.arcCross.visible = true;
		try {
			// Never wait forever (a lost context can leave compileAsync polling): draw after 2s regardless.
			await Promise.race([this.renderer.compileAsync(this.scene, this.camera), new Promise((r) => setTimeout(r, WARM_TIMEOUT_MS))]);
		} catch {
			/* compile on first draw instead */
		} finally {
			[this.arcTree.visible, this.arcCross.visible] = shown as [boolean, boolean];
			this.ready = true;
		}
	}

	/** Is point `i` born at the playhead? (A per-point table, not a map lookup per point per frame.) */
	private born(i: number, ph: Playhead): boolean {
		if (this.bornFor !== ph.timeline) {
			const born = ph.timeline.born;
			this.bornAt = new Float64Array(this.points.length);
			for (let k = 0; k < this.points.length; k++) this.bornAt[k] = born.get(this.points[k]!.id) ?? Number.POSITIVE_INFINITY;
			this.bornFor = ph.timeline;
		}
		return this.bornAt[i]! <= ph.t;
	}

	point(id: string): SpherePoint | null {
		const i = this.index.get(id);
		return i === undefined ? null : this.points[i]!;
	}

	/** A concept's position in the scene (after the sphere's rotation). */
	worldPos(id: string, out = new THREE.Vector3()): THREE.Vector3 | null {
		if (id === "@vault") return out.set(0, 0, 0);
		const p = this.point(id);
		if (!p) return null;
		return out.set(p.x, p.y, p.z).applyQuaternion(this.world.quaternion);
	}

	// ------------------------------------------------------------ navigation
	/** Drag to rotate (screen px). */
	rotateBy(dx: number, dy: number): void {
		this.targetQuat = null;
		const qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dx * 0.006);
		const qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), dy * 0.006);
		this.world.quaternion.premultiply(qx).premultiply(qy);
	}
	/** Right-drag to pan (screen px). */
	panBy(dx: number, dy: number): void {
		const unit = (2 * this.distance * Math.tan(((FOV / 2) * Math.PI) / 180)) / this.height;
		this.pan.x -= dx * unit;
		this.pan.y += dy * unit;
		this.targetPan.x -= dx * unit;
		this.targetPan.y += dy * unit;
	}
	/**
	 * The scene point under a screen point (CSS px), for zooming about the
	 * pointer: the concept `hoverId` when given, else where the ray through the
	 * pointer meets the outermost shell the camera is outside of, else the
	 * focal plane through the centre (z = 0).
	 */
	anchorAt(sx: number, sy: number, hoverId: string | null = null): THREE.Vector3 {
		this.camera.updateMatrixWorld();
		// Anchors closer than this to the camera are passed through, so scrolling flies on inward.
		const near = 0.6;
		if (hoverId) {
			const p = this.worldPos(hoverId);
			if (p && p.distanceTo(this.camera.position) > near) return p;
		}
		this.raycaster.setFromCamera(new THREE.Vector2((sx / this.width) * 2 - 1, 1 - (sy / this.height) * 2), this.camera);
		const ray = this.raycaster.ray;
		const camR = this.camera.position.length();
		const hit = new THREE.Vector3();
		for (const r of [...SHELL_RADII].reverse()) {
			if (r >= camR * 0.98) continue;
			if (ray.intersectSphere(new THREE.Sphere(new THREE.Vector3(), r), hit) && hit.distanceTo(ray.origin) > near) return hit;
		}
		// The focal plane: where the ray crosses z = 0 (the camera always looks down -z).
		const dz = ray.direction.z;
		const k = dz < -1e-6 ? -ray.origin.z / dz : this.distance;
		return ray.at(k, hit);
	}
	/** Where a scene point is on screen (CSS px, after the current camera). */
	toScreen(p: THREE.Vector3): { x: number; y: number } {
		this.camera.updateMatrixWorld();
		this.projected.copy(p).project(this.camera);
		return { x: ((this.projected.x + 1) / 2) * this.width, y: ((1 - this.projected.y) / 2) * this.height };
	}
	/**
	 * Scroll to fly in or out (deltaY > 0 = out), toward the pointer: the
	 * camera dollies along the ray through `anchor` (`anchorAt`), so the point
	 * under the pointer holds its place on screen. Without an anchor it flies
	 * along the view axis. Zooming never recentres.
	 */
	zoomBy(deltaY: number, anchor: THREE.Vector3 | null = null): void {
		let next = Math.max(0.6, Math.min(this.fitDistance() * 1.8, this.targetDistance * Math.exp(deltaY * 0.0012)));
		// Never dolly past the anchor (the view would flip).
		if (anchor) next = Math.max(next, Math.min(this.targetDistance, anchor.z + 0.3));
		if (!anchor || anchor.z >= this.targetDistance - 1e-3) {
			// The pan is in world units: scale it with the distance so a pan's place on screen holds.
			this.targetPan.multiplyScalar(next / this.targetDistance);
			this.targetDistance = next;
			return;
		}
		// A homothety about the anchor: camera' = anchor + (camera - anchor) · s. The camera
		// keeps looking down -z, so the anchor stays on the same pixel all the way (the
		// distance and pan ease together, by the same factor, in step()).
		const s = (next - anchor.z) / (this.targetDistance - anchor.z);
		this.targetPan.set(anchor.x + (this.targetPan.x - anchor.x) * s, anchor.y + (this.targetPan.y - anchor.y) * s);
		this.targetDistance = next;
	}
	/** Fly to the distance that shows `shell` (2 = the whole sphere). */
	flyToShell(shell: Shell): void {
		this.targetPan.set(0, 0);
		this.targetDistance = shell === 2 ? this.fitDistance() : SHELL_RADII[(shell + 1) as 1 | 2] * 0.92;
	}
	/** Turn the sphere so `id` faces the camera, and fly in to its shell. */
	face(id: string): void {
		const p = this.point(id);
		if (!p) return;
		const dir = new THREE.Vector3(p.x, p.y, p.z).normalize();
		// Face the camera, tipped up a little so the concept sits above the vault, not on it.
		const facing = new THREE.Quaternion().setFromUnitVectors(dir, new THREE.Vector3(0, 0, 1));
		this.targetQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.42).multiply(facing);
		// One shell in: closer than the whole-sphere fit (the outer shells fade in draw()).
		this.targetDistance = this.fitDistance() * (p.shell === 2 ? 0.8 : 0.66);
		this.targetPan.set(0, 0);
	}
	/** Back out to the whole sphere. */
	unfocus(): void {
		this.targetQuat = null;
		this.targetPan.set(0, 0);
		this.targetDistance = this.fitDistance();
	}
	/** Which shell the camera is looking at (for the depth buttons). */
	shellInView(): Shell {
		if (this.focusShell !== null) return this.focusShell;
		if (this.distance > OUTER * 1.05) return 2;
		if (this.distance > SHELL_RADII[1] * 1.02) return 1;
		return 0;
	}
	/** Follow a world point (an actor): keep it near the centre. */
	follow(p: THREE.Vector3 | null, dt: number): void {
		if (!p) return;
		const f = 1 - Math.pow(0.5, dt / 400);
		this.targetPan.x += (p.x - this.targetPan.x) * f * 0.5;
		this.targetPan.y += (p.y - this.targetPan.y) * f * 0.5;
	}

	private step(dt: number): void {
		const f = 1 - Math.pow(0.5, dt / 260);
		this.distance += (this.targetDistance - this.distance) * f;
		// The pan eases by the same factor, so a zoom about the pointer stays a homothety.
		this.pan.lerp(this.targetPan, f);
		if (this.targetQuat) {
			this.world.quaternion.slerp(this.targetQuat, f);
			if (this.world.quaternion.angleTo(this.targetQuat) < 0.002) this.world.quaternion.copy(this.targetQuat);
		}
		this.camera.position.set(this.pan.x, this.pan.y, this.distance * this.intro.distance);
		this.camera.lookAt(this.pan.x, this.pan.y, 0);
	}

	/** Opacity of a shell at the current camera distance: shells the camera is inside fade. */
	private shellFade(shell: Shell): number {
		const r = SHELL_RADII[shell];
		// From the centre, not along the view axis: a zoom toward the pointer pans as it flies.
		const d = Math.hypot(this.pan.x, this.pan.y, this.distance);
		return Math.max(0.06, Math.min(1, (d - r * 0.98) / (r * 0.5)));
	}

	// ------------------------------------------------------------ picking
	/** The grown concept under a screen point, nearest the camera first. */
	pick(sx: number, sy: number, ph: Playhead): string | null {
		let best: string | null = null;
		let bestScore = Number.POSITIVE_INFINITY;
		// Mid-intro the points aren't where they settle (any input skips it anyway).
		if (this.introStart !== null) return null;
		const fade = [this.shellFade(0), this.shellFade(1), this.shellFade(2)];
		for (let i = 0; i < this.points.length; i++) {
			const p = this.points[i]!;
			if (fade[p.shell]! < 0.3 || !this.born(i, ph)) continue;
			const x = this.screen[i * 3]!, y = this.screen[i * 3 + 1]!, z = this.screen[i * 3 + 2]!;
			if (z > 1) continue;
			const d = Math.hypot(x - sx, y - sy);
			const reach = p.shell === 0 ? 14 : p.shell === 1 ? 10 : 7;
			if (d > reach) continue;
			const score = d + z * 20;
			if (score < bestScore) (bestScore = score), (best = p.id);
		}
		return best;
	}

	// ------------------------------------------------------------ draw
	private buildArcs(focus: string | null, neighbours: ReadonlySet<string>, treeLinks: ReadonlySet<string>): void {
		if (this.arcsFor === focus) return;
		this.arcsFor = focus;
		this.arcNeighbours = focus ? neighbours : new Set();
		const f = focus ? this.point(focus) : null;
		const tree: number[] = [];
		const cross: number[] = [];
		if (f) {
			const a = new THREE.Vector3(f.x, f.y, f.z);
			const b = new THREE.Vector3();
			const mid = new THREE.Vector3();
			const lift = new THREE.Vector3();
			const p = new THREE.Vector3();
			for (const id of neighbours) {
				const q = id === "@vault" ? { x: 0, y: 0, z: 0 } : this.point(id);
				if (!q) continue;
				b.set(q.x, q.y, q.z);
				mid.copy(a).add(b).multiplyScalar(0.5);
				lift.copy(mid.length() < 1e-3 ? a : mid).normalize().multiplyScalar(Math.max(a.length(), b.length()) * 1.06 + a.distanceTo(b) * 0.16);
				// The quadratic Bézier a → lift → b as 36 segments, each a pair of points.
				const out = treeLinks.has(id) ? tree : cross;
				let px = a.x, py = a.y, pz = a.z;
				for (let k = 1; k <= 36; k++) {
					const t = k / 36, u = 1 - t;
					p.set(u * u * a.x + 2 * u * t * lift.x + t * t * b.x, u * u * a.y + 2 * u * t * lift.y + t * t * b.y, u * u * a.z + 2 * u * t * lift.z + t * t * b.z);
					out.push(px, py, pz, p.x, p.y, p.z);
					px = p.x, py = p.y, pz = p.z;
				}
			}
		}
		for (const [obj, segs] of [[this.arcTree, tree], [this.arcCross, cross]] as const) {
			obj.geometry.dispose();
			obj.geometry = new LineSegmentsGeometry();
			if (segs.length) obj.geometry.setPositions(segs);
			obj.visible = segs.length > 0;
		}
	}

	draw(o: SphereFrame, dt: number, neighbours: ReadonlySet<string>, treeLinks: ReadonlySet<string>): void {
		if (!this.ready) return;
		if (this.introPending) {
			this.introPending = false;
			if (this.introStart !== null) this.introStart = o.now;
		}
		if (this.introStart !== null) {
			this.intro = introFrame(o.now - this.introStart);
			if (this.intro.done) this.introStart = null;
		}
		const intro = this.intro;
		this.step(dt);
		const u = this.pointMat.uniforms;
		u["time"]!.value = (o.now / 1000) % 3600;
		u["motion"]!.value = this.reducedMotion ? 0 : 1;
		(u["shellScale"]!.value as THREE.Vector3).set(...intro.shellScale);
		const ph = o.playhead;
		const size = this.pointGeo.getAttribute("size") as THREE.BufferAttribute;
		const alpha = this.pointGeo.getAttribute("alpha") as THREE.BufferAttribute;
		const lineAlpha = this.lineGeo.getAttribute("alpha") as THREE.BufferAttribute | undefined;
		const focus = o.focusId && this.index.has(o.focusId) ? o.focusId : null;
		this.focusShell = focus ? this.point(focus)!.shell : null;
		const fshell = focus ? this.point(focus)!.shell : 2;
		// Flown in one shell: the shells outside the focused concept's fade back.
		const fades = ([0, 1, 2] as const).map((sh) => this.shellFade(sh) * (focus && sh > fshell ? 0.12 : 1));
		// Only re-upload what changed: a still sphere sends nothing to the GPU.
		let sizeDirty = false, alphaDirty = false, lineDirty = false;
		const sz = size.array as Float32Array, al = alpha.array as Float32Array, la_ = lineAlpha?.array as Float32Array | undefined;
		const pulsed = this.pulsed;
		for (let i = 0; i < this.points.length; i++) {
			const p = this.points[i]!;
			const born = this.born(i, ph);
			const lit = !focus || p.id === focus || neighbours.has(p.id);
			const a = Math.fround(born ? fades[p.shell]! * (lit ? 1 : 0.16) * intro.shellAlpha[p.shell] : 0);
			const s = Math.fround((p.shell === 0 ? 1.5 : p.shell === 1 ? 0.85 : 0.52) * (focus && lit ? 1.4 : 1) * (p.id === o.selectedId || p.id === o.hoverId ? 1.8 : 1));
			if (sz[i] !== s) (sz[i] = s), (sizeDirty = true);
			if (al[i] !== a) (al[i] = a), (alphaDirty = true);
			const e = this.edgeOf[i]!;
			if (la_ && e >= 0) {
				const la = Math.fround(born ? intro.edges * fades[p.shell]! * (focus ? (lit && (p.id === focus || treeLinks.has(p.id)) ? 0.5 : 0.025) : p.shell === 0 ? 0.5 : p.shell === 1 ? 0.13 : 0.06) : 0);
				if (la_[e] !== la) (la_[e] = la), (la_[e + 1] = la), (lineDirty = true);
			}
		}
		// Last frame's pulses changed these; this frame's base values are back, so upload.
		if (pulsed) (sizeDirty = true), (alphaDirty = true);
		// Pulses: touches inside the window swell and brighten, the newest first.
		const stream = ph.timeline.stream;
		const first = ph.recentStart(o.pulseWindow);
		let drawnPulses = 0;
		for (let k = ph.cursor - 1, drawn = 0; k >= first && drawn < MAX_PULSES; k--) {
			const ev: SceneEvent = stream[k]!;
			const i = this.index.get(ev.concept);
			if (i === undefined || !this.born(i, ph)) continue;
			const win = ev.kind === "born" ? o.pulseWindow * 0.45 : o.pulseWindow;
			const f = (ph.t - ev.at) / Math.max(1, win);
			if (f < 0 || f > 1) continue;
			drawn++;
			drawnPulses++;
			size.array[i] = (size.array[i] as number) * (1 + (1 - f) * (ev.kind === "born" ? 0.6 : 1.1));
			alpha.array[i] = Math.min(1, (alpha.array[i] as number) + (1 - f) * 0.4 * intro.shellAlpha[this.points[i]!.shell]);
		}
		this.pulsed = drawnPulses > 0;
		if (sizeDirty || this.pulsed) size.needsUpdate = true;
		if (alphaDirty || this.pulsed) alpha.needsUpdate = true;
		if (lineAlpha && lineDirty) lineAlpha.needsUpdate = true;
		this.shellWires.forEach((w, i) => {
			(w.material as THREE.LineBasicMaterial).opacity = 0.16 * fades[i as Shell]! * intro.shellAlpha[i as Shell];
			w.scale.setScalar(intro.shellScale[i as Shell]);
		});
		if (this.vault) {
			this.vault.scale.setScalar(0.85 * (0.4 + 0.6 * intro.vault));
			this.vault.material.opacity = intro.vault;
		}
		this.buildArcs(focus, neighbours, treeLinks);
		this.arcTree.material.opacity = this.arcCross.material.opacity = 0.92 * intro.edges;

		// Actors' beams (scene space, not rotating with the sphere: actors fly in it).
		// Fixed buffers, grown when a bigger crowd turns up: never a new GPU buffer per frame.
		if (o.actors.length > this.beamCap) {
			this.beamCap = Math.max(32, o.actors.length * 2);
			const v = this.beamCap * 2;
			this.beamGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(v * 3), 3).setUsage(THREE.DynamicDrawUsage));
			this.beamGeo.setAttribute("tint", new THREE.BufferAttribute(new Float32Array(v * 3), 3).setUsage(THREE.DynamicDrawUsage));
			this.beamGeo.setAttribute("alpha", new THREE.BufferAttribute(new Float32Array(v), 1).setUsage(THREE.DynamicDrawUsage));
		}
		const bp = this.beamGeo.getAttribute("position") as THREE.BufferAttribute | undefined;
		const bt = this.beamGeo.getAttribute("tint") as THREE.BufferAttribute | undefined;
		const ba = this.beamGeo.getAttribute("alpha") as THREE.BufferAttribute | undefined;
		let beams = 0;
		if (bp && bt && ba) {
			const tmp = this.beamTmp;
			const c = this.beamColor;
			for (const a of o.actors) {
				if (!a.beamTo || a.alpha <= 0.01) continue;
				const bi = this.index.get(a.beamTo);
				if (bi === undefined || !this.born(bi, ph)) continue;
				const t = this.worldPos(a.beamTo, tmp);
				if (!t) continue;
				c.set(a.person ? DARK.text : DARK.live);
				const v = beams * 2;
				const P = bp.array as Float32Array, T = bt.array as Float32Array, o = v * 3;
				P[o] = a.pos.x, P[o + 1] = a.pos.y, P[o + 2] = a.pos.z, P[o + 3] = t.x, P[o + 4] = t.y, P[o + 5] = t.z;
				T[o] = T[o + 3] = c.r, T[o + 1] = T[o + 4] = c.g, T[o + 2] = T[o + 5] = c.b;
				(ba.array as Float32Array)[v] = 0.95 * a.alpha * intro.edges;
				(ba.array as Float32Array)[v + 1] = 0.2 * a.alpha * intro.edges;
				beams++;
			}
			if (beams || this.beamsDrawn) (bp.needsUpdate = true), (bt.needsUpdate = true), (ba.needsUpdate = true);
		}
		this.beamsDrawn = beams;
		this.beamGeo.setDrawRange(0, beams * 2);

		this.renderer.render(this.scene, this.camera);
		this.frames++;
		fades[0] *= intro.shellAlpha[0];
		fades[1] *= intro.shellAlpha[1];
		fades[2] *= intro.shellAlpha[2];
		this.drawOverlay(o, fades);
	}

	/** Labels, actor orbs and tags, and (recording) the HUD, on the 2D overlay. */
	private drawOverlay(o: SphereFrame, fades: number[]): void {
		const g = this.overlay;
		const w = this.width, h = this.height;
		const dpr = this.overlayCanvas.width / w;
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.clearRect(0, 0, w, h);
		// Project every point once (picking reuses it): one world → clip matrix, inlined.
		this.world.updateMatrixWorld();
		const e = this.mvp.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse).multiply(this.world.matrixWorld).elements;
		const scr = this.screen;
		for (let i = 0; i < this.points.length; i++) {
			const p = this.points[i]!;
			const x = p.x, y = p.y, z = p.z;
			const iw = 1 / (e[3]! * x + e[7]! * y + e[11]! * z + e[15]!);
			scr[i * 3] = ((e[0]! * x + e[4]! * y + e[8]! * z + e[12]!) * iw + 1) * 0.5 * w;
			scr[i * 3 + 1] = (1 - (e[1]! * x + e[5]! * y + e[9]! * z + e[13]!) * iw) * 0.5 * h;
			scr[i * 3 + 2] = (e[2]! * x + e[6]! * y + e[10]! * z + e[14]!) * iw;
		}
		const ph = o.playhead;
		const boxes = new Boxes();
		for (const r of this.avoid) boxes.claim(r.x, r.y, r.w, r.h);
		const inHud = (x: number, y: number, pad: number) => this.avoid.some((r) => x + pad > r.x && x - pad < r.x + r.w && y + pad > r.y && y - pad < r.y + r.h);
		g.textBaseline = "middle";
		g.lineJoin = "round";
		const label = (text: string, x: number, y: number, font: string, color: string): void => {
			g.font = font;
			g.textAlign = "center";
			const tw = this.measure(font, text);
			const cx = Math.max(tw / 2 + 4, Math.min(w - tw / 2 - 4, x));
			if (!boxes.claim(cx - tw / 2 - 3, y - 9, tw + 6, 18)) return;
			g.lineWidth = 4;
			g.strokeStyle = "#070707";
			g.strokeText(text, cx, y);
			g.fillStyle = color;
			g.fillText(text, cx, y);
		};
		// The vault's name first: it always shows.
		this.projected.set(0, 0, 0).project(this.camera);
		// Beneath the icon, or alone at the centre (condensed caps) when there is none.
		const rootX = ((this.projected.x + 1) / 2) * w;
		const rootY = ((1 - this.projected.y) / 2) * h;
		// Beneath the disc at any zoom and anywhere on screen: below its projected bottom edge.
		const discBottom = this.coreBottomY(h);
		if (discBottom !== null) label(this.rootLabel.toUpperCase(), rootX, discBottom + 14, "800 13px Archivo, sans-serif", DARK.text);
		else {
			g.fontStretch = "condensed";
			label(this.rootLabel.toUpperCase(), rootX, rootY, "850 17px Archivo, sans-serif", withAlpha(DARK.text, Math.max(0.05, this.intro.vault)));
			g.fontStretch = "normal";
		}
		// Mid-intro the concepts aren't where they settle yet: their labels and the actors wait.
		if (this.intro.edges < 0.5) {
			if (o.burnIn) this.drawBurnIn(o.burnIn);
			return;
		}
		const at = (id: string): [number, number, number] | null => {
			const i = this.index.get(id);
			if (i === undefined) return null;
			return [this.screen[i * 3]!, this.screen[i * 3 + 1]!, this.screen[i * 3 + 2]!];
		};
		const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
		// The vault, the focused / selected / hovered concepts, then domains (nearest first).
		for (const [id, color] of [
			[o.focusId, DARK.accent],
			[o.selectedId, DARK.accent],
			[o.hoverId, DARK.text],
		] as const) {
			const s = id ? at(id) : null;
			if (s && s[2] < 1 && ph.isBorn(id!)) label(short(this.point(id!)!.title, 40), s[0], s[1] - 16, "700 12.5px Archivo, sans-serif", color);
		}
		// Domains, nearest first (a reused index list: no per-frame arrays).
		if (fades[0]! > 0.3) {
			const order = this.coreOrder;
			order.length = 0;
			for (const i of this.coreIdx) if (scr[i * 3 + 2]! < 1 && this.born(i, ph)) order.push(i);
			order.sort((a, b) => scr[a * 3 + 2]! - scr[b * 3 + 2]!);
			for (const i of order) {
				const p = this.points[i]!;
				if (!o.focusId || this.arcNeighbours.has(p.id)) label(short(p.title, 28).toUpperCase(), scr[i * 3]!, scr[i * 3 + 1]! - 15, "800 12px Archivo, sans-serif", DARK.text);
			}
		}
		if (o.focusId) {
			let n = 0;
			for (const p of this.points) {
				if (n >= 14 || p.id === o.focusId || p.shell === 0) continue;
				if (!this.arcsHas(p.id)) continue;
				const s = at(p.id);
				if (s && s[2] < 1) (label(short(p.title, 30), s[0], s[1] - 13, "500 11px Archivo, sans-serif", DARK.dim), n++);
			}
		}
		// Actors: an orb, a mono tag and a caption (the beam is drawn in WebGL).
		for (const a of o.actors) {
			if (a.alpha <= 0.01) continue;
			this.projected.copy(a.pos).project(this.camera);
			if (this.projected.z > 1) continue;
			const x = ((this.projected.x + 1) / 2) * w, y = ((1 - this.projected.y) / 2) * h;
			if (y < 12 || y > h - 12 || x < 12 || x > w - 12 || inHud(x, y, 12)) continue;
			const hue = a.person ? DARK.text : DARK.live;
			g.globalAlpha = a.alpha;
			const glow = g.createRadialGradient(x, y, 0, x, y, 20);
			glow.addColorStop(0, withAlpha(hue, 0.5));
			glow.addColorStop(1, withAlpha(hue, 0));
			g.fillStyle = glow;
			g.fillRect(x - 20, y - 20, 40, 40);
			g.fillStyle = hue;
			g.beginPath();
			g.arc(x, y, a.person ? 9 : 6, 0, Math.PI * 2);
			g.fill();
			g.strokeStyle = "#070707";
			g.lineWidth = 2;
			g.stroke();
			if (a.person) {
				g.fillStyle = "#111111";
				g.font = "800 10px Archivo, sans-serif";
				g.textAlign = "center";
				g.fillText((a.name.trim()[0] ?? "?").toUpperCase(), x, y + 0.5);
			}
			if (a.followed) {
				g.strokeStyle = DARK.accent;
				g.lineWidth = 1.5;
				g.setLineDash([3, 3]);
				g.beginPath();
				g.arc(x, y, 15, 0, Math.PI * 2);
				g.stroke();
				g.setLineDash([]);
			}
			g.font = "500 10.5px 'Martian Mono', monospace";
			g.textAlign = "left";
			const tw = g.measureText(a.name).width;
			const lx = x + 13 + tw + 10 > w - 4 ? x - 13 - tw - 10 : x + 13;
			if (!boxes.claim(lx - 1, y - 9, tw + 12, 18)) {
				g.globalAlpha = 1;
				continue;
			}
			g.fillStyle = "rgba(11,11,10,0.82)";
			g.fillRect(lx, y - 9, tw + 10, 18);
			g.strokeStyle = withAlpha(hue, 0.45);
			g.lineWidth = 1;
			g.strokeRect(lx + 0.5, y - 8.5, tw + 9, 17);
			g.fillStyle = hue;
			g.fillText(a.name, lx + 5, y + 0.5);
			const target = a.beamTo ? this.point(a.beamTo) : null;
			if (target && a.verb) {
				g.font = "600 11px Archivo, sans-serif";
				const cap = `${a.verb} · ${short(target.title, 30)}`;
				const cw = g.measureText(cap).width;
				const cx = Math.max(4, Math.min(w - cw - 4, lx + 5));
				if (boxes.claim(cx - 2, y + 9, cw + 4, 16)) {
					g.lineWidth = 3;
					g.strokeStyle = "#070707";
					g.strokeText(cap, cx, y + 17);
					g.fillStyle = DARK.dim;
					g.fillText(cap, cx, y + 17);
				}
			}
			g.globalAlpha = 1;
		}
		if (o.burnIn) this.drawBurnIn(o.burnIn);
	}

	private arcsHas(id: string): boolean {
		return (this.arcTree.visible || this.arcCross.visible) && this.arcNeighbours.has(id);
	}

	/** A label's width in its font, measured once (the overlay redraws every frame). */
	private measure(font: string, text: string): number {
		const key = `${font}\u0000${text}`;
		let w = this.textW.get(key);
		if (w === undefined) {
			if (this.textW.size > 4000) this.textW.clear();
			w = this.overlay.measureText(text).width;
			this.textW.set(key, w);
		}
		return w;
	}
	/** The neighbour set the current arcs were built for (labels read it). */
	arcNeighbours: ReadonlySet<string> = new Set();

	private drawBurnIn(b: NonNullable<SphereFrame["burnIn"]>): void {
		const g = this.overlay;
		g.textAlign = "left";
		g.textBaseline = "alphabetic";
		g.fillStyle = DARK.text;
		g.font = "850 48px Archivo, sans-serif";
		g.fillText(b.title.toUpperCase(), 24, 64);
		g.fillStyle = DARK.dim;
		g.font = "500 13px 'Martian Mono', monospace";
		g.fillText(b.subtitle, 24, 88);
		if (b.note) {
			g.fillStyle = DARK.accent;
			g.fillText(b.note, 24, 108);
		}
		let x = this.width - 24;
		g.textAlign = "right";
		for (const [value, name] of [...b.counters].reverse()) {
			g.font = "500 11px 'Martian Mono', monospace";
			const nw = g.measureText(name).width;
			g.fillStyle = DARK.dim;
			g.fillText(name, x, 70);
			g.font = "800 24px Archivo, sans-serif";
			g.fillStyle = DARK.text;
			g.fillText(value, x, 50);
			x -= Math.max(nw, g.measureText(value).width) + 28;
		}
	}

	/** Shell names for the depth buttons. */
	static readonly shellNames = SHELL_NAMES;

	dispose(): void {
		this.pointGeo.dispose();
		this.lineGeo.dispose();
		this.beamGeo.dispose();
		this.renderer.dispose();
	}
}
