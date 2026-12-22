#!/usr/bin/env node
/**
 * `npm run demos:film-record -- [--snapshot <file> | --synthetic] [--plan <json>]
 * [--shots <id,…>] [--aspect wide|square|both] [--out <dir>] [--headed]`
 * — record the film's sphere shots (`shots.ts`) in the graph bench: the real
 * GourceScene over the vault snapshot (`snapshot.ts`), served with the bench
 * build from `apps/cloud/bench/graph/dist` (build it first:
 * `npx vite build --config bench/graph/vite.config.ts` in apps/cloud).
 * Each shot's frames land in `<out>/frames/<id>.<aspect>/` with a `take.json`,
 * then become `<out>/<id>.<aspect>.mp4`, a 60fps clip as long as the
 * storyboard wants it (plus its outgoing overlap), ready for `demos:film -- cut`.
 * Where there is no ffmpeg (the GPU boxes) the encoding waits for
 * `--encode --out <dir>` on a machine that has one.
 *
 * WebGL needs a GPU, so this runs whole on a GPU box:
 *   MREMOTE_GPU=1 MREMOTE_PULL=demos/.takes/film mremote -- npm run demos:film-record -- --snapshot demos/.takes/film/snapshot.json --plan demos/.takes/film/plan.json
 * (`BROWSER_PATH` there names its Chrome). `--synthetic` plays the bench's
 * own generated vault instead, for working on the shots without the data.
 */
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve as resolvePath } from "node:path";
import * as stack from "../stack.js";
import { root } from "../stack.js";
import { boardShot, briefingShot, contextTranscript, seedCopy } from "./app-shots.js";
import { loadFilmFonts } from "./captions.js";
import { splitLayout, splitArgs } from "./split.js";
import { terminalClip, type Transcript } from "./terminal.js";
import { Capture, clipArgs, frameList, frameStats, type Frame } from "./capture.js";
import { SPHERE_SHOTS, type ShotPlan } from "./shots.js";
import { FILM_CANVAS, STORYBOARD, clipLength, type Aspect } from "./storyboard.js";

const say = (line: string) => console.log(line); // lint: allow-log(CLI output for a person)

const argv = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** A path flag, relative to where the command was typed (npm runs a workspace script from demos/). */
const pathValue = (name: string): string | undefined => {
  const raw = value(name);
  return raw === undefined ? undefined : resolvePath(process.env.INIT_CWD ?? process.cwd(), raw);
};

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

/** Serve the bench build, and the snapshot at /snapshot.json. */
const serve = (dist: string, snapshot: string | undefined) =>
  new Promise<{ url: string; close: () => void }>((resolve) => {
    const server = createServer((request, response) => {
      const path = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
      const file =
        path === "/snapshot.json" && snapshot !== undefined ? snapshot : resolvePath(dist, `.${path === "/" ? "/index.html" : path}`);
      if (file !== snapshot && !file.startsWith(`${dist}/`)) return void response.writeHead(403).end();
      if (!existsSync(file) || !statSync(file).isFile()) return void response.writeHead(404).end();
      response.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
      createReadStream(file).pipe(response);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });

/** Clip lengths by shot id: the storyboard's, and the MCP shot's for its sphere half. */
const lengthOf = (id: string): number => {
  const shot = STORYBOARD.find((s) => s.id === (id === "mcp-sphere" ? "mcp" : id));
  if (shot === undefined) throw new Error(`no storyboard shot ${id}`);
  return clipLength(shot);
};

/**
 * `--app --snapshot <file> --plan <json>`: the board and briefing shots on a
 * fresh local copy (`app-shots.ts`): build, bring the demos stack up, seed
 * it, film, and take the stack down (`--keep-stack` leaves it up). Runs
 * here, not on a GPU box: the stack is local, and the board needs no WebGL.
 */
const appShots = async (out: string): Promise<void> => {
  const snapshotFile = pathValue("--snapshot");
  const planFile = pathValue("--plan");
  if (snapshotFile === undefined || planFile === undefined) throw new Error("--app needs --snapshot <file> and --plan <json>");
  const picks = JSON.parse(readFileSync(planFile, "utf8")) as { task?: string; hub?: string; agent?: string };
  if (!picks.task) throw new Error("the plan names no briefing task (\"task\")");
  const aspect = value("--aspect") ?? "both";
  const aspects: Aspect[] = aspect === "both" ? ["wide", "square"] : [aspect as Aspect];
  if (!argv.includes("--no-build")) stack.build(say);
  await stack.up(say);
  try {
    const origin = stack.origin();
    const copy = await seedCopy(origin, JSON.parse(readFileSync(snapshotFile, "utf8")), new Date());
    if (copy.unreached.length > 0) say(`left out of the copy (no link reaches them): ${copy.unreached.length}`);
    const plan = { slug: copy.slug, task: picks.task };
    if (picks.hub) {
      const transcript = await contextTranscript(origin, copy.cookies, copy.slug, picks.hub, picks.agent ?? "herdr:agent");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "transcript.json"), JSON.stringify(transcript, null, 2));
      say(`transcript: ${transcript.output.length} lines of get_context on the copy`);
    }
    for (const aspectName of aspects) {
      const { width, height } = FILM_CANVAS[aspectName];
      for (const [id, script] of [["board", boardShot], ["briefing", briefingShot]] as const) {
        const length = lengthOf(id);
        const dir = join(out, "frames", `${id}.${aspectName}`);
        const capture = await Capture.open({ dir, width, height, cookies: copy.cookies, origin, headless: !argv.includes("--headed") });
        let from: number;
        try {
          from = await script(capture, origin, plan, length);
        } catch (error) {
          await capture.stop().catch(() => undefined);
          throw error;
        }
        const frames = await capture.stop();
        const take: TakeRecord = { id, aspect: aspectName, from, length, width, height, frames };
        await writeFile(join(dir, "take.json"), JSON.stringify(take));
        say(`${id} (${aspectName}): ${frames.length} frames over ${(length / 1000).toFixed(1)}s`);
      }
    }
  } finally {
    if (!argv.includes("--keep-stack")) stack.down();
  }
  await encode(out);
};

const main = async (): Promise<void> => {
  if (argv.includes("--encode")) {
    await encode(pathValue("--out") ?? join(root, "demos/.takes/film"));
    return;
  }
  if (argv.includes("--app")) {
    await appShots(pathValue("--out") ?? join(root, "demos/.takes/film"));
    return;
  }
  const dist = join(root, "apps/cloud/bench/graph/dist");
  if (!existsSync(join(dist, "index.html"))) throw new Error(`build the bench first: ${dist} has no index.html`);
  const synthetic = argv.includes("--synthetic");
  const snapshot = pathValue("--snapshot");
  if (!synthetic && snapshot === undefined) throw new Error("pass --snapshot <file> or --synthetic");
  const plan = pathValue("--plan");
  const picks = plan === undefined ? {} : (JSON.parse(readFileSync(plan, "utf8")) as Partial<ShotPlan>);
  const out = pathValue("--out") ?? join(root, "demos/.takes/film");
  const aspect = value("--aspect") ?? "both";
  const aspects: Aspect[] = aspect === "both" ? ["wide", "square"] : [aspect as Aspect];
  const ids = (value("--shots") ?? Object.keys(SPHERE_SHOTS).filter((id) => !synthetic || id !== "burndown").join(",")).split(",");
  const server = await serve(dist, snapshot === undefined ? undefined : resolvePath(snapshot));
  try {
    const base: ShotPlan = {
      scene: `${server.url}/?view=gource${synthetic ? "&n=1500&bursts=6&actors=18" : "&snapshot=/snapshot.json"}`,
      from: picks.from ?? new Date(Date.now() - 60 * 86_400_000).toISOString(),
      to: picks.to ?? new Date().toISOString(),
      speed: picks.speed ?? 100,
      hub: picks.hub ?? "",
      ...(synthetic ? {} : { burndown: `${server.url}/?view=burndown&snapshot=/snapshot.json&scope=${encodeURIComponent((picks as { scope?: string }).scope ?? "")}` }),
    };
    for (const aspectName of aspects) {
      const { width, height } = FILM_CANVAS[aspectName];
      for (const id of ids) {
        const script = SPHERE_SHOTS[id];
        if (script === undefined) throw new Error(`no sphere shot ${id} (have ${Object.keys(SPHERE_SHOTS).join(", ")})`);
        const length = lengthOf(id);
        const dir = join(out, "frames", `${id}.${aspectName}`);
        const capture = await Capture.open({
          dir,
          width,
          height,
          headless: !argv.includes("--headed"),
          ...(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : {}),
        });
        const plan = base.hub === "" && synthetic ? { ...base, hub: await firstHub(capture, base) } : base;
        let from: number;
        try {
          from = await script(capture, plan, length);
        } catch (error) {
          await capture.stop().catch(() => undefined);
          throw error;
        }
        const frames = await capture.stop();
        const take: TakeRecord = { id, aspect: aspectName, from, length, width, height, frames };
        await writeFile(join(dir, "take.json"), JSON.stringify(take));
        say(`${id} (${aspectName}): ${frames.length} frames over ${(length / 1000).toFixed(1)}s`);
      }
    }
  } finally {
    server.close();
  }
  if (hasFfmpeg()) await encode(out);
  else say(`no ffmpeg here: encode the takes where there is one with --encode --out ${out}`);
};

/** What a shot's capture leaves beside its frames for the encoder. */
interface TakeRecord {
  readonly id: string;
  readonly aspect: Aspect;
  /** Capture time the clip starts at, ms. */
  readonly from: number;
  readonly length: number;
  readonly width: number;
  readonly height: number;
  readonly frames: ReadonlyArray<Frame>;
}

const hasFfmpeg = (): boolean => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Every captured take under `<out>/frames` → `<out>/<id>.<aspect>.mp4`, then the MCP split. */
const encode = async (out: string): Promise<void> => {
  encodeTakes(out);
  await mcpSplits(out);
};

/**
 * The MCP shot: the terminal (the transcript, `<out>/transcript.json`) beside
 * the dimmed sphere (`mcp-sphere.<aspect>.mp4`) → `<out>/mcp.<aspect>.mp4`.
 */
const mcpSplits = async (out: string): Promise<void> => {
  const transcriptFile = join(out, "transcript.json");
  if (!existsSync(transcriptFile)) return;
  const transcript = JSON.parse(readFileSync(transcriptFile, "utf8")) as Transcript;
  // Martian Mono for the terminal (without it the canvas falls back to a serif).
  loadFilmFonts(root);
  for (const aspectName of ["wide", "square"] as const) {
    const sphere = join(out, `mcp-sphere.${aspectName}.mp4`);
    if (!existsSync(sphere)) continue;
    const length = lengthOf("mcp");
    const layout = splitLayout(aspectName);
    const terminal = join(out, `mcp-terminal.${aspectName}.mp4`);
    await terminalClip(aspectName, transcript, length, terminal, layout.terminal, root);
    const clip = join(out, `mcp.${aspectName}.mp4`);
    execFileSync("ffmpeg", splitArgs(aspectName, sphere, terminal, length, clip), { stdio: ["ignore", "inherit", "inherit"] });
    say(`${clip}: terminal beside the sphere`);
  }
};

const encodeTakes = (out: string): void => {
  const framesDir = join(out, "frames");
  for (const name of existsSync(framesDir) ? readdirSync(framesDir).sort() : []) {
    const dir = join(framesDir, name);
    const recordFile = join(dir, "take.json");
    if (!existsSync(recordFile)) continue;
    const take = JSON.parse(readFileSync(recordFile, "utf8")) as TakeRecord;
    const list = join(dir, "frames.ffconcat");
    writeFileSync(list, frameList(take.frames, take.from, take.from + take.length, dir));
    const clip = join(out, `${take.id}.${take.aspect}.mp4`);
    execFileSync("ffmpeg", clipArgs(list, take.length, take.width, take.height, clip), { stdio: ["ignore", "inherit", "inherit"] });
    const stats = frameStats(take.frames, take.from, take.from + take.length);
    say(
      `${clip}: ${stats.frames} captured frames for ${(take.length / 1000).toFixed(2)}s ` +
        `(${(stats.frames / (take.length / 1000)).toFixed(1)}fps), ${stats.duplicates} repeat the frame before (${(stats.ratio * 100).toFixed(1)}%)`,
    );
  }
};

/** On the synthetic vault, the best-connected feature stands in for the hub. */
const firstHub = async (capture: Capture, plan: ShotPlan): Promise<string> => {
  await capture.page.goto(plan.scene);
  await capture.until(`!!window.__bench`);
  return capture.page.evaluate(
    `[...window.__bench.graph().nodes].filter((n) => n.type === "feature").sort((a, b) => b.degree - a.degree)[0].id`,
  );
};

main().then(
  () => process.exit(0),
  (error: unknown) => {
    say(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
