/**
 * The film's cut: one clip per storyboard shot, joined with the shot's
 * transition, captions burned in, encoded to Twitter's spec — H.264 High,
 * yuv420p, 60fps, moov atom up front (`+faststart`), no audio track.
 *
 * Pure argument builders (tested) plus the checks a finished file must
 * pass. Each clip is trimmed to exactly `clipLength(shot)`, so a shot
 * starts at the sum of the lengths before it: a cut is a concat, a
 * dissolve or a whip an `xfade` at the next shot's start over the
 * outgoing clip's overlap. The last shot's final frame is held for the
 * storyboard's end hold.
 */
import { FILM_CANVAS, FILM_FPS, clipLength, cuesOf, startsOf, type Aspect, type Shot } from "./storyboard.js";

/** Caption fade in and out, ms. */
export const CAPTION_FADE_MS = 150;

/** x264 quality: visually lossless for flat UI and fine points; the feed re-encodes anyway. */
export const CRF = 17;

const s = (ms: number): string => (ms / 1000).toFixed(3);

export interface CutInput {
  readonly aspect: Aspect;
  readonly shots: ReadonlyArray<Shot>;
  /** One video file per shot, in order, each at least `clipLength(shot)` long. */
  readonly clips: ReadonlyArray<string>;
  /** One caption PNG per cue (`cuesOf(shots)` order), full frame, transparent around the tile. */
  readonly captions: ReadonlyArray<string>;
  readonly output: string;
  readonly ffmpegThreads?: number;
}

/** The ffmpeg arguments that cut, caption and encode the film. */
export const cutArgs = (input: CutInput): string[] => {
  const { aspect, shots, clips, captions } = input;
  if (clips.length !== shots.length) throw new Error(`${shots.length} shots but ${clips.length} clips`);
  const cues = cuesOf(shots);
  if (captions.length !== cues.length) throw new Error(`${cues.length} captions but ${captions.length} images`);
  const { width, height } = FILM_CANVAS[aspect];
  const starts = startsOf(shots);
  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const clip of clips) args.push("-i", clip);
  cues.forEach((cue, i) => args.push("-loop", "1", "-framerate", String(FILM_FPS), "-t", s(cue.to - cue.from), "-i", captions[i]!));

  const graph: string[] = [];
  shots.forEach((shot, i) => {
    graph.push(
      // Padded (last frame held) then trimmed: a clip a frame short would end the film at the next xfade.
      `[${i}:v]tpad=stop_mode=clone:stop_duration=${s(clipLength(shot))},trim=duration=${s(clipLength(shot))},setpts=PTS-STARTPTS,fps=${FILM_FPS},` +
        `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p,settb=1/${FILM_FPS}[c${i}]`,
    );
  });
  let acc = "c0";
  for (let i = 1; i < shots.length; i++) {
    const out = shots[i - 1]!.out;
    const next = `j${i}`;
    if (out.kind === "dissolve" || out.kind === "whip") {
      const transition = out.kind === "whip" ? "hblur" : "fade";
      graph.push(`[${acc}][c${i}]xfade=transition=${transition}:duration=${s(out.ms)}:offset=${s(starts[i]!)}[${next}]`);
    } else {
      // concat hands back a microsecond timebase; xfade wants both sides on the frame clock.
      graph.push(`[${acc}][c${i}]concat=n=2:v=1:a=0,settb=1/${FILM_FPS}[${next}]`);
    }
    acc = next;
  }
  const last = shots.at(-1)!;
  if (last.out.kind === "end" && last.out.holdMs > 0) {
    graph.push(`[${acc}]tpad=stop_mode=clone:stop_duration=${s(last.out.holdMs)}[held]`);
    acc = "held";
  }
  cues.forEach((cue, i) => {
    const input = shots.length + i;
    const length = cue.to - cue.from;
    const fade = Math.min(CAPTION_FADE_MS, length / 4);
    graph.push(
      `[${input}:v]format=rgba,fade=t=in:st=0:d=${s(fade)}:alpha=1,fade=t=out:st=${s(length - fade)}:d=${s(fade)}:alpha=1,` +
        `setpts=PTS-STARTPTS+${s(cue.from)}/TB[cap${i}]`,
    );
    graph.push(`[${acc}][cap${i}]overlay=eof_action=pass:format=auto[o${i}]`);
    acc = `o${i}`;
  });
  // Recorded frames are JPEGs (full range); the feed wants limited-range yuv420p, said outright.
  graph.push(`[${acc}]scale=out_range=tv,format=yuv420p[film]`);

  args.push(
    "-filter_complex", graph.join(";"),
    "-map", "[film]",
    "-an",
    "-c:v", "libx264",
    "-profile:v", "high",
    "-level:v", "4.2",
    "-pix_fmt", "yuv420p",
    "-color_range", "tv",
    "-r", String(FILM_FPS),
    "-preset", "slow",
    "-crf", String(CRF),
    "-maxrate", "25M",
    "-bufsize", "50M",
    "-movflags", "+faststart",
  );
  if (input.ffmpegThreads !== undefined) args.push("-threads", String(input.ffmpegThreads));
  args.push(input.output);
  return args;
};

/** The ffmpeg arguments for the poster: one frame of the cut at `atMs`, as a JPEG. */
export const posterArgs = (film: string, atMs: number, output: string): string[] => [
  "-y", "-hide_banner", "-loglevel", "error",
  "-ss", s(atMs),
  "-i", film,
  "-frames:v", "1",
  "-q:v", "2",
  output,
];

/** What ffprobe says about a finished cut (`-show_streams -show_format -of json`). */
export interface Probe {
  readonly streams: ReadonlyArray<{
    readonly codec_type?: string;
    readonly codec_name?: string;
    readonly profile?: string;
    readonly pix_fmt?: string;
    readonly width?: number;
    readonly height?: number;
    readonly avg_frame_rate?: string;
  }>;
  readonly format: { readonly duration?: string; readonly size?: string };
}

/** Twitter's limits for an uploaded video. */
export const TWITTER = { maxSeconds: 140, maxBytes: 512 * 1024 * 1024, maxFps: 60 } as const;

const rate = (fraction: string | undefined): number => {
  const [n = "0", d = "1"] = (fraction ?? "0/1").split("/");
  return Number(d) === 0 ? 0 : Number(n) / Number(d);
};

/** Why a cut would not go up as it is; empty when it meets the spec. */
export const probeProblems = (
  probe: Probe,
  aspect: Aspect,
  faststart: boolean,
  /** The length the storyboard asks for, ms: a cut more than a frame off it is truncated or padded. */
  expectedMs?: number,
): ReadonlyArray<string> => {
  const problems: string[] = [];
  const video = probe.streams.filter((stream) => stream.codec_type === "video");
  if (video.length !== 1) return [`expected one video stream, found ${video.length}`];
  const v = video[0]!;
  if (v.codec_name !== "h264") problems.push(`codec ${v.codec_name}, not h264`);
  if (v.profile !== "High") problems.push(`profile ${v.profile}, not High`);
  if (v.pix_fmt !== "yuv420p") problems.push(`pixel format ${v.pix_fmt}, not yuv420p`);
  const { width, height } = FILM_CANVAS[aspect];
  if (v.width !== width || v.height !== height) problems.push(`${v.width}×${v.height}, not ${width}×${height}`);
  const fps = rate(v.avg_frame_rate);
  if (fps > TWITTER.maxFps + 0.01) problems.push(`${fps.toFixed(2)}fps, over ${TWITTER.maxFps}`);
  const seconds = Number(probe.format.duration ?? "0");
  if (!(seconds > 0) || seconds > TWITTER.maxSeconds) problems.push(`${seconds}s long, outside (0, ${TWITTER.maxSeconds}]`);
  if (expectedMs !== undefined && Math.abs(seconds * 1000 - expectedMs) > 1000 / TWITTER.maxFps + 1) {
    problems.push(`${seconds}s long, not the storyboard's ${(expectedMs / 1000).toFixed(3)}s`);
  }
  const bytes = Number(probe.format.size ?? "0");
  if (bytes > TWITTER.maxBytes) problems.push(`${bytes} bytes, over 512MB`);
  if (probe.streams.some((stream) => stream.codec_type === "audio")) problems.push("has an audio track (the film is silent)");
  if (!faststart) problems.push("the moov atom is not at the front (faststart)");
  return problems;
};

/**
 * Does an MP4 put its `moov` box before its `mdat` (faststart)? Walks the
 * top-level boxes of the file's head.
 */
export const moovFirst = (head: Uint8Array): boolean => {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let at = 0;
  while (at + 8 <= head.byteLength) {
    let size = view.getUint32(at);
    const type = String.fromCharCode(head[at + 4]!, head[at + 5]!, head[at + 6]!, head[at + 7]!);
    if (type === "moov") return true;
    if (type === "mdat") return false;
    if (size === 1 && at + 16 <= head.byteLength) size = Number(view.getBigUint64(at + 8));
    if (size < 8) return false;
    at += size;
  }
  return false;
};
