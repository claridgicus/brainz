/**
 * The built-in concept types and their display defaults. No zod and no other
 * imports beyond the engine's type lists, so a browser bundle can take it
 * alone through `@brainz/contracts/concept-types`.
 */
export { CONCEPT_STATUSES, CONCEPT_TYPES, TASK_STATUSES } from "@brainz/engine/types";

// ---------------------------------------------------------------------------
// Per-vault concept-type registry (Wave TR).
//
// Concept types are DATA, not a hardcoded enum: each vault owns a registry of
// types (key, label, color, weight, order, hidden) seeded on first init with
// the 11 built-ins below — their CURRENT graph colors and weights that mirror
// today's semantic-zoom signal ranking. `CONCEPT_TYPES` stays the DEFAULT set /
// the TS `ConceptType` union (the ontology onboarding still teaches); the
// RUNTIME validation of a concept's `type` is registry-based (see the VaultDO):
// an unknown/removed type falls back to `concept`, matching prior behavior.
//
// WEIGHT is the single knob that drives the graph's semantic-zoom LOD (higher
// weight = higher signal = revealed earlier / at lower zoom), the chip order,
// the default-visible set, and node sizing. The seed weights below reproduce
// today's signal ranking EXACTLY: domain (rank 0) highest; feature/spec/
// constraint (rank 1); story/workflow/pattern/decision (rank 2); glossary/
// concept/task (rank 3) lowest.
// ---------------------------------------------------------------------------

/** A single concept-type registry entry (seed shape: key/label/color/weight). */
export interface ConceptTypeSeed {
  key: string;
  label: string;
  color: string;
  weight: number;
}

/**
 * The 14 built-in concept types, in canonical order, with their CURRENT graph
 * colors (mirror src/app.css `--node-*` + graph-data TYPE_COLORS) and weights
 * mirroring the semantic-zoom signal ranking. Seeded verbatim into every
 * vault's registry so a fresh/backfilled vault behaves identically to today.
 *
 * Weight tiers (higher = higher signal, revealed earlier):
 *   100  domain
 *    80  feature, spec, constraint, milestone, epic
 *    60  story, workflow, pattern, decision, iteration
 *    40  glossary, concept, task
 */
export const BUILTIN_CONCEPT_TYPES: readonly ConceptTypeSeed[] = [
  { key: "concept", label: "Concept", color: "#a78bfa", weight: 40 },
  { key: "domain", label: "Domain", color: "#60a5fa", weight: 100 },
  { key: "feature", label: "Feature", color: "#34d399", weight: 80 },
  { key: "story", label: "Story", color: "#a3e635", weight: 60 },
  { key: "spec", label: "Spec", color: "#2dd4bf", weight: 80 },
  { key: "workflow", label: "Workflow", color: "#fb923c", weight: 60 },
  { key: "task", label: "Task", color: "#f59e0b", weight: 40 },
  { key: "decision", label: "Decision", color: "#fbbf24", weight: 60 },
  { key: "constraint", label: "Constraint", color: "#f87171", weight: 80 },
  { key: "pattern", label: "Pattern", color: "#22d3ee", weight: 60 },
  { key: "glossary", label: "Glossary", color: "#f472b6", weight: 40 },
  { key: "iteration", label: "Iteration", color: "#818cf8", weight: 60 },
  { key: "milestone", label: "Milestone", color: "#e879f9", weight: 80 },
  { key: "epic", label: "Epic", color: "#fb7185", weight: 80 },
] as const;

/** The `pending` pseudo-type color (edge targets with no concept yet). Not a
 * registry entry (never user-editable) but consumers need its color/weight. */
export const PENDING_TYPE_COLOR = "#6b7280";
/** Weight of the `pending` pseudo-type: below every real type (revealed last). */
export const PENDING_TYPE_WEIGHT = 20;
