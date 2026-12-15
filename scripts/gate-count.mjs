/**
 * test:all's step-count floor (scripts/e2e-baseline.json): a suite that exits
 * 0 but ran fewer steps than its recorded minimum (a skipped section) still
 * fails the gate.
 */

/** Each counted suite's baseline key and its summary line (capture: steps passed). */
export const COUNTS = {
  backend: { key: "cloud-backend-e2e", pattern: /== E2E summary: (\d+) passed, \d+ failed ==/ },
  ui: { key: "cloud-ui-e2e", pattern: /== UI E2E: (\d+) passed, \d+ failed ==/ },
  graph: { key: "cloud-graph-e2e", pattern: /e2e-graph: (\d+) passed, \d+ failed/ },
};

/**
 * `{steps, problem}`: problem is null when the suite ran at least its minimum,
 * else why not. The LAST line matching `count.pattern` wins (the suite's
 * summary); its first capture group is the number of steps that passed.
 * @param {{ key: string, pattern: RegExp | string }} count
 * @param {string} output  the suite's stdout
 * @param {Record<string, { min?: number }>} baseline
 */
export function checkCount(count, output, baseline) {
  const matches = [...output.matchAll(new RegExp(count.pattern, "g"))];
  const min = baseline[count.key]?.min;
  if (typeof min !== "number") return { steps: null, problem: `no minimum for "${count.key}" in scripts/e2e-baseline.json` };
  if (matches.length === 0) return { steps: null, problem: `no "N passed" summary line found (minimum ${min})` };
  const steps = Number(matches.at(-1)[1]);
  if (steps < min) {
    return {
      steps,
      problem: `${steps} steps passed, fewer than the recorded minimum ${min} — a section was skipped (scripts/e2e-baseline.json)`,
    };
  }
  return { steps, problem: null };
}
