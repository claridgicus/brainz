/**
 * The MCP shot's split: the terminal on one side, the sphere (dimmed, still
 * turning) on the other — side by side on the wide cut (terminal 40% on the
 * left), stacked on the square (terminal 45% on top). Pure layout plus the
 * ffmpeg arguments that join the two clips.
 */
import { FILM_CANVAS, FILM_FPS, type Aspect } from "./storyboard.js";
import type { TerminalSize } from "./terminal.js";

export interface SplitLayout {
  /** The terminal's frame (it is rendered at this size). */
  readonly terminal: TerminalSize;
  /** The sphere's part of the frame. */
  readonly sphere: { readonly width: number; readonly height: number };
  readonly stack: "h" | "v";
}

/** Even sizes only: yuv420p halves the chroma planes. */
const even = (n: number) => Math.round(n / 2) * 2;

export const splitLayout = (aspect: Aspect): SplitLayout => {
  const { width, height } = FILM_CANVAS[aspect];
  if (aspect === "wide") {
    const left = even(width * 0.4);
    return { terminal: { width: left, height, captionRoom: 180 }, sphere: { width: width - left, height }, stack: "h" };
  }
  const top = even(height * 0.45);
  return { terminal: { width, height: top, captionRoom: 0 }, sphere: { width, height: height - top }, stack: "v" };
};

/** How much the sphere is dimmed behind the terminal (ffmpeg `eq` brightness). */
export const SPHERE_DIM = -0.12;

/** Join the sphere clip (full frame, centre-cropped to its part) and the terminal clip. */
export const splitArgs = (aspect: Aspect, sphere: string, terminal: string, lengthMs: number, output: string): string[] => {
  const layout = splitLayout(aspect);
  const { width, height } = layout.sphere;
  const order = layout.stack === "h" ? "[t][s]hstack=inputs=2" : "[t][s]vstack=inputs=2";
  return [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", sphere,
    "-i", terminal,
    "-filter_complex",
    `[0:v]crop=${width}:${height},eq=brightness=${SPHERE_DIM}:saturation=0.85,setsar=1[s];[1:v]setsar=1[t];${order},fps=${FILM_FPS},format=yuv420p[v]`,
    "-map", "[v]",
    "-t", (lengthMs / 1000).toFixed(3),
    "-c:v", "libx264", "-preset", "medium", "-crf", "12",
    output,
  ];
};
