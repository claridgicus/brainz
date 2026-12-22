import { describe, expect, it } from "vitest";
import { captionFont, missingGlyphs } from "../src/film/captions.js";
import { END_LINE, END_URL } from "../src/film/end-card.js";
import { STORYBOARD, cuesOf } from "../src/film/storyboard.js";
import { TERMINAL_SUBSTITUTES, terminalSafe } from "../src/film/terminal.js";
import { root } from "../src/stack.js";

const MONO = `500 24px "Martian Mono"`;

describe("glyphs", () => {
  it("finds a character the face can't draw (the → that boxed the first cut's caption)", () => {
    expect(missingGlyphs(root, captionFont(64), "TASKS → DECISIONS")).toEqual(["→"]);
    expect(missingGlyphs(root, captionFont(64), "TASKS, DECISIONS")).toEqual([]);
  });

  it("every caption, and the end card, draws in Archivo", () => {
    for (const cue of cuesOf(STORYBOARD)) expect(missingGlyphs(root, captionFont(64), cue.text.toUpperCase()), cue.text).toEqual([]);
    expect(missingGlyphs(root, captionFont(150), END_LINE.toUpperCase())).toEqual([]);
    expect(missingGlyphs(root, MONO, END_URL)).toEqual([]);
  });

  it("the terminal's substitutes draw in Martian Mono, and replace what it can't", () => {
    expect(missingGlyphs(root, MONO, Object.values(TERMINAL_SUBSTITUTES).join(""))).toEqual([]);
    const safe = terminalSafe({ agent: "herdr:x · brainz MCP", command: "get_context()", output: ["Journey: install → consent — done…"] });
    expect(safe.output[0]).toBe("Journey: install -> consent - done...");
    expect(missingGlyphs(root, MONO, [safe.agent, safe.command, ...safe.output].join(""))).toEqual([]);
  });
});
