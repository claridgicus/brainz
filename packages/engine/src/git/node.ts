/**
 * Nodes as files in a tree: the parsed-node shape, its canonical bytes and
 * where a node lives. Identity is the frontmatter `id`, never the path.
 */

import { canonicalNote, readFrontmatter } from "../note.js";
import { textBlob, type RawObject } from "./objects.js";

/** A node: its frontmatter map (unknown keys kept) and its markdown body. */
export interface NodeDoc {
  frontmatter: Record<string, unknown>;
  body: string;
}

/** Parse a node file. The body loses the one blank line after the frontmatter. */
export function parseNodeDoc(markdown: string, opts: { strict?: boolean } = {}): NodeDoc {
  const { frontmatter, content } = readFrontmatter(markdown, opts);
  return { frontmatter, body: content.replace(/^\r?\n/, "") };
}

/** A node's canonical markdown (see `canonicalNote`). */
export function serializeNodeDoc(doc: NodeDoc): string {
  return canonicalNote(doc.frontmatter, doc.body);
}

/** A node's canonical blob. */
export function nodeBlob(doc: NodeDoc): RawObject {
  return textBlob(serializeNodeDoc(doc));
}

function month(createdAt: unknown): string | undefined {
  const d =
    createdAt instanceof Date ? createdAt : typeof createdAt === "string" && createdAt.trim() ? new Date(createdAt.trim()) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 7) : undefined;
}

/**
 * Where a new node is written: `<type>/<id>.md`, or `task/<YYYY-MM>/<id>.md`
 * for tasks (UTC month of `createdAt`; `task/<id>.md` when it has none).
 * Readers accept a node at any path.
 */
export function nodePath(node: { id: string; type?: string; createdAt?: unknown }): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(node.id)) throw new Error(`node: invalid id ${JSON.stringify(node.id)}`);
  const type = node.type && /^[a-z0-9][a-z0-9-]*$/.test(node.type) ? node.type : "concept";
  if (type === "task") {
    const m = month(node.createdAt);
    return m ? `task/${m}/${node.id}.md` : `task/${node.id}.md`;
  }
  return `${type}/${node.id}.md`;
}

/** The id a path names by convention (`<id>.md`), or undefined for a non-node file. */
export function idFromPath(path: string): string | undefined {
  const m = /(?:^|\/)([^/]+)\.md$/.exec(path);
  return m ? m[1] : undefined;
}
