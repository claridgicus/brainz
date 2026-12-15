// Pure helpers between the radial layout, the timeline and the renderer
// (SPEC-CLOUD "Gource mode"): which concepts the scene draws and where, how
// the camera fits, where actors hover, and how long touches stay visible at a
// given replay speed.

import type { Edge, GraphNode } from "@brainz/contracts";
import { scopeClosure } from "@brainz/engine";
import { VAULT_ID, type RadialLayout } from "$lib/graph-radial";
import type { Camera, SceneNode } from "./render";
import type { ActorState } from "./timeline";

/** The renderer's nodes from a radial layout (vault-relative world coords). */
export function sceneNodes(layout: RadialLayout, nodes: readonly GraphNode[]): SceneNode[] {
	const out: SceneNode[] = [];
	for (const n of nodes) {
		const p = layout.pos.get(n.id);
		if (!p) continue;
		const parent = layout.parent.get(n.id);
		out.push({
			id: n.id,
			title: n.title,
			type: n.type,
			depth: layout.depth.get(n.id) ?? 0,
			parent: parent === undefined ? null : parent === VAULT_ID ? "@vault" : parent,
			x: p.x,
			y: p.y,
			angle: layout.angle.get(n.id) ?? Math.atan2(p.y, p.x),
		});
	}
	return out;
}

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

/** Where an actor hovers near its target (world coords), at a screen distance from it. */
export function actorHome(target: { x: number; y: number }, name: string, k: number, idle: boolean): { x: number; y: number } {
	const a = actorAngle(name);
	const d = (idle ? 70 : 42) / Math.max(k, 1e-6);
	return { x: target.x + d * Math.cos(a), y: target.y + d * Math.sin(a) };
}

/** Is this label a person rather than an agent? Agent lanes look like `runner:lane`. */
export function isPerson(name: string): boolean {
	return !name.includes(":");
}

/** The camera that fits a disc of `radius` around the vault into the viewport. */
export function fitCamera(radius: number, width: number, height: number, margin = 90): Camera {
	const span = Math.max(40, Math.min(width, height) / 2 - margin);
	const k = Math.max(0.004, Math.min(2.2, span / Math.max(radius, 60)));
	return { x: 0, y: 0, k };
}

/** Ease a camera toward a target (exponential smoothing over `dt` ms). */
export function easeCamera(cur: Camera, target: Camera, dtMs: number, halfLifeMs = 380): Camera {
	const f = 1 - Math.pow(0.5, dtMs / halfLifeMs);
	const k = Math.exp(Math.log(cur.k) + (Math.log(target.k) - Math.log(cur.k)) * f);
	return { x: cur.x + (target.x - cur.x) * f, y: cur.y + (target.y - cur.y) * f, k };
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
 * otherwise read "15 Dec" five times).
 */
export function axisLabels(from: number, to: number): string[] {
	const span = Math.max(0, to - from);
	const short = span < 2 * 86_400_000;
	return [0, 0.25, 0.5, 0.75, 1].map((f) => {
		const d = new Date(from + f * span);
		if (!short) return d.toLocaleDateString("en-AU", { day: "numeric", month: "short" });
		const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
		return f === 0 ? `${d.toLocaleDateString("en-AU", { day: "numeric", month: "short" })} ${hm}` : hm;
	});
}
