// Safe markdown rendering — ported from packages/web/frontend/markdown.ts
// (same sanitization rules; keep the two in sync).
//
// Sanitization strategy: raw HTML in notes is *escaped* (shown as text, never
// executed) via a renderer override, and link/image URLs with non-http(s)/
// mailto schemes are neutralized via walkTokens. Wiki-links [[id]] /
// [[id|label]] become internal anchors (href "#concept:<id>") that the
// concept panel intercepts for in-app navigation.

import { Marked, type TokenizerAndRendererExtension, type Tokens } from "marked";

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

/** [[id]] / [[id|label]] as an inline token, so links inside code stay literal. */
const wikiLink: TokenizerAndRendererExtension = {
  name: "wikiLink",
  level: "inline",
  start: (src) => src.indexOf("[["),
  tokenizer(src) {
    const m = /^\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/.exec(src);
    if (!m) return undefined;
    const id = (m[1] as string).trim();
    return { type: "wikiLink", raw: m[0], id, label: (m[2] ?? id).trim() };
  },
  renderer: (t) =>
    `<a href="#concept:${escapeHtml(t["id"] as string)}">${escapeHtml(t["label"] as string)}</a>`,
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
      // marked leaves entities in hrefs alone, and the browser decodes them: escape
      // "&" so "javascript&#58;…" stays the relative URL that was checked. Autolinks
      // arrive with "&amp;" already.
      t.href = isSafeUrl(t.href) ? t.href.replace(/&(?!amp;)/g, "&amp;") : "#";
    }
  },
});

/** Render note markdown to HTML with raw HTML escaped and URLs sanitized. */
export function renderMarkdown(source: string): string {
  return md.parse(source, { async: false }) as string;
}
