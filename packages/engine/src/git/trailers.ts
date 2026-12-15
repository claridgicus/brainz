/**
 * Commit message trailers. Every Brainz write is one commit whose message
 * ends in trailers: `Brainz-Actor`, `Brainz-Op` and `Brainz-Node` (plus
 * `Brainz-Merge` on merges), so history can be read back as events.
 */

export type BrainzOp =
  | "create"
  | "take"
  | "complete"
  | "lane"
  | "edit"
  | "delete"
  | "dream"
  | "merge"
  | "revert";

export interface BrainzTrailers {
  /** Who wrote it: the takenBy label, API key name or user. */
  actor: string;
  op: BrainzOp;
  /** Node ids the commit touches (one `Brainz-Node` trailer each). */
  nodes: string[];
  /** The merged branch on a merge commit (`lane/<x>`). */
  merge?: string;
}

/** One trailer: `Key: value`. */
export type Trailer = [key: string, value: string];

const TRAILER_LINE = /^([A-Za-z0-9][A-Za-z0-9-]*): (.*)$/;

function checkTrailer([key, value]: Trailer): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(key)) throw new Error(`trailer: bad key ${JSON.stringify(key)}`);
  if (value.includes("\n")) throw new Error(`trailer ${key}: value must be one line`);
}

/**
 * Build a commit message: the summary line, an optional body paragraph, and
 * a final trailer paragraph. Ends in one newline.
 */
export function formatCommitMessage(summary: string, trailers: readonly Trailer[], body?: string): string {
  const subject = summary.replace(/\s+/g, " ").trim();
  if (!subject) throw new Error("commit message: empty summary");
  const parts = [subject];
  const text = body?.replace(/\r\n?/g, "\n").trim();
  if (text) parts.push(text);
  if (trailers.length > 0) {
    for (const t of trailers) checkTrailer(t);
    parts.push(trailers.map(([k, v]) => `${k}: ${v}`).join("\n"));
  }
  return `${parts.join("\n\n")}\n`;
}

/** The trailers of a message: its last paragraph, when every line is `Key: value`. */
export function parseTrailers(message: string): Trailer[] {
  const paragraphs = message.replace(/\r\n?/g, "\n").trimEnd().split(/\n\s*\n/);
  if (paragraphs.length < 2) return [];
  const last = paragraphs[paragraphs.length - 1].split("\n");
  const out: Trailer[] = [];
  for (const line of last) {
    const m = TRAILER_LINE.exec(line);
    if (!m) return [];
    out.push([m[1], m[2]]);
  }
  return out;
}

/** Trailer list for Brainz's own trailers. */
export function brainzTrailers(t: BrainzTrailers): Trailer[] {
  const out: Trailer[] = [
    ["Brainz-Actor", t.actor],
    ["Brainz-Op", t.op],
  ];
  for (const node of t.nodes) out.push(["Brainz-Node", node]);
  if (t.merge) out.push(["Brainz-Merge", t.merge]);
  return out;
}

const OPS: readonly BrainzOp[] = [
  "create",
  "take",
  "complete",
  "lane",
  "edit",
  "delete",
  "dream",
  "merge",
  "revert",
];

/** Brainz's trailers from a commit message, or undefined when it has none (a human commit). */
export function readBrainzTrailers(message: string): BrainzTrailers | undefined {
  const trailers = parseTrailers(message);
  const get = (key: string) => trailers.find(([k]) => k === key)?.[1];
  const actor = get("Brainz-Actor");
  const op = get("Brainz-Op");
  if (actor === undefined || op === undefined || !(OPS as readonly string[]).includes(op)) return undefined;
  const merge = get("Brainz-Merge");
  return {
    actor,
    op: op as BrainzOp,
    nodes: trailers.filter(([k]) => k === "Brainz-Node").map(([, v]) => v),
    ...(merge !== undefined ? { merge } : {}),
  };
}

/** A complete Brainz commit message. */
export function brainzCommitMessage(summary: string, trailers: BrainzTrailers, body?: string): string {
  return formatCommitMessage(summary, brainzTrailers(trailers), body);
}
