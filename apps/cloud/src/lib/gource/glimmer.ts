// The sphere's points (SPEC-CLOUD "Gource mode"): crisp discs, each with a
// faint glimmer whose strength and pace follow how many concepts reference it
// (in-degree), on a log scale and capped. Unreferenced leaves don't glimmer;
// hubs shimmer gently; every concept has its own phase so the sphere never
// pulses in unison. Pure: the renderer's shader reads these per vertex.

import type { Edge } from "@brainz/contracts";

/** In-degree at which the glimmer reaches full strength (more is capped). */
export const GLIMMER_CAP = 32;
/** Strongest glimmer (0–1 of the shader's halo and lift): faint, by request. */
export const GLIMMER_MAX = 0.55;

/** How many distinct concepts link to each concept (self-links ignored). */
export function inDegrees(edges: readonly Edge[]): Map<string, number> {
	const from = new Map<string, Set<string>>();
	for (const e of edges) {
		if (e.from === e.to) continue;
		let s = from.get(e.to);
		if (!s) from.set(e.to, (s = new Set()));
		s.add(e.from);
	}
	return new Map([...from].map(([id, s]) => [id, s.size]));
}

export interface Glimmer {
	/** Strength, 0 (none) to GLIMMER_MAX. */
	amp: number;
	/** Cycles per second. */
	freq: number;
	/** Phase, radians: from the id, so it is stable across loads. */
	phase: number;
}

/** A concept's glimmer from its in-degree. */
export function glimmerOf(id: string, inDegree: number): Glimmer {
	const n = Math.max(0, Math.floor(inDegree));
	const level = n === 0 ? 0 : Math.min(1, Math.log2(1 + n) / Math.log2(1 + GLIMMER_CAP));
	let h = 2166136261;
	for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
	h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
	const u = ((h ^ (h >>> 13)) >>> 0) / 4294967296;
	return {
		amp: level * GLIMMER_MAX,
		// Slow for a lightly referenced concept, a little quicker for a hub; jittered per concept.
		freq: level === 0 ? 0 : (0.12 + 0.38 * level) * (0.8 + 0.4 * u),
		phase: u * Math.PI * 2,
	};
}

/**
 * Is this WebGL renderer (UNMASKED_RENDERER_WEBGL) a CPU rasteriser? There
 * every covered pixel costs CPU time, so the sphere draws without MSAA and
 * without the glimmer's halo (the disc still lifts).
 */
export function isSoftwareRenderer(name: string | null | undefined): boolean {
	return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name ?? "");
}
