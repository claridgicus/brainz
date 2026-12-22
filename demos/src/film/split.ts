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
export const SPHERE_DIM = -0.03;

/**
 * How far the sphere's part is zoomed in on the upper middle of its frame,
 * where the click view holds the hub: the sphere fills its half instead of
 * floating small in the dark.
 */
export const SPHERE_ZOOM: Readonly<Record<Aspect, number>> = {
  // The wide half is narrow and the take's orbit carries the hub right of centre: a gentler zoom keeps it in.
  wide: 1.12,
  square: 1.3,
};

/** The part of the full-frame sphere clip shown: its half's shape, zoomed toward the hub (upper right on the wide take, upper middle on the square). */
export const sphereCrop = (aspect: Aspect): string => {
  const { width: fw, height: fh } = FILM_CANVAS[aspect];
  const { width, height } = splitLayout(aspect).sphere;
  const scale = Math.min(fw / width, fh / height) / SPHERE_ZOOM[aspect];
  const cw = even(width * scale);
  const ch = even(height * scale);
  // Wide: the take's orbit leaves the hub right of centre, so the crop hugs the right edge (the vault stays in).
  const x = aspect === "wide" ? fw - cw : even((fw - cw) / 2);
  // Wide: from the top edge, so the counters panel in the corner stays whole.
  const y = aspect === "wide" ? 0 : even(Math.max(0, (fh - ch) * 0.25));
  return `crop=${cw}:${ch}:${x}:${y}`;
};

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
    `[0:v]${sphereCrop(aspect)},scale=${width}:${height}:flags=lanczos,eq=brightness=${SPHERE_DIM},setsar=1[s];[1:v]setsar=1[t];${order},fps=${FILM_FPS},format=yuv420p[v]`,
    "-map", "[v]",
    "-t", (lengthMs / 1000).toFixed(3),
    "-c:v", "libx264", "-preset", "medium", "-crf", "12",
    output,
  ];
};
