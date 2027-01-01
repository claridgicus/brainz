// Graph colours and sizes (unit-tested in graph-data.test.ts). Neighborhoods
// and filters, shared with the local viewer, are @brainz/engine/graph-view.

import type { ConceptTypeEntry } from "@brainz/contracts";
import { BUILTIN_CONCEPT_TYPES, PENDING_TYPE_COLOR } from "@brainz/contracts";

/** Built-in type colours as SEEDED into a vault's type registry (the wire
 * value; @brainz/contracts BUILTIN_CONCEPT_TYPES). Kept as raw hexes: tests and
 * the settings colour picker read them. */
export const TYPE_COLORS: Record<string, string> = {
  ...Object.fromEntries(BUILTIN_CONCEPT_TYPES.map((t) => [t.key, t.color])),
  pending: PENDING_TYPE_COLOR,
};
export const ALL_TYPES = Object.keys(TYPE_COLORS);

/**
 * The colour to PAINT a type with. A built-in type still on its seeded colour
 * renders through its theme token (`var(--node-<key>)` in src/app.css), so the
 * light and dark themes each get a palette tuned for AA contrast on their
 * canvas. A colour the user picked in settings (or a custom type) is theirs and
 * passes through unchanged. Values are CSS colours, so set them as style
 * properties (`el.style.fill`), not SVG presentation attributes.
 */
export function paintColor(key: string, color: string): string {
  // Own keys only: a custom type may be called `constructor`, `toString` or
  // `__proto__`, which a plain object lookup would answer from its prototype.
  if (!Object.hasOwn(TYPE_COLORS, key)) return color;
  return TYPE_COLORS[key]!.toLowerCase() === color.toLowerCase() ? `var(--node-${key})` : color;
}

/** The built-in palette as paint colours (theme tokens). */
export const TYPE_PAINT: Record<string, string> = Object.fromEntries(
  Object.entries(TYPE_COLORS).map(([k, c]) => [k, paintColor(k, c)]),
);

/**
 * Resolve a paint map (type key → CSS colour) from a vault's type registry,
 * falling back to the built-in palette when no registry is supplied. Always
 * includes `pending`. The graph, chips, and panels render colours through this
 * so custom types get a colour and re-colouring a type in settings takes
 * effect everywhere.
 */
export function typeColorsFromRegistry(
  registry?: readonly ConceptTypeEntry[] | null,
): Record<string, string> {
  if (!registry || registry.length === 0) return TYPE_PAINT;
  // A null-prototype map, so a `__proto__` key is stored like any other.
  const out: Record<string, string> = Object.create(null);
  out["pending"] = TYPE_PAINT["pending"]!;
  for (const t of registry) out[t.key] = paintColor(t.key, t.color);
  return out;
}

/** Look up a type's color from a resolved map, defaulting to the pending gray. */
export function colorForType(type: string, colors: Record<string, string>): string {
  if (Object.hasOwn(colors, type)) return colors[type]!;
  return Object.hasOwn(colors, "pending") ? colors["pending"]! : "var(--node-pending)";
}

/** A built-in type's paint colour (theme token); unknown keys get the pending grey. */
export const paintForType = (type: string): string => colorForType(type, TYPE_PAINT);

/**
 * Edge strand colours by relation — muted so bundles read as subtly striped
 * cables, not a rainbow. Inverse pairs share a colour (realizes/realized_by,
 * governs/governed_by); relations outside the canonical set hash onto
 * RELATION_EXTRA. The graph's edge legend lists the relations on screen.
 *
 * These hexes are the dark-theme strands. Each relation paints through a
 * theme token (`--rel-<slot>` in src/app.css) that falls back to its hex, so
 * the light theme can carry darker strands that hold 3:1 on its canvas.
 */
export const RELATION_COLORS: Record<string, string> = {
  part_of: "#6f7f9e",
  realizes: "#4fae96",
  realized_by: "#4fae96",
  governs: "#c3a052",
  governed_by: "#c3a052",
  depends_on: "#c2708c",
  constrains: "#cc805c",
  supersedes: "#9a82cf",
  references: "#5b8fc4",
  related_to: "#8b919c",
};
const RELATION_EXTRA = ["#7fa36a", "#b0789f", "#6aa3a8", "#a8946a"];
/** The theme-token slot each canonical relation paints through (inverse pairs share one). */
const RELATION_SLOT: Record<string, string> = {
  part_of: "part-of",
  realizes: "realizes",
  realized_by: "realizes",
  governs: "governs",
  governed_by: "governs",
  depends_on: "depends-on",
  constrains: "constrains",
  supersedes: "supersedes",
  references: "references",
  related_to: "related-to",
};

/** Strand colour for an edge relation (a CSS colour: a theme token with its hex fallback). */
export function colorForRelation(relation: string): string {
  // Own keys only: relations are free text, and `constructor` is a valid one.
  if (Object.hasOwn(RELATION_COLORS, relation)) {
    return `var(--rel-${RELATION_SLOT[relation]}, ${RELATION_COLORS[relation]})`;
  }
  let h = 0;
  for (let i = 0; i < relation.length; i++) h = (h * 31 + relation.charCodeAt(i)) >>> 0;
  const slot = h % RELATION_EXTRA.length;
  return `var(--rel-x${slot}, ${RELATION_EXTRA[slot]})`;
}

/** Node radius grows with degree (same curve as packages/web). */
export const radiusFor = (degree: number): number => 6 + Math.sqrt(degree) * 2.4;
