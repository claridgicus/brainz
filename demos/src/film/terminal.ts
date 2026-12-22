/**
 * The MCP moment's terminal: an agent types a `get_context` call and the
 * briefing streams back, a line at a time. `terminalAt` is the pure
 * timeline (what is on screen at `t`); `renderTerminal` paints one frame
 * of it on the Gource plate, and `terminalClip` streams every frame of the
 * shot into ffmpeg. The output shown is a real `get_context` result from
 * the recorded vault (a transcript file); never typed-up text.
 */
import { spawn } from "node:child_process";
import { createCanvas } from "@napi-rs/canvas";
import { PINK, missingGlyphs } from "./captions.js";
import { FILM_CANVAS, FILM_FPS, type Aspect } from "./storyboard.js";

export interface Transcript {
  /** Who is asking, shown in the prompt (an agent lane, e.g. `herdr:gource`). */
  readonly agent: string;
  /** The call as typed. */
  readonly command: string;
  /** The briefing's lines as they come back. */
  readonly output: ReadonlyArray<string>;
}

/**
 * Characters a vault's text often carries that the terminal's Martian Mono
 * (a Latin subset) can't draw, and what the terminal shows instead.
 */
export const TERMINAL_SUBSTITUTES: Readonly<Record<string, string>> = {
  "→": "->", "←": "<-", "↔": "<->", "⇒": "=>", "≥": ">=", "≤": "<=", "≠": "!=", "×": "x",
  "✓": "v", "✗": "x", "•": "*", "…": "...", "—": "-", "–": "-", "“": '"', "”": '"', "‘": "'", "’": "'",
};

/** A transcript with its text in characters the terminal can draw (`missingGlyphs` checks the rest). */
export const terminalSafe = (transcript: Transcript): Transcript => {
  const safe = (line: string) => [...line].map((c) => TERMINAL_SUBSTITUTES[c] ?? c).join("");
  return { agent: safe(transcript.agent), command: safe(transcript.command), output: transcript.output.map(safe) };
};

/** The pace: a beat before typing, per-key, the wait for the answer, per line. */
export const TERMINAL_PACE = { leadMs: 300, keyMs: 32, answerMs: 350, lineMs: 110, blinkMs: 530 } as const;

export interface TerminalFrame {
  /** How much of the command is typed. */
  readonly typed: string;
  /** Output lines showing so far. */
  readonly lines: ReadonlyArray<string>;
  /** The block cursor is drawn (blinks while idle, solid while typing). */
  readonly cursor: boolean;
}

/** What the terminal shows `t` ms into the shot. */
export const terminalAt = (transcript: Transcript, t: number): TerminalFrame => {
  const { leadMs, keyMs, answerMs, lineMs, blinkMs } = TERMINAL_PACE;
  const typedChars = Math.max(0, Math.min(transcript.command.length, Math.floor((t - leadMs) / keyMs)));
  const typedAt = leadMs + transcript.command.length * keyMs;
  const answerAt = typedAt + answerMs;
  const lineCount = t < answerAt ? 0 : Math.min(transcript.output.length, 1 + Math.floor((t - answerAt) / lineMs));
  const typing = t >= leadMs && t < typedAt;
  return {
    typed: transcript.command.slice(0, typedChars),
    lines: transcript.output.slice(0, lineCount),
    cursor: typing || Math.floor(t / blinkMs) % 2 === 0,
  };
};

const PLATE = "#0f0f0e";
const PANEL = "#171716";
const BONE = "#e9e6df";
const DIM = "#8b8880";
const GREEN = "#7fd18b";

/** `text` cut to fit `width` (by `measure`), ending "..." when it was cut: ASCII, so the mono face draws it. */
export const fitLine = (measure: (text: string) => number, text: string, width: number): string => {
  if (measure(text) <= width) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(`${text.slice(0, mid).trimEnd()}...`) <= width) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo).trimEnd()}...`;
};

/** The largest size from `start` down to `min` at which `measure(size)` fits `width` (`min` if none does). */
export const fitFontSize = (measure: (size: number) => number, start: number, min: number, width: number): number => {
  let size = start;
  while (size > min && measure(size) > width) size -= 1;
  return size;
};

/** A terminal frame's size: the whole cut, or the part of a split it fills. */
export interface TerminalSize {
  readonly width: number;
  readonly height: number;
  /** Room kept free at the bottom for the caption, px. */
  readonly captionRoom: number;
}

/** The terminal filling the whole cut (the animatic). */
export const fullFrame = (aspect: Aspect): TerminalSize => ({ ...FILM_CANVAS[aspect], captionRoom: 180 });

/** One frame of the terminal, as raw RGBA pixels. */
export const renderTerminal = (aspect: Aspect, transcript: Transcript, frame: TerminalFrame, size: TerminalSize = fullFrame(aspect)): Buffer => {
  const { width, height } = size;
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = PLATE;
  context.fillRect(0, 0, width, height);
  const margin = Math.round(Math.min(width, height) * 0.06);
  const panel = { x: margin, y: margin, width: width - margin * 2, height: height - margin * 2 - size.captionRoom };
  context.fillStyle = PANEL;
  context.beginPath();
  context.roundRect(panel.x, panel.y, panel.width, panel.height, 6);
  context.fill();
  // The title bar: three lights and the agent.
  ["#e2457a", "#d9a441", "#7fd18b"].forEach((colour, i) => {
    context.fillStyle = colour;
    context.beginPath();
    context.arc(panel.x + 28 + i * 24, panel.y + 26, 7, 0, Math.PI * 2);
    context.fill();
  });
  const left = panel.x + 32;
  const inner = panel.x + panel.width - 24 - left;
  // The type shrinks until the whole command fits beside the prompt (the command is the shot's point).
  const type = fitFontSize(
    (size) => {
      context.font = `500 ${size}px "Martian Mono"`;
      return context.measureText(transcript.command).width + size * 1.2 + size * 0.8;
    },
    Math.max(16, Math.min(26, Math.round(panel.width / 44))),
    12,
    inner,
  );
  context.font = `500 ${type}px "Martian Mono"`;
  context.textBaseline = "top";
  context.fillStyle = DIM;
  context.fillText(fitLine((t) => context.measureText(t).width, transcript.agent, panel.width - 134), panel.x + 110, panel.y + 12);
  const lineHeight = Math.round(type * 1.5);
  let y = panel.y + 70;
  context.fillStyle = GREEN;
  context.fillText("›", left, y);
  context.fillStyle = BONE;
  // Fitted as well, should even the smallest type not hold it: nothing crosses the panel's edge.
  const typed = fitLine((t) => context.measureText(t).width, frame.typed, inner - type * 1.2 - type * 0.8);
  const typedWidth = context.measureText(typed).width;
  context.fillText(typed, left + type * 1.2, y);
  if (frame.cursor && frame.lines.length === 0) {
    context.fillStyle = PINK;
    context.fillRect(left + type * 1.2 + typedWidth + 4, y + 2, type * 0.6, type * 1.1);
  }
  y += lineHeight * 1.4;
  const room = panel.y + panel.height - 24;
  const visible = Math.max(0, Math.floor((room - y) / lineHeight));
  // Every line stays inside the panel: ellipsized to its inner width, and clipped to it besides.
  context.save();
  context.beginPath();
  context.rect(panel.x, panel.y, panel.width, panel.height);
  context.clip();
  for (const line of frame.lines.slice(-visible)) {
    // A heading line (markdown "#") in pink caps; ids in bone; the rest dim.
    const heading = line.startsWith("#");
    context.fillStyle = heading ? PINK : line.startsWith("-") ? BONE : DIM;
    const text = heading ? line.replace(/^#+\s*/, "").toUpperCase() : line;
    context.fillText(fitLine((t) => context.measureText(t).width, text, inner), left, y);
    y += lineHeight;
  }
  context.restore();
  return Buffer.from(context.getImageData(0, 0, width, height).data.buffer);
};

/** Render the terminal shot, `ms` long, into an MP4 the cut reads. */
export const terminalClip = async (
  aspect: Aspect,
  raw: Transcript,
  ms: number,
  output: string,
  size: TerminalSize = fullFrame(aspect),
  root?: string,
): Promise<void> => {
  const transcript = terminalSafe(raw);
  if (root !== undefined) {
    const text = [transcript.agent, transcript.command, ...transcript.output].join("\n");
    const unknown = missingGlyphs(root, `500 24px "Martian Mono"`, text);
    if (unknown.length > 0) throw new Error(`the terminal can't draw: ${unknown.join(" ")} (add them to TERMINAL_SUBSTITUTES)`);
  }
  const { width, height } = size;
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
    const pixels = renderTerminal(aspect, transcript, terminalAt(transcript, (i * 1000) / FILM_FPS), size);
    if (!ffmpeg.stdin.write(pixels)) await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
  }
  ffmpeg.stdin.end();
  const code = await done;
  if (code !== 0) throw new Error(`ffmpeg exited ${code} rendering the terminal`);
};
