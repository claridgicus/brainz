/**
 * The film's end card, Autopsy Plate: the brain-pink field, the Brainz mark
 * (the same SVG as `flows/cards.ts` and Mark.svelte) on its square ink tile,
 * the line in ink condensed caps, and the address in Martian Mono. Painted
 * natively at the cut's size, frame by frame: it animates in and the plate
 * grid drifts a pixel a frame, so the film's last seconds are 60 distinct
 * frames a second like the rest (a still card read as a drop in frame rate).
 */
import { spawn } from "node:child_process";
import { createCanvas, loadImage, type Image, type SKRSContext2D } from "@napi-rs/canvas";
import { INK, PINK, captionFont } from "./captions.js";
import { FILM_CANVAS, FILM_FPS, type Aspect } from "./storyboard.js";

export const END_LINE = "Give your agent fleet a shared brain";
export const END_URL = "brainz.brownmatter.ai";

const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="400" height="400">
<path fill="#F58EA8" d="M32 20 A13 13 0 0 1 54 13 A13 13 0 0 1 76 20 A12 12 0 0 1 91 33 A10.2 10.2 0 0 0 76 46 A6.1 6.1 0 0 0 76 58 A7.7 7.7 0 0 0 88 67 A14 14 0 0 1 68 86 A13 13 0 0 1 44 88 A13 13 0 0 1 22 80 A13 13 0 0 1 10 60 A12 12 0 0 1 12 38 A15 15 0 0 1 32 20 Z"/>
<g fill="none" stroke="#C24D6F" stroke-width="7" stroke-linecap="round"><path d="M55 14 C50 24 57 32 49 44"/><path d="M22 42 C33 35 31 52 42 47"/><path d="M33 69 C44 62 42 77 55 71"/></g>
<circle fill="#A4C93F" cx="92" cy="48" r="3.4"/><circle fill="#A4C93F" cx="96" cy="59" r="2.4"/>
</svg>`;

/** The line, broken where it reads: "a" starts the second line (the square sizes the type down to fit). */
export const endLines = (_aspect: Aspect): ReadonlyArray<string> => ["Give your agent fleet", "a shared brain"];

/** The plate grid's pitch on the pink field, px (DESIGN.md's 32px plate grid). */
const GRID = 32;

/** How fast the grid drifts, px per ms: one pixel a frame at 60fps, so no two frames are alike. */
const DRIFT = 60 / 1000;

const clamp01 = (u: number) => Math.min(1, Math.max(0, u));
const easeOut = (u: number) => 1 - Math.pow(1 - clamp01(u), 3);

/**
 * Draw the end card as it stands `t` ms into its shot: the plate grid
 * drifting on the pink field throughout; the mark's tile settling in, the
 * line rising in a line at a time, and the address typing out.
 */
const drawEndCard = (context: SKRSContext2D, aspect: Aspect, mark: Image, t: number): void => {
  const { width, height } = FILM_CANVAS[aspect];
  (context as unknown as { fontStretch: string }).fontStretch = "condensed";
  context.globalAlpha = 1;
  context.fillStyle = PINK;
  context.fillRect(0, 0, width, height);
  const offset = (t * DRIFT) % GRID;
  context.strokeStyle = "rgba(17, 17, 17, 0.09)";
  context.lineWidth = 1;
  context.beginPath();
  for (let x = -GRID + offset; x < width + GRID; x += GRID) {
    context.moveTo(Math.round(x) + 0.5, 0);
    context.lineTo(Math.round(x) + 0.5, height);
  }
  for (let y = -GRID + offset; y < height + GRID; y += GRID) {
    context.moveTo(0, Math.round(y) + 0.5);
    context.lineTo(width, Math.round(y) + 0.5);
  }
  context.stroke();

  const left = aspect === "wide" ? 200 : 110;
  const tile = aspect === "wide" ? 150 : 140;
  const lines = endLines(aspect);
  // The largest heading size at which the longest line fits the card's width.
  let size = aspect === "wide" ? 150 : 128;
  context.font = captionFont(size);
  const widest = () => Math.max(...lines.map((line) => context.measureText(line.toUpperCase()).width));
  while (size > 60 && widest() > width - left * 2) {
    size -= 2;
    context.font = captionFont(size);
  }
  const lineHeight = Math.round(size * 0.86);
  const block = tile + 56 + lines.length * lineHeight + 40 + 44;
  let y = Math.round((height - block) / 2);

  // The mark: in over the first 450ms.
  const m = easeOut(t / 450);
  context.globalAlpha = m;
  const grow = 0.86 + 0.14 * m;
  const tx = left + (tile * (1 - grow)) / 2;
  const ty = y + (tile * (1 - grow)) / 2;
  context.fillStyle = INK;
  context.beginPath();
  context.roundRect(tx, ty, tile * grow, tile * grow, 2);
  context.fill();
  const inset = tile * grow * 0.16;
  context.drawImage(mark, tx + inset, ty + inset, tile * grow - inset * 2, tile * grow - inset * 2);
  y += tile + 56;

  // The line: each row rises 28px into place, 140ms after the one before.
  context.fillStyle = INK;
  context.textBaseline = "top";
  context.font = captionFont(size);
  lines.forEach((line, i) => {
    const u = easeOut((t - 250 - i * 140) / 520);
    context.globalAlpha = u;
    context.fillText(line.toUpperCase(), left - Math.round(size * 0.04), y + 28 * (1 - u));
    y += lineHeight;
  });
  y += 40;

  // The address types out after the line lands.
  const typed = Math.max(0, Math.min(END_URL.length, Math.floor((t - 1000) / 40)));
  context.globalAlpha = 1;
  context.fillStyle = "#260812";
  context.font = `500 ${aspect === "wide" ? 40 : 36}px "Martian Mono"`;
  context.fillText(END_URL.slice(0, typed), left, y);
};

const markImage = (): Promise<Image> => loadImage(Buffer.from(MARK_SVG));

/** A PNG of the end card, settled (its last frame). */
export const renderEndCard = async (aspect: Aspect, t = 5000): Promise<Buffer> => {
  const { width, height } = FILM_CANVAS[aspect];
  const canvas = createCanvas(width, height);
  drawEndCard(canvas.getContext("2d"), aspect, await markImage(), t);
  return canvas.toBuffer("image/png");
};

/** The end card's shot, `ms` long, drawn frame by frame at 60fps into an MP4 the cut reads. */
export const endCardClip = async (aspect: Aspect, ms: number, output: string): Promise<void> => {
  const { width, height } = FILM_CANVAS[aspect];
  const mark = await markImage();
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${width}x${height}`, "-r", String(FILM_FPS), "-i", "-",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-pix_fmt", "yuv420p", output,
    ],
    { stdio: ["pipe", "ignore", "inherit"] },
  );
  const done = new Promise<number>((resolve, reject) => {
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => resolve(code ?? -1));
  });
  const frames = Math.ceil((ms / 1000) * FILM_FPS);
  for (let i = 0; i < frames; i++) {
    drawEndCard(context, aspect, mark, (i * 1000) / FILM_FPS);
    const pixels = Buffer.from(context.getImageData(0, 0, width, height).data.buffer);
    if (!ffmpeg.stdin.write(pixels)) await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
  }
  ffmpeg.stdin.end();
  const code = await done;
  if (code !== 0) throw new Error(`ffmpeg exited ${code} rendering the end card`);
};
