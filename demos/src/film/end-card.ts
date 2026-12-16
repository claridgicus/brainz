/**
 * The film's end card, Autopsy Plate: the brain-pink field, the Brainz mark
 * (the same SVG as `flows/cards.ts` and Mark.svelte) on its square ink tile,
 * the line in ink condensed caps, and the address in Martian Mono. Painted
 * natively at the cut's size so it is pixel-exact in both aspects.
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { INK, PINK, captionFont } from "./captions.js";
import { FILM_CANVAS, type Aspect } from "./storyboard.js";

export const END_LINE = "Give your agent fleet a shared brain";
export const END_URL = "brainz.brownmatter.ai";

const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="400" height="400">
<path fill="#F58EA8" d="M32 20 A13 13 0 0 1 54 13 A13 13 0 0 1 76 20 A12 12 0 0 1 91 33 A10.2 10.2 0 0 0 76 46 A6.1 6.1 0 0 0 76 58 A7.7 7.7 0 0 0 88 67 A14 14 0 0 1 68 86 A13 13 0 0 1 44 88 A13 13 0 0 1 22 80 A13 13 0 0 1 10 60 A12 12 0 0 1 12 38 A15 15 0 0 1 32 20 Z"/>
<g fill="none" stroke="#C24D6F" stroke-width="7" stroke-linecap="round"><path d="M55 14 C50 24 57 32 49 44"/><path d="M22 42 C33 35 31 52 42 47"/><path d="M33 69 C44 62 42 77 55 71"/></g>
<circle fill="#A4C93F" cx="92" cy="48" r="3.4"/><circle fill="#A4C93F" cx="96" cy="59" r="2.4"/>
</svg>`;

/** The line broken for the aspect: two lines on the wide cut, three on the square. */
export const endLines = (aspect: Aspect): ReadonlyArray<string> =>
  aspect === "wide" ? ["Give your agent fleet", "a shared brain"] : ["Give your", "agent fleet a", "shared brain"];

/** A PNG of the end card. */
export const renderEndCard = async (aspect: Aspect): Promise<Buffer> => {
  const { width, height } = FILM_CANVAS[aspect];
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  (context as unknown as { fontStretch: string }).fontStretch = "condensed";
  context.fillStyle = PINK;
  context.fillRect(0, 0, width, height);

  const left = aspect === "wide" ? 200 : 110;
  const tile = aspect === "wide" ? 150 : 140;
  const size = aspect === "wide" ? 150 : 128;
  const lines = endLines(aspect);
  const lineHeight = Math.round(size * 0.86);
  const block = tile + 56 + lines.length * lineHeight + 40 + 44;
  let y = Math.round((height - block) / 2);

  context.fillStyle = INK;
  context.beginPath();
  context.roundRect(left, y, tile, tile, 2);
  context.fill();
  const mark = await loadImage(Buffer.from(MARK_SVG));
  const inset = Math.round(tile * 0.16);
  context.drawImage(mark, left + inset, y + inset, tile - inset * 2, tile - inset * 2);
  y += tile + 56;

  context.fillStyle = INK;
  context.textBaseline = "top";
  context.font = captionFont(size);
  for (const line of lines) {
    context.fillText(line.toUpperCase(), left - Math.round(size * 0.04), y);
    y += lineHeight;
  }
  y += 40;
  context.fillStyle = "#260812";
  context.font = `500 ${aspect === "wide" ? 40 : 36}px "Martian Mono"`;
  context.fillText(END_URL, left, y);
  return canvas.toBuffer("image/png");
};
