/**
 * `brainz.config.json` as data: parsing, and the 3-way merge that lets a hand
 * edit of the file and a settings change made by brainz meanwhile both land
 * (SPEC.md "Git-backed vaults").
 */

type Json = Record<string, unknown>;

/**
 * The settings merged field by field: how many levels below the key are still
 * maps of independent settings. Every other value is one setting, taken whole
 * (a workflow's states and transitions, or one type's schema, only make sense
 * together).
 */
const MERGE_DEPTH: Record<string, number> = {
  dreaming: 2,
  taskGuard: 1,
  typeSchemas: 1,
  typeSchemaVersions: 1,
};

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The config file's JSON object, or null when it is not one (absent, mid-edit, mangled). */
export function parseConfigText(text: string | null): Json | null {
  if (text === null) return null;
  try {
    const raw: unknown = JSON.parse(text);
    return isObject(raw) ? raw : null;
  } catch {
    return null;
  }
}

function own(o: Json, key: string): unknown {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

function mergeObjects(base: Json, ours: Json, theirs: Json, depthOf: (key: string) => number): Json {
  const out = new Map<string, unknown>();
  for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const [b, o, t] = [own(base, key), own(ours, key), own(theirs, key)];
    const depth = depthOf(key);
    let value: unknown;
    if (same(t, b)) value = o;
    else if (same(o, b) || same(o, t)) value = t;
    else if (depth > 0 && isObject(o) && isObject(t)) {
      value = mergeObjects(isObject(b) ? b : {}, o, t, () => depth - 1);
    } else value = t;
    if (value !== undefined) out.set(key, value);
  }
  return Object.fromEntries(out);
}

/** Merge a hand edit (`theirs`) onto the committed config (`ours`); where both changed one setting the hand edit wins. */
export function mergeConfig(base: Json, ours: Json, theirs: Json): Json {
  const merged = mergeObjects(base, ours, theirs, (key) => (Object.hasOwn(MERGE_DEPTH, key) ? MERGE_DEPTH[key] : 0));
  // A schema version is never reused, so the highest one seen is kept.
  const [a, b] = [own(ours, "typeSchemaVersions"), own(theirs, "typeSchemaVersions")];
  if (isObject(a) && isObject(b) && isObject(merged.typeSchemaVersions)) {
    merged.typeSchemaVersions = Object.fromEntries(
      Object.entries(merged.typeSchemaVersions).map(([type, v]) => {
        const seen = [own(a, type), own(b, type)].filter((n): n is number => Number.isInteger(n));
        return [type, seen.length > 0 ? Math.max(...seen) : v];
      }),
    );
  }
  return merged;
}
