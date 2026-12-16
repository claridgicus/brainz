#!/usr/bin/env node
/**
 * `npm run demos:film -- animatic|cut [--aspect wide|square|both] [--clips <dir>]
 * [--stills <dir>] [--out <dir>]` — the Twitter film (brainz concept
 * `spec-twitter-demo-storyboard`).
 *
 * - `animatic`: every shot as its keyframe still (`<stills>/<shot>.<aspect>.png`)
 *   or, without one, a slate, cut with the storyboard's timings, transitions
 *   and captions: the script at length, for approval before recording. The
 *   end card is the real one; the MCP shot is the real terminal over
 *   `--transcript <json>` (a `Transcript`), or a marked placeholder.
 * - `cut`: the recorded clips (`<clips>/<shot>.<aspect>.mp4`) cut, captioned
 *   and encoded to Twitter's spec.
 *
 * Both write `brainz-<aspect>[-animatic].mp4` and a poster JPEG into `--out`
 * (default `~/Videos/brainz-twitter`: large binaries stay out of git), then
 * check each file against Twitter's limits with ffprobe. Run it through
 * `mheavy`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, openSync, readSync, closeSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { root } from "../stack.js";
import { loadFilmFonts, renderCaption } from "./captions.js";
import { cutArgs, moovFirst, posterArgs, probeProblems, type Probe } from "./cut.js";
import { renderEndCard } from "./end-card.js";
import { renderSlate } from "./slate.js";
import { terminalClip, type Transcript } from "./terminal.js";
import { FILM_FPS, STORYBOARD, clipLength, cuesOf, startsOf, storyboardProblems, type Aspect } from "./storyboard.js";

const say = (line: string) => console.log(line); // lint: allow-log(CLI output for a person)

interface Flags {
  readonly command: string;
  readonly aspects: ReadonlyArray<Aspect>;
  readonly clips: string | undefined;
  readonly stills: string | undefined;
  readonly transcript: string | undefined;
  readonly out: string;
}

const parse = (argv: ReadonlyArray<string>): Flags => {
  const [command = "", ...rest] = argv;
  const value = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const aspect = value("--aspect") ?? "both";
  if (!["wide", "square", "both"].includes(aspect)) throw new Error(`--aspect is wide, square or both, not ${aspect}`);
  return {
    command,
    aspects: aspect === "both" ? ["wide", "square"] : [aspect as Aspect],
    clips: value("--clips"),
    stills: value("--stills"),
    transcript: value("--transcript"),
    out: value("--out") ?? join(homedir(), "Videos/brainz-twitter"),
  };
};

/** The MCP shot before the real `get_context` output is captured: says what it is. */
const PLACEHOLDER_TRANSCRIPT: Transcript = {
  agent: "herdr:<lane> · brainz MCP",
  command: 'get_context({ query: "<the hub\'s topic>" })',
  output: [
    "# PLACEHOLDER: the real briefing from the recorded vault goes here",
    "- <hub concept> (feature): …",
    "- <decision it inherits> (decision): …",
    "- <spec that governs it> (spec): …",
    "- <task in flight> (task, taken by herdr:…): …",
    '{"included":[…],"truncated":false,"approxTokens":…}',
  ],
};

const ffmpeg = (args: ReadonlyArray<string>) => execFileSync("ffmpeg", args, { stdio: ["ignore", "inherit", "inherit"] });

/** A still held for `ms` as a clip the cut can read. */
const stillClip = (png: string, ms: number, output: string) =>
  ffmpeg([
    "-y", "-hide_banner", "-loglevel", "error",
    "-loop", "1", "-framerate", String(FILM_FPS), "-t", (ms / 1000).toFixed(3), "-i", png,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-pix_fmt", "yuv420p", output,
  ]);

const check = (file: string, aspect: Aspect): ReadonlyArray<string> => {
  const probe = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" }),
  ) as Probe;
  const head = Buffer.alloc(1 << 16);
  const fd = openSync(file, "r");
  const read = readSync(fd, head, 0, head.length, 0);
  closeSync(fd);
  return probeProblems(probe, aspect, moovFirst(head.subarray(0, read)));
};

const run = async (flags: Flags): Promise<number> => {
  if (flags.command !== "animatic" && flags.command !== "cut") {
    say("usage: demos:film -- animatic|cut [--aspect wide|square|both] [--clips <dir>] [--stills <dir>] [--out <dir>]");
    return 2;
  }
  const problems = storyboardProblems(STORYBOARD);
  if (problems.length > 0) {
    for (const problem of problems) say(`storyboard: ${problem}`);
    return 1;
  }
  if (flags.command === "cut" && flags.clips === undefined) throw new Error("cut needs --clips <dir>");
  loadFilmFonts(root);
  const work = join(flags.out, ".work");
  await mkdir(work, { recursive: true });
  const cues = cuesOf(STORYBOARD);
  let failed = 0;
  for (const aspect of flags.aspects) {
    const clips: string[] = [];
    for (const [i, shot] of STORYBOARD.entries()) {
      if (flags.command === "cut") {
        const clip = join(flags.clips!, `${shot.id}.${aspect}.mp4`);
        if (!existsSync(clip)) throw new Error(`no clip for ${shot.id} (${aspect}): ${clip}`);
        clips.push(clip);
        continue;
      }
      const clip = join(work, `animatic-${shot.id}.${aspect}.mp4`);
      if (shot.id === "mcp") {
        const transcript = flags.transcript === undefined
          ? PLACEHOLDER_TRANSCRIPT
          : (JSON.parse(await readFile(flags.transcript, "utf8")) as Transcript);
        await terminalClip(aspect, transcript, clipLength(shot), clip);
        clips.push(clip);
        continue;
      }
      if (shot.id === "end-card") {
        const png = join(work, `end-card.${aspect}.png`);
        await writeFile(png, await renderEndCard(aspect));
        stillClip(png, clipLength(shot), clip);
        clips.push(clip);
        continue;
      }
      const still = flags.stills === undefined ? undefined : join(flags.stills, `${shot.id}.${aspect}.png`);
      let png = still;
      if (png === undefined || !existsSync(png)) {
        png = join(work, `slate-${shot.id}.${aspect}.png`);
        await writeFile(png, renderSlate(aspect, shot, i, STORYBOARD.length));
      }
      stillClip(png, clipLength(shot), clip);
      clips.push(clip);
    }
    const captions: string[] = [];
    for (const [i, cue] of cues.entries()) {
      const png = join(work, `caption-${i}.${aspect}.png`);
      await writeFile(png, renderCaption(root, aspect, cue.text));
      captions.push(png);
    }
    const name = `brainz-${aspect}${flags.command === "animatic" ? "-animatic" : ""}`;
    const output = join(flags.out, `${name}.mp4`);
    ffmpeg(cutArgs({ aspect, shots: STORYBOARD, clips, captions, output }));
    // The poster: the hub click, caption up, a beat after it lands.
    const hub = STORYBOARD.findIndex((shot) => shot.id === "hub-click");
    const posterAt = (startsOf(STORYBOARD)[Math.max(0, hub)] ?? 0) + 2500;
    ffmpeg(posterArgs(output, posterAt, join(flags.out, `${name}-poster.jpg`)));
    const found = check(output, aspect);
    if (found.length === 0) say(`${output}: meets Twitter's spec`);
    for (const problem of found) say(`${output}: ${problem}`);
    failed += found.length;
  }
  return failed === 0 ? 0 : 1;
};

run(parse(process.argv.slice(2))).then(
  (code) => process.exit(code),
  (error: unknown) => {
    say(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
