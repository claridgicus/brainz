/**
 * Cards: the plain pages a flow shows that the app does not serve — a
 * title, an end card, a stand-in app's "connected" page. Self-contained
 * HTML in the app's design system (DESIGN.md, Autopsy Plate): the pink
 * field, ink condensed caps, the Brainz mark (the same SVG as
 * apps/cloud/src/lib/components/Mark.svelte) on its ink tile.
 */

const MARK = `<svg viewBox="0 0 100 100" width="76" height="76" aria-hidden="true">
<path fill="#F58EA8" d="M32 20 A13 13 0 0 1 54 13 A13 13 0 0 1 76 20 A12 12 0 0 1 91 33 A10.2 10.2 0 0 0 76 46 A6.1 6.1 0 0 0 76 58 A7.7 7.7 0 0 0 88 67 A14 14 0 0 1 68 86 A13 13 0 0 1 44 88 A13 13 0 0 1 22 80 A13 13 0 0 1 10 60 A12 12 0 0 1 12 38 A15 15 0 0 1 32 20 Z"/>
<g fill="none" stroke="#C24D6F" stroke-width="7" stroke-linecap="round"><path d="M55 14 C50 24 57 32 49 44"/><path d="M22 42 C33 35 31 52 42 47"/><path d="M33 69 C44 62 42 77 55 71"/></g>
<circle fill="#A4C93F" cx="92" cy="48" r="3.4"/><circle fill="#A4C93F" cx="96" cy="59" r="2.4"/>
</svg>`;

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export interface CardContent {
  /** A small line above the heading. */
  readonly eyebrow?: string;
  readonly heading: string;
  readonly lines?: ReadonlyArray<string>;
  /** Show the Brainz mark above it all. */
  readonly mark?: boolean;
}

export const card = ({ eyebrow, heading, lines = [], mark = false }: CardContent): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escape(heading)}</title>
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: grid; place-items: center; background: #e2457a; color: #111111;
    /* the app's Archivo when the page can reach /fonts, else a condensed system face */
    font-family: Archivo, "Arial Narrow", "Helvetica Neue", Arial, sans-serif;
  }
  @font-face { font-family: Archivo; font-weight: 100 900; font-stretch: 62% 125%; src: url("/fonts/archivo-latin.woff2") format("woff2"); }
  main { text-align: left; width: min(1100px, 100%); padding: 0 72px; box-sizing: border-box; }
  .mark { display: inline-flex; align-items: center; justify-content: center; width: 112px; height: 112px; background: #111111; border-radius: 2px; margin-bottom: 36px; }
  .eyebrow { font: 500 20px/1.2 ui-monospace, Menlo, monospace; margin: 0 0 18px; }
  h1 { font-size: 112px; font-weight: 850; font-stretch: 64%; line-height: 0.86; text-transform: uppercase; margin: 0 0 30px; }
  p { font-size: 28px; line-height: 1.45; color: #260812; margin: 6px 0; max-width: 34ch; }
</style></head>
<body><main>
${mark ? `<div class="mark">${MARK}</div>` : ""}
${eyebrow === undefined ? "" : `<p class="eyebrow">${escape(eyebrow)}</p>`}
<h1>${escape(heading)}</h1>
${lines.map((line) => `<p>${escape(line)}</p>`).join("\n")}
</main></body></html>`;
