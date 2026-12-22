// The Gource scene's colours (SPEC-CLOUD "Gource mode"). The scene is a
// canvas that is always dark (Autopsy Plate's dark theme), whatever the app
// theme, so it can't paint through `var(--node-*)`: these are the resolved
// dark-theme token values. gource/palette.test.ts keeps them equal to the
// `:root[data-theme="dark"]` block of src/app.css.

import type { ConceptTypeEntry } from "@brainz/contracts";
import { TYPE_COLORS } from "#lib/graph-data.ts";

/** `--node-<type>` in the dark theme. */
export const DARK_NODE: Readonly<Record<string, string>> = {
	concept: "#a594f9",
	feature: "#4fd39a",
	decision: "#f2c14e",
	constraint: "#f2787d",
	pattern: "#45c8e6",
	glossary: "#f08cbf",
	domain: "#78a6ff",
	workflow: "#f5965a",
	story: "#b5d94a",
	spec: "#3fd0bd",
	task: "#e0a43a",
	iteration: "#8f95ff",
	milestone: "#e48af5",
	epic: "#ff8aa0",
	pending: "#7f7c75",
};

/** The other dark tokens the scene paints with. */
export const DARK = {
	/** `--bg-deep`: the scene ground. */
	ground: "#0b0b0a",
	/** `--text` */
	text: "#f1f0ec",
	/** `--text-dim` */
	dim: "#a6a39c",
	/** `--text-faint` */
	faint: "#8d8a84",
	/** `--border` */
	border: "#2b2a28",
	/** `--accent`: selection (Two Mark Colours Rule: pink = selected). */
	accent: "#f27aa3",
	/** `--live`: an agent working right now (green = live agent work). */
	live: "#b5d94a",
	/** `--warn`: a decision flash. */
	warn: "#f2c14e",
	/** `--st-done` */
	done: "#78a6ff",
	/** `--shell`: the brain-pink field (the vault root's glow). */
	shell: "#e2457a",
} as const;

/** A 6-digit hex (`#rrggbb`), or null. */
function hex6(c: string): string | null {
	const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
	if (!m) return null;
	const h = m[1]!;
	return h.length === 3 ? `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toLowerCase() : `#${h.toLowerCase()}`;
}

/**
 * Type key → canvas colour for the scene. A built-in type still on its seeded
 * colour gets its dark token; a colour the user picked (or a custom type) is
 * theirs and passes through, as `paintColor` does for the SVG graph. Anything
 * that isn't a hex falls back to the pending grey.
 */
export function gourcePalette(registry?: readonly ConceptTypeEntry[] | null): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	for (const [k, v] of Object.entries(DARK_NODE)) out[k] = v;
	for (const t of registry ?? []) {
		const seeded = Object.hasOwn(TYPE_COLORS, t.key) && TYPE_COLORS[t.key]!.toLowerCase() === t.color.toLowerCase();
		if (seeded && Object.hasOwn(DARK_NODE, t.key)) continue;
		out[t.key] = hex6(t.color) ?? DARK_NODE.pending!;
	}
	return out;
}

/** A type's scene colour (unknown → pending grey). */
export function sceneColor(type: string, palette: Record<string, string>): string {
	return Object.hasOwn(palette, type) ? palette[type]! : DARK_NODE.pending!;
}

/** `#rrggbb` + alpha (0–1) → `rgba(...)`. */
export function withAlpha(hex: string, alpha: number): string {
	const h = hex6(hex) ?? "#7f7c75";
	const n = Number.parseInt(h.slice(1), 16);
	const a = Math.max(0, Math.min(1, alpha));
	return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.round(a * 1000) / 1000})`;
}
