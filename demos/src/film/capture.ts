/**
 * Real-time capture for the film's shots. The marketing clips' `Take` credits
 * holds instead of sleeping them, which suits a page that sits still; the
 * film's shots are a WebGL scene that never does, so here every moment is
 * lived through and every frame the page paints (a CDP screencast) is kept
 * with its capture time. `frameList` and `clipArgs` then turn those frames
 * into a constant-rate clip, each frame held until the next one arrived.
 *
 * The cursor is a DOM element injected into the page (an arrow and a click
 * ripple), so it is in the very frames the browser paints.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { FILM_FPS } from "./storyboard.js";

export interface Frame {
  /** When it was painted, ms since `start()`. */
  readonly t: number;
  readonly file: string;
}

export interface CaptureOptions {
  readonly dir: string;
  readonly width: number;
  readonly height: number;
  readonly headless?: boolean;
  /** A GPU box's Chrome (`BROWSER_PATH`); Playwright's Chromium otherwise. */
  readonly executablePath?: string;
  /** A session to set before anything loads (the app shots' demo account), for `origin`. */
  readonly cookies?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly origin?: string;
}

/** Chrome flags for hardware WebGL on the GPU boxes (as bench/graph/gource-shots.mjs uses). */
export const GPU_ARGS = ["--ignore-gpu-blocklist", "--use-angle=vulkan", "--enable-features=Vulkan", "--enable-gpu-rasterization"];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The cursor and its ripple, as a page script (no dependencies, idempotent). */
const CURSOR_SCRIPT = `(() => {
  if (window.__filmCursor) return;
  const root = document.createElement("div");
  root.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;transition:none";
  root.innerHTML = '<svg width="34" height="40" viewBox="0 0 17 20" style="position:absolute;left:-3px;top:-2px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))"><path d="M1 1 L1 16 L5 12.5 L8 19 L10.5 18 L7.6 11.6 L13 11.6 Z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>';
  root.style.opacity = "0";
  document.documentElement.appendChild(root);
  const ripple = (x, y) => {
    const r = document.createElement("div");
    r.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;border:3px solid #e2457a;border-radius:50%;width:16px;height:16px;left:" + (x - 8) + "px;top:" + (y - 8) + "px;transition:transform .5s ease-out,opacity .5s ease-out";
    document.documentElement.appendChild(r);
    requestAnimationFrame(() => { r.style.transform = "scale(5)"; r.style.opacity = "0"; });
    setTimeout(() => r.remove(), 700);
  };
  window.__filmCursor = {
    show(x, y) { root.style.transition = "opacity .25s"; root.style.opacity = "1"; root.style.transform = "translate(" + x + "px," + y + "px)"; },
    hide() { root.style.transition = "opacity .25s"; root.style.opacity = "0"; },
    move(x, y, ms) { root.style.transition = "transform " + ms + "ms cubic-bezier(.65,0,.35,1)"; root.style.transform = "translate(" + x + "px," + y + "px)"; },
    click(x, y) { ripple(x, y); },
  };
})()`;

export class Capture {
  private readonly frames: Frame[] = [];
  private readonly writes: Promise<void>[] = [];
  private cdp: CDPSession | null = null;
  private started = 0;

  private constructor(
    readonly page: Page,
    private readonly browser: Browser,
    private readonly options: CaptureOptions,
  ) {}

  static async open(options: CaptureOptions): Promise<Capture> {
    await mkdir(join(options.dir, "frames"), { recursive: true });
    const browser = await chromium.launch({
      headless: options.headless ?? true,
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      args: GPU_ARGS,
    });
    const context = await browser.newContext({
      viewport: { width: options.width, height: options.height },
      deviceScaleFactor: 1,
      colorScheme: "dark",
      reducedMotion: "no-preference",
      locale: "en-AU",
      timezoneId: "Australia/Melbourne",
    });
    if (options.cookies !== undefined && options.origin !== undefined) {
      await context.addCookies(options.cookies.map((cookie) => ({ ...cookie, url: options.origin! })));
      // The app's dark theme from first paint (ThemeToggle's stored choice).
      await context.addInitScript(`try { localStorage.setItem("brainz-theme", "dark") } catch {}`);
    }
    const page = await context.newPage();
    await page.setContent('<html style="background:#0f0f0e"></html>');
    return new Capture(page, browser, options);
  }

  /** Milliseconds since `start()`. */
  now(): number {
    return performance.now() - this.started;
  }

  /** Start keeping every painted frame. */
  async start(): Promise<void> {
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.started = performance.now();
    this.cdp.on("Page.screencastFrame", (frame) => {
      const t = Math.max(Math.round(this.now()), this.frames.at(-1)?.t ?? 0);
      const file = `frames/${String(this.frames.length).padStart(5, "0")}.jpg`;
      this.frames.push({ t, file });
      this.writes.push(writeFile(join(this.options.dir, file), Buffer.from(frame.data, "base64")));
      void this.cdp?.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
    });
    await this.cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: 92,
      maxWidth: this.options.width,
      maxHeight: this.options.height,
      everyNthFrame: 1,
    });
  }

  /** Stop, close the browser, and hand back the frames. */
  async stop(): Promise<ReadonlyArray<Frame>> {
    if (this.cdp !== null) {
      await this.cdp.send("Page.stopScreencast").catch(() => undefined);
      await this.cdp.detach().catch(() => undefined);
    }
    await Promise.all(this.writes);
    await this.browser.close();
    return this.frames;
  }

  /** Live through `ms`. */
  async hold(ms: number): Promise<void> {
    await sleep(ms);
  }

  /** Wait until a page condition holds (polled), at most `timeout` ms. */
  async until(condition: string, timeout = 30_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!(await this.page.evaluate(condition).catch(() => false))) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${condition}`);
      await sleep(50);
    }
  }

  /** Put the drawn cursor in the page (after a navigation, again). */
  async cursor(): Promise<void> {
    await this.page.evaluate(CURSOR_SCRIPT);
  }

  /** Show the drawn cursor at a point. */
  async showCursor(x: number, y: number): Promise<void> {
    await this.page.evaluate(`window.__filmCursor.show(${x}, ${y})`);
  }

  /** Glide the drawn cursor to a point over `ms` (eased), and wait for it. */
  async glide(x: number, y: number, ms: number): Promise<void> {
    await this.page.evaluate(`window.__filmCursor.move(${x}, ${y}, ${ms})`);
    await sleep(ms);
  }

  /** A click ripple where the drawn cursor is. */
  async ripple(x: number, y: number): Promise<void> {
    await this.page.evaluate(`window.__filmCursor.click(${x}, ${y})`);
  }

  /**
   * A real mouse drag (the scene orbits), from `from` to `to` over `ms`,
   * one move per frame, eased at both ends.
   */
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, ms: number, button: "left" | "right" = "left"): Promise<void> {
    const mouse = this.page.mouse;
    await mouse.move(from.x, from.y);
    await mouse.down({ button });
    const start = performance.now();
    for (;;) {
      const u = Math.min(1, (performance.now() - start) / ms);
      const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
      await mouse.move(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e);
      if (u >= 1) break;
      await sleep(1000 / FILM_FPS);
    }
    await mouse.up({ button });
  }
}

/**
 * The ffconcat list that plays `frames` as captured: each frame lasts until
 * the next was painted, the last until `endMs`, everything before `fromMs`
 * cut (the frame showing at `fromMs` starts the clip).
 */
export const frameList = (frames: ReadonlyArray<Frame>, fromMs: number, endMs: number, dir: string): string => {
  if (frames.length === 0) throw new Error("no frames were captured");
  let first = 0;
  while (first + 1 < frames.length && frames[first + 1]!.t <= fromMs) first++;
  const lines = ["ffconcat version 1.0"];
  for (let i = first; i < frames.length; i++) {
    const start = Math.max(frames[i]!.t, fromMs);
    const end = Math.min(frames[i + 1]?.t ?? endMs, endMs);
    if (end <= start) continue;
    lines.push(`file '${join(dir, frames[i]!.file).replaceAll("'", "'\\''")}'`, `duration ${((end - start) / 1000).toFixed(6)}`);
  }
  if (lines.length === 1) throw new Error(`no frame falls inside ${fromMs}–${endMs}ms of the capture`);
  // The concat demuxer drops the last entry's duration: repeat the final file.
  const last = lines.findLast((line) => line.startsWith("file "));
  if (last !== undefined) lines.push(last);
  return lines.join("\n") + "\n";
};

/** The ffmpeg arguments that turn a frame list into a constant 60fps clip for the cut. */
export const clipArgs = (list: string, lengthMs: number, width: number, height: number, output: string): string[] => [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "concat", "-safe", "0", "-i", list,
  // A scene that stops painting stops sending frames: hold the last one to the full length.
  "-vf", `fps=${FILM_FPS},scale=${width}:${height}:flags=lanczos:out_range=tv,format=yuv420p,tpad=stop_mode=clone:stop_duration=${(lengthMs / 1000).toFixed(3)}`,
  "-color_range", "tv",
  "-t", (lengthMs / 1000).toFixed(3),
  "-c:v", "libx264", "-preset", "medium", "-crf", "12",
  output,
];
