import type { CliValidateJson, CliValidationIssue } from "@brainz/contracts";
import { inspectVaultFiles, Vault } from "@brainz/core";
import * as path from "node:path";

/** One validation issue; `file` is relative to the vault dir when the issue maps to one file. */
export type ValidationIssue = CliValidationIssue;

/** The `brainz validate --json` report — shape owned by @brainz/contracts. */
export type ValidationResult = CliValidateJson;

/**
 * Validate a vault.
 *
 * Errors (exit 1): duplicate ids, unparseable frontmatter. These are read
 * from the files with core's own scan, because core's reindex silently skips
 * files it cannot parse and lets the last file win on id collisions.
 *
 * Warnings (exit 0): edges pointing at ids with no concept ("pending" concepts
 * per SPEC — wiki-links to unknown ids are allowed), and concepts that fail
 * their type's typed-field schema (reported, never broken; their next write
 * has to satisfy it).
 *
 * Orphans (exit 0, not warnings): concepts linked to nothing in the graph
 * (SPEC.md "Orphan guard"), counted and listed.
 */
export async function validateVault(dir: string): Promise<ValidationResult> {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const rel = (p: string): string => path.relative(dir, p) || p;

  const filesById = new Map<string, string[]>();
  for (const f of inspectVaultFiles(dir)) {
    if ("error" in f) errors.push({ file: rel(f.file), message: f.error });
    else filesById.set(f.id, [...(filesById.get(f.id) ?? []), rel(f.file)]);
  }

  for (const [id, files] of filesById) {
    if (files.length > 1) {
      errors.push({ message: `duplicate id "${id}" in ${files.length} files: ${files.join(", ")}` });
    }
  }

  const vault = await Vault.open(dir);
  try {
    for (const edge of vault.edges()) {
      if (vault.getConcept(edge.to) === null) {
        warnings.push({
          message: `broken link: ${edge.from} —${edge.relation}→ ${edge.to} (no such concept; treated as pending)`,
        });
      }
    }
    for (const type of Object.keys(vault.typeSchemas())) {
      const schema = vault.typeSchema(type)!;
      const { count, violations, schemaErrors } = vault.schemaViolations(type);
      for (const e of schemaErrors ?? []) {
        warnings.push({ message: `the "${type}" schema v${schema.version}: ${e.path}: ${e.message}` });
      }
      for (const v of violations) {
        const concept = vault.getConcept(v.id);
        warnings.push({
          ...(concept ? { file: rel(concept.filePath) } : {}),
          message: `${v.id} fails the "${type}" schema v${schema.version}: ${v.errors
            .map((e) => `${e.path}: ${e.message}`)
            .join("; ")}`,
        });
      }
      if (count > violations.length) {
        warnings.push({ message: `… ${count - violations.length} more "${type}" concepts fail its schema` });
      }
    }
    const stats = vault.stats();
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      concepts: stats.concepts,
      edges: stats.edges,
      orphans: stats.orphans,
      orphanIds: stats.orphanIds,
    };
  } finally {
    vault.close();
  }
}
