// Escaping for text generated INTO Svelte source (gen-radial-motif.ts writes
// concept titles into RadialMotif.svelte). Svelte reads `{` as the start of an
// expression in text and attribute values, and markup needs `&`, `<`, `>` and
// (in a double-quoted attribute) `"` escaped. Entities keep the literal title.

const TEXT = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "{": "&#123;", "}": "&#125;" };
const ATTR = { ...TEXT, '"': "&quot;", "'": "&#39;", "`": "&#96;" };

/** A string safe as Svelte text content (renders literally). */
export const svelteText = (s) => String(s).replace(/[&<>{}]/g, (c) => TEXT[c]);
/** A string safe inside a double-quoted Svelte attribute value (renders literally). */
export const svelteAttr = (s) => String(s).replace(/[&<>{}"'`]/g, (c) => ATTR[c]);
