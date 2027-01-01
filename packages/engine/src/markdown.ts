/**
 * Safe markdown rendering for note bodies, shared by the local viewer and
 * Brainz Cloud through the `@brainz/engine/markdown` subpath (not the index,
 * so only the viewers load `marked`). No DOM needed.
 *
 * Raw HTML in notes is *escaped* (shown as text, never executed), and
 * link/image URLs with a scheme other than http(s)/mailto are neutralized.
 * Wiki-links become internal anchors (href "#concept:<id>") that the viewers
 * intercept for in-app navigation; they are read by the markdown parser, so
 * one inside a code span or block stays as written.
 */
import { Marked, type TokenizerExtension, type Tokens } from "marked";
import { WIKI_LINK_PATTERN } from "./wiki-link.js";

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch] as string);
}

const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);

function isSafeUrl(href: string): boolean {
  const m = /^\s*([a-z][a-z0-9+.-]*):/i.exec(href);
  return m === null || SAFE_SCHEMES.has((m[1] as string).toLowerCase());
}

const WIKI_LINK_AT_START = new RegExp(`^${WIKI_LINK_PATTERN}`);

const wikiLink: TokenizerExtension = {
  name: "wikiLink",
  level: "inline",
  start(src) {
    const i = src.indexOf("[[");
    return i < 0 ? undefined : i;
  },
  tokenizer(src) {
    const m = WIKI_LINK_AT_START.exec(src);
    const id = m?.[1]?.trim();
    if (!m || !id) return undefined;
    const text = m[2]?.trim() || id;
    // `inLink` keeps a bare URL in the label as text: an anchor can't nest.
    const { state } = this.lexer;
    const wasInLink = state.inLink;
    state.inLink = true;
    const tokens = this.lexer.inlineTokens(text);
    state.inLink = wasInLink;
    // A plain `link` token: marked's own renderer and walkTokens below handle it.
    return { type: "link", raw: m[0], href: `#concept:${id}`, title: null, text, tokens };
  },
};

const md = new Marked({
  gfm: true,
  breaks: false,
  useNewRenderer: true,
  extensions: [wikiLink],
  renderer: {
    // Never emit raw HTML from note bodies.
    html(token: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(token.text);
    },
  },
  walkTokens(token) {
    if (token.type === "link" || token.type === "image") {
      const t = token as Tokens.Link | Tokens.Image;
      if (!isSafeUrl(t.href)) t.href = "#";
    }
  },
});

/** Render note markdown to HTML with raw HTML escaped and URLs sanitized. */
export function renderMarkdown(source: string): string {
  return md.parse(source, { async: false }) as string;
}
