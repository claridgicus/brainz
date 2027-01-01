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

const NAMED_REFS: Record<string, string> = { amp: "&", colon: ":", Tab: "\t", NewLine: "\n" };

/**
 * The URL a browser sees in an href: marked leaves character references in, and
 * the browser decodes them. Only the named ones that can spell a scheme matter here.
 */
function decodeRefs(href: string): string {
  return href.replace(/&(?:#x([0-9a-f]+);?|#([0-9]+);?|(amp|colon|Tab|NewLine);)/gi, (ref, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED_REFS[name] ?? ref;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });
}

function isSafeUrl(href: string): boolean {
  // Browsers also drop tabs and newlines anywhere, and leading control characters.
  const url = decodeRefs(href).replace(/[\t\r\n]/g, "").replace(/^[\0-\x20]+/, "");
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url);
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
      if (!isSafeUrl(t.href)) t.href = "#";
    }
  },
});

/** Render note markdown to HTML with raw HTML escaped and URLs sanitized. */
export function renderMarkdown(source: string): string {
  return md.parse(source, { async: false }) as string;
}
