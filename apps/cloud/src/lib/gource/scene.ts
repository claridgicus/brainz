// Pure helpers between the radial layout, the timeline and the renderer
// (SPEC-CLOUD "Gource mode"): which concepts the scene draws and where, how
// the camera fits, where actors hover, and how long touches stay visible at a
// given replay speed.

import type { Edge, GraphNode } from "@brainz/contracts";
import { scopeClosure } from "@brainz/engine";
import { VAULT_ID, type RadialLayout } from "#lib/graph-radial.ts";

/** What an actor did, for its caption ("herdr:x took · Gource mode"). */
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
import type { ActorState, SceneEvent } from "./timeline.js";

/** The scene's parent map for the timeline (concept → tree parent). */
export function parentMap(layout: RadialLayout): Map<string, string> {
	const out = new Map<string, string>();
	for (const [c, p] of layout.parent) if (p !== VAULT_ID) out.set(c, p);
	return out;
}

/** Real seconds a touch pulses, a beam holds, and an idle actor takes to fade. */
export const PULSE_S = 1.6;
export const BEAM_S = 3;
export const FADE_S = 8;
/** Floors (sim ms) so live mode (1×) still shows a touch for a while. */
export const MIN_PULSE_MS = 20_000;
export const MIN_BEAM_MS = 90_000;
export const MIN_FADE_MS = 30 * 60_000;

/** Sim-time windows (ms) at a replay rate (history seconds per real second; 1 = live). */
export function windows(rate: number): { pulse: number; beam: number; fade: number } {
	return {
		pulse: Math.max(MIN_PULSE_MS, PULSE_S * rate * 1000),
		beam: Math.max(MIN_BEAM_MS, BEAM_S * rate * 1000),
		fade: Math.max(MIN_FADE_MS, FADE_S * rate * 1000),
	};
}

/**
 * How visible an actor is at `t` (0–1): fully while they hold a task or just
 * acted, then fading over `fade`.
 */
export function actorAlpha(a: ActorState, t: number, w: { beam: number; fade: number }): number {
	if (a.holding.size > 0) return 1;
	const idle = t - a.lastAt - w.beam;
	if (idle <= 0) return 1;
	return Math.max(0, 1 - idle / w.fade);
}

/** Is the actor's last touch fresh enough to beam at? */
export function isBeaming(a: ActorState, t: number, w: { beam: number }): boolean {
	return a.target !== "" && (t - a.lastAt <= w.beam || a.holding.has(a.target));
}

/** A stable angle per actor name, so two actors on one concept don't overlap. */
export function actorAngle(name: string): number {
	let h = 2166136261;
	for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619) >>> 0;
	return ((h % 3600) / 3600) * Math.PI * 2;
}

/**
 * Where an actor hovers near what it touches (scene coords): just outside
 * the concept, off to one side by a stable per-actor angle; further out when
 * idle.
 */
export function actorHome3(target: { x: number; y: number; z: number }, name: string, idle: boolean): [number, number, number] {
	const len = Math.hypot(target.x, target.y, target.z) || 1;
	const n = [target.x / len, target.y / len, target.z / len];
	// A tangent: n × up (or n × x near the poles), turned by the actor's angle around n.
	const up = Math.abs(n[1]!) < 0.9 ? [0, 1, 0] : [1, 0, 0];
	const u = [n[1]! * up[2]! - n[2]! * up[1]!, n[2]! * up[0]! - n[0]! * up[2]!, n[0]! * up[1]! - n[1]! * up[0]!];
	const ul = Math.hypot(u[0]!, u[1]!, u[2]!) || 1;
	const v = [n[1]! * u[2]! - n[2]! * u[1]!, n[2]! * u[0]! - n[0]! * u[2]!, n[0]! * u[1]! - n[1]! * u[0]!];
	const a = actorAngle(name);
	const out = idle ? 0.9 : 0.45;
	const side = idle ? 0.5 : 0.32;
	return [0, 1, 2].map((k) => [target.x, target.y, target.z][k]! + n[k]! * out + ((u[k]! / ul) * Math.cos(a) + (v[k]! / ul) * Math.sin(a)) * side) as [number, number, number];
}

/** Is this label a person rather than an agent? Agent lanes look like `runner:lane`. */
export function isPerson(name: string): boolean {
	return !name.includes(":");
}

/**
 * The epic filter: the epic and everything inside it (`part_of` / `realizes`
 * closure, the same scope burndown and the board use), or every node when no
 * epic is chosen.
 */
export function filterToEpic(nodes: readonly GraphNode[], edges: readonly Edge[], epic: string | null): { nodes: GraphNode[]; edges: Edge[] } {
	if (!epic) return { nodes: [...nodes], edges: [...edges] };
	const keep = scopeClosure(epic, edges);
	keep.add(epic);
	return {
		nodes: nodes.filter((n) => keep.has(n.id)),
		edges: edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
	};
}

/**
 * The Follow filter: the ids of what the actor touched or holds, each with its
 * tree path to the vault, sorted (empty when they have nothing in the view).
 * `held` maps tasks to holders the history never mentions (`standingClaims`).
 */
export function followedIds(stream: readonly SceneEvent[], held: ReadonlyMap<string, string>, parent: ReadonlyMap<string, string>, actor: string): string[] {
	const keep = new Set<string>();
	const add = (concept: string): void => {
		for (let id: string | undefined = concept; id !== undefined && !keep.has(id); id = parent.get(id)) keep.add(id);
	};
	for (const e of stream) if (e.actor === actor) add(e.concept);
	for (const [task, holder] of held) if (holder === actor) add(task);
	return [...keep].sort();
}

/** The concepts in `ids` and the edges between them. */
export function narrowTo(nodes: readonly GraphNode[], edges: readonly Edge[], ids: Iterable<string>): { nodes: GraphNode[]; edges: Edge[] } {
	const keep = new Set(ids);
	return { nodes: nodes.filter((n) => keep.has(n.id)), edges: edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
}

/** "Thu 11 Dec" + "2026-12-11 14:22" for the HUD (the viewer's local time). */
export function clockLines(ms: number): { day: string; stamp: string } {
	const d = new Date(ms);
	const day = d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" }).replace(/,/g, "");
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	return { day, stamp };
}

/**
 * Five scrubber labels across a window: dates ("15 Dec"), or times of day
 * ("09:30") when the window is under two days (a young vault's history would
 * otherwise read "15 Dec" five times). With `timeAt` the labels follow a
 * non-linear scrubber (quiet stretches collapsed).
 */
export function axisLabels(from: number, to: number, timeAt?: (f: number) => number): string[] {
	const span = Math.max(0, to - from);
	const short = span < 2 * 86_400_000;
	return [0, 0.25, 0.5, 0.75, 1].map((f) => {
		// `timeAt`: the scrubber's own axis (quiet stretches collapsed), else linear.
		const d = new Date(timeAt ? timeAt(f) : from + f * span);
		if (!short) return d.toLocaleDateString("en-AU", { day: "numeric", month: "short" });
		const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
		return f === 0 ? `${d.toLocaleDateString("en-AU", { day: "numeric", month: "short" })} ${hm}` : hm;
	});
}

/**
 * Screen y (CSS px, top = 0) of the bottom edge of a camera-facing disc (a
 * sprite) of radius `r` whose centre sits at `centre` in view space (camera
 * at the origin looking down -z). A sprite lies in a plane parallel to the
 * screen, so its edge projects at the centre's depth: off-axis it is bigger
 * on screen than its straight-line distance suggests. The vault name goes
 * below this (SPEC-CLOUD "Project website").
 */
export function discBottomY(centre: { y: number; z: number }, r: number, fovDeg: number, height: number): number {
	const depth = Math.max(1e-6, -centre.z);
	const t = Math.tan(((fovDeg / 2) * Math.PI) / 180);
	const ndc = (centre.y - r) / depth / t;
	return ((1 - ndc) / 2) * height;
}
