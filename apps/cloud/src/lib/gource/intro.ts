// The Gource sphere's entry (SPEC-CLOUD "Gource mode"): a short intro when
// the scene opens. The vault core appears, the shells assemble outward from
// the core, the concepts settle onto them, and the edges and arcs fade
// in last. Any input skips it; reduced motion has none. Pure: the renderer
// reads `introFrame(elapsed)` each frame.

/** The intro's length (ms). */
export const INTRO_MS = 1500;

export interface IntroFrame {
	/** The vault mark's scale and opacity (0–1). */
	vault: number;
	/** Per live shell, core first: radius scale, eased out from a seed (none once done: 1). */
	shellScale: readonly number[];
	/** Per live shell: how far its concepts have appeared (0–1; none once done: 1). */
	shellAlpha: readonly number[];
	/** Tree edges, arcs and beams (0–1). */
	edges: number;
	/** Camera distance multiplier (flies in from further out). */
	distance: number;
	done: boolean;
}

export const DONE: IntroFrame = { vault: 1, shellScale: [], shellAlpha: [], edges: 1, distance: 1, done: true };

/** Ease-out cubic. */
export const easeOut = (x: number): number => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);

/** Progress through [a, b] of the intro (0–1), eased out. */
const phase = (u: number, a: number, b: number): number => easeOut((u - a) / (b - a));

/** The intro at `elapsed` ms (≥ INTRO_MS: done) over `shells` live shells. */
export function introFrame(elapsed: number, shells: number, duration = INTRO_MS): IntroFrame {
	if (!(elapsed < duration)) return DONE;
	const u = Math.max(0, elapsed / duration);
	const vault = phase(u, 0, 0.22);
	// Shells start one after another (core first) and overlap a little.
	// The last always starts at 0.38, so the intro is as long whatever the depth.
	const len = 0.42;
	const p = Array.from({ length: shells }, (_, i) => {
		const s = 0.1 + (0.28 * i) / Math.max(1, shells - 1);
		return phase(u, s, s + len);
	});
	return {
		vault,
		shellScale: p.map((x) => 0.35 + 0.65 * x),
		shellAlpha: p,
		edges: phase(u, 0.72, 1),
		distance: 1 + 0.35 * (1 - easeOut(u)),
		done: false,
	};
}
