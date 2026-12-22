/**
 * Burned-in captions, Autopsy Plate style: ink condensed caps on a
 * brain-pink tile. They have to read muted in a scrolling feed, so they
 * are large, short and high-contrast, and they sit where both cuts keep
 * them: inside the centre 1080px column (all of the square cut) and clear
 * of the bottom strip where Twitter draws its progress bar and controls.
 *
 * `captionBox` is the pure layout; `renderCaption` paints a full-frame
 * transparent PNG with the tile on it, which the cut overlays for the
 * caption's time on screen.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GlobalFonts, createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { FILM_CANVAS, type Aspect } from "./storyboard.js";

export const PINK = "#e2457a";
export const INK = "#111111";

/** Width of the column both cuts share, px. */
export const SAFE_COLUMN = 1080;

/** Bottom of the tile above the frame's bottom edge, px: clear of Twitter's controls. */
export const BOTTOM_MARGIN = 140;

/** Caption type size, px, per cut (the square plays smaller in the feed, but has less width). */
export const CAPTION_SIZE: Readonly<Record<Aspect, number>> = { wide: 64, square: 60 };

/** Space inside the tile around the text, px. */
export const PAD_X = 28;
export const PAD_Y = 16;

/** The smallest a long caption may shrink to before it is a script problem. */
export const MIN_CAPTION_SIZE = 44;

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Where a caption's tile goes, given a way to measure its text at a size:
 * centred in the shared column, its bottom `BOTTOM_MARGIN` above the
 * frame's, the type shrunk (never below `MIN_CAPTION_SIZE`) until the tile
 * fits the column with a margin.
 */
export const captionBox = (
  aspect: Aspect,
  measure: (size: number) => number,
): { readonly box: Box; readonly size: number } => {
  const canvas = FILM_CANVAS[aspect];
  const column = Math.min(SAFE_COLUMN, canvas.width);
  const room = column - 2 * 48;
  let size = CAPTION_SIZE[aspect];
  while (size > MIN_CAPTION_SIZE && measure(size) + 2 * PAD_X > room) size -= 2;
  const width = Math.round(measure(size) + 2 * PAD_X);
  const height = Math.round(size * 0.92 + 2 * PAD_Y);
  return {
    size,
    box: {
      x: Math.round((canvas.width - width) / 2),
      y: canvas.height - BOTTOM_MARGIN - height,
      width,
      height,
    },
  };
};

let fontsLoaded = false;

/** Archivo from the app's self-hosted fonts, once; a condensed system face otherwise. */
export const loadFilmFonts = (root: string): void => {
  if (fontsLoaded) return;
  fontsLoaded = true;
  const archivo = join(root, "apps/cloud/static/fonts/archivo-latin.woff2");
  if (existsSync(archivo)) GlobalFonts.registerFromPath(archivo, "Archivo");
  const mono = join(root, "apps/cloud/static/fonts/martian-mono-latin.woff2");
  if (existsSync(mono)) GlobalFonts.registerFromPath(mono, "Martian Mono");
};

/**
 * The caption face at a size: Archivo, heavy (condensed by `fontStretch`).
 * One family only: skia mis-measures a fallback list (a 64px line came back
 * 8000px wide), and Archivo is always registered from the repo.
 */
export const captionFont = (size: number): string => `800 ${size}px Archivo`;

const setCondensed = (context: SKRSContext2D): void => {
  // Archivo's width axis: condensed caps, as the app's headings set them.
  (context as unknown as { fontStretch: string }).fontStretch = "condensed";
};

/** A code point no font has: what a missing glyph draws as (its "tofu"). */
const NO_GLYPH = "\u{10FFFD}";

const drawOne = (font: string, char: string): Buffer => {
  const canvas = createCanvas(96, 96);
  const context = canvas.getContext("2d");
  context.font = font;
  context.fillStyle = "#000";
  context.textBaseline = "middle";
  context.fillText(char, 8, 48);
  return Buffer.from(context.getImageData(0, 0, 96, 96).data.buffer);
};

/**
 * The characters of `text` that `font` can't draw: each one that comes out
 * pixel for pixel like a code point no font has. Spaces are skipped (they
 * draw nothing either way). The film's faces are Latin subsets, so an arrow
 * or a dash outside them would burn a box into every frame.
 */
export const missingGlyphs = (root: string, font: string, text: string): ReadonlyArray<string> => {
  loadFilmFonts(root);
  const tofu = drawOne(font, NO_GLYPH);
  const missing = new Set<string>();
  for (const char of new Set([...text])) {
    if (/\s/.test(char)) continue;
    if (drawOne(font, char).equals(tofu)) missing.add(char);
  }
  return [...missing];
};

/** A full-frame transparent PNG with the caption's tile on it. */
export const renderCaption = (root: string, aspect: Aspect, text: string): Buffer => {
  loadFilmFonts(root);
  const unknown = missingGlyphs(root, captionFont(CAPTION_SIZE[aspect]), text.toUpperCase());
  if (unknown.length > 0) throw new Error(`caption "${text}" has characters Archivo can't draw: ${unknown.join(" ")}`);
  const { width, height } = FILM_CANVAS[aspect];
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  setCondensed(context);
  const upper = text.toUpperCase();
  const { box, size } = captionBox(aspect, (s) => {
    context.font = captionFont(s);
    return context.measureText(upper).width;
  });
  context.fillStyle = PINK;
  context.beginPath();
  context.roundRect(box.x, box.y, box.width, box.height, 2);
  context.fill();
  context.font = captionFont(size);
  context.fillStyle = INK;
  context.textBaseline = "middle";
  context.textAlign = "center";
  context.fillText(upper, box.x + box.width / 2, box.y + box.height / 2 + size * 0.04);
  return canvas.toBuffer("image/png");
};
