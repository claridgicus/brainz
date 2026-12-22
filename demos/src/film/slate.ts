/**
 * Slates: a stand-in frame for a shot that has no footage yet — its number,
 * id, camera move and what will be on screen, on the Gource scene's dark
 * plate. The animatic (`cli.ts film animatic`) cuts slates, or a shot's
 * keyframe still where one exists, with the real captions and transitions,
 * so the script can be watched at length before anything is recorded.
 */
import { createCanvas } from "@napi-rs/canvas";
import { FILM_CANVAS, type Aspect, type Shot } from "./storyboard.js";

const PLATE = "#0f0f0e";
const BONE = "#e9e6df";
const DIM = "#8b8880";

/** Break text into lines no wider than `width` at the context's font. */
const wrap = (measure: (text: string) => number, text: string, width: number): string[] => {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const next = line === "" ? word : `${line} ${word}`;
    if (measure(next) > width && line !== "") {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line !== "") lines.push(line);
  return lines;
};

/** A PNG slate for shot `index` (0-based) of the storyboard. */
export const renderSlate = (aspect: Aspect, shot: Shot, index: number, total: number): Buffer => {
  const { width, height } = FILM_CANVAS[aspect];
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = PLATE;
  context.fillRect(0, 0, width, height);
  const left = aspect === "wide" ? 160 : 90;
  const room = width - left * 2;
  context.fillStyle = DIM;
  context.font = `500 26px "Martian Mono", ui-monospace, monospace`;
  context.fillText(`SHOT ${index + 1}/${total} · ${shot.id} · ${(shot.length / 1000).toFixed(1)}s`, left, 170);
  context.fillStyle = BONE;
  context.font = `700 54px Archivo, Arial, sans-serif`;
  let y = 260;
  for (const line of wrap((t) => context.measureText(t).width, shot.screen, room)) {
    context.fillText(line, left, y);
    y += 66;
  }
  context.fillStyle = DIM;
  context.font = `500 30px "Martian Mono", ui-monospace, monospace`;
  y += 20;
  for (const line of wrap((t) => context.measureText(t).width, `camera: ${shot.camera}`, room)) {
    context.fillText(line, left, y);
    y += 42;
  }
  return canvas.toBuffer("image/png");
};
