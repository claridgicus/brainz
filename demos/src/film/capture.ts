/**
 * Frame-stepped capture for the film's shots: true 60fps, whatever the box.
 *
 * A screencast only gets the frames the page manages to paint (a heavy
 * WebGL scene on a GPU box painted 25–35 a second), and resampling those to
 * 60fps is not 60fps. So the page's clock is taken over instead (`CLOCK`,
 * an init script): once frozen, `performance.now`, `Date` and
 * `requestAnimationFrame` only move when the capture steps them, exactly
 * one 60th of a second per frame, and every CSS animation and transition is
 * pinned to the same clock (`document.getAnimations()`, paused and seeked).
 * Each step runs the page's frame callbacks, lets the compositor present,
 * and takes a screenshot. However slow a frame is to draw, the clip has
 * one distinct moment per 60th of a second.
 *
 * The cursor is a DOM element injected into the page (an arrow and a click
 * ripple, both CSS transitions), so it is in the frames and on the clock.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { FILM_FPS } from "./storyboard.js";

export interface Frame {
  /** Its moment on the page's clock, ms since `start()`. */
  readonly t: number;
  readonly file: string;
  /** sha1 of the image, to count frames that repeat the one before. */
  readonly hash?: string;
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

/** One frame of the film, ms. */
export const FRAME_MS = 1000 / FILM_FPS;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The page clock, installed before any page script. Real until `freeze()`
 * (or from the first instant, when `window.__filmFreezeAtStart` is set by an
 * earlier init script), then moved only by `step(ms)`.
 */
const CLOCK = `(() => {
  if (window.__film) return;
  const realNow = performance.now.bind(performance);
  const RealDate = Date;
  const realRaf = window.requestAnimationFrame.bind(window);
  const realCaf = window.cancelAnimationFrame.bind(window);
  let frozen = false, fake = 0, dateAtFreeze = 0, nowAtFreeze = 0, next = 1;
  const queue = new Map();
  const pinned = new WeakMap();
  performance.now = () => (frozen ? fake : realNow());
  class FilmDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(FilmDate.now()); else super(...args); }
    static now() { return frozen ? dateAtFreeze + (fake - nowAtFreeze) : RealDate.now(); }
  }
  window.Date = FilmDate;
  window.requestAnimationFrame = (cb) => { if (!frozen) return realRaf(cb); const id = next++; queue.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { if (!queue.delete(id)) realCaf(id); };
  const pin = () => {
    for (const a of document.getAnimations()) {
      if (!pinned.has(a)) { pinned.set(a, fake - (a.currentTime ?? 0)); a.pause(); }
      a.currentTime = fake - pinned.get(a);
    }
  };
  window.__film = {
    freeze() {
      if (frozen) return;
      nowAtFreeze = realNow(); fake = nowAtFreeze; dateAtFreeze = RealDate.now(); frozen = true;
    },
    get frozen() { return frozen; },
    /** Move the clock on by ms, run the frame callbacks, pin the animations; resolves once presented. */
    step(ms) {
      fake += ms;
      const due = [...queue.values()];
      queue.clear();
      for (const cb of due) { try { cb(fake); } catch (e) { console.error(e); } }
      pin();
      return new Promise((resolve) => realRaf(() => realRaf(resolve)));
    },
  };
  if (window.__filmFreezeAtStart) window.__film.freeze();
})()`;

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
    r.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;border:3px solid #e2457a;border-radius:50%;width:16px;height:16px;left:" + (x - 8) + "px;top:" + (y - 8) + "px";
    document.documentElement.appendChild(r);
    r.animate([{ transform: "scale(1)", opacity: 1 }, { transform: "scale(5)", opacity: 0 }], { duration: 500, easing: "ease-out", fill: "forwards" })
      .finished.then(() => r.remove(), () => r.remove());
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
  private recording = false;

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
    await context.addInitScript(CLOCK);
    const page = await context.newPage();
    await page.setContent('<html style="background:#0f0f0e"></html>');
    return new Capture(page, browser, options);
  }

  /**
   * Freeze the clock from the first instant of the next page load, so the
   * page's own entry (an intro animation) waits for the steps to play it.
   */
  async freezeNextLoad(): Promise<void> {
    await this.page.addInitScript("window.__filmFreezeAtStart = true; window.__film && window.__film.freeze();");
  }

  /** Milliseconds of film so far (the page's clock since `start()`). */
  now(): number {
    return this.frames.length * FRAME_MS;
  }

  /** Freeze the page's clock and start keeping one frame per step. */
  async start(): Promise<void> {
    this.cdp = await this.page.context().newCDPSession(this.page);
    await this.page.evaluate("window.__film.freeze()");
    this.recording = true;
  }

  /** Advance the page one frame and keep what it shows. */
  private async step(): Promise<void> {
    await this.page.evaluate(`window.__film.step(${FRAME_MS})`);
    const shot = await this.cdp!.send("Page.captureScreenshot", { format: "jpeg", quality: 92, optimizeForSpeed: false });
    const bytes = Buffer.from(shot.data, "base64");
    const file = `frames/${String(this.frames.length).padStart(5, "0")}.jpg`;
    this.frames.push({ t: this.now(), file, hash: createHash("sha1").update(bytes).digest("hex") });
    this.writes.push(writeFile(join(this.options.dir, file), bytes));
  }

  /** Stop, close the browser, and hand back the frames. */
  async stop(): Promise<ReadonlyArray<Frame>> {
    await this.cdp?.detach().catch(() => undefined);
    await Promise.all(this.writes);
    await this.browser.close();
    return this.frames;
  }

  /** Let `ms` pass: frame by frame while recording, a real wait before. */
  async hold(ms: number): Promise<void> {
    if (!this.recording) return void (await sleep(ms));
    for (let i = 0, n = Math.round(ms / FRAME_MS); i < n; i++) await this.step();
  }

  /** Wait until a page condition holds (polled in real time, before recording), at most `timeout` ms. */
  async until(condition: string, timeout = 60_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!(await this.page.evaluate(condition).catch(() => false))) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${condition}`);
      if (this.recording) await this.step();
      else await sleep(50);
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

  /** Glide the drawn cursor to a point over `ms` (eased). */
  async glide(x: number, y: number, ms: number): Promise<void> {
    await this.page.evaluate(`window.__filmCursor.move(${x}, ${y}, ${ms})`);
    await this.hold(ms);
  }

  /** A click ripple where the drawn cursor is. */
  async ripple(x: number, y: number): Promise<void> {
    await this.page.evaluate(`window.__filmCursor.click(${x}, ${y})`);
  }

  /**
   * A real mouse drag (the scene orbits) from `from` to `to` over `ms`: one
   * move per frame, eased at both ends.
   */
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, ms: number, button: "left" | "right" = "left"): Promise<void> {
    const mouse = this.page.mouse;
    await mouse.move(from.x, from.y);
    await mouse.down({ button });
    const n = Math.max(1, Math.round(ms / FRAME_MS));
    for (let i = 1; i <= n; i++) {
      const u = i / n;
      const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
      await mouse.move(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e);
      if (this.recording) await this.step();
      else await sleep(FRAME_MS);
    }
    await mouse.up({ button });
  }
}

/**
 * What a clip's window holds: its frames and how many are byte-for-byte the
 * frame before them (a still moment repeats honestly; a stalled capture
 * would show up here as a high ratio).
 */
export const frameStats = (
  frames: ReadonlyArray<Frame>,
  fromMs: number,
  endMs: number,
): { readonly frames: number; readonly duplicates: number; readonly ratio: number } => {
  const inside = frames.filter((f) => f.t >= fromMs - 0.5 && f.t < endMs - 0.5);
  const duplicates = inside.reduce((n, f, i) => n + (i > 0 && f.hash !== undefined && f.hash === inside[i - 1]!.hash ? 1 : 0), 0);
  return { frames: inside.length, duplicates, ratio: inside.length > 1 ? duplicates / (inside.length - 1) : 0 };
};

/**
 * The ffconcat list that plays `frames` from `fromMs` to `endMs`: each frame
 * lasts until the next one's moment, the last until `endMs`. Stepped frames
 * are exactly a 60th apart, so at 60fps out each is shown once.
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
  // A clip a frame short of its length holds its last frame to the end.
  "-vf", `fps=${FILM_FPS},scale=${width}:${height}:flags=lanczos:out_range=tv,format=yuv420p,tpad=stop_mode=clone:stop_duration=${(lengthMs / 1000).toFixed(3)}`,
  "-color_range", "tv",
  "-t", (lengthMs / 1000).toFixed(3),
  "-c:v", "libx264", "-preset", "medium", "-crf", "12",
  output,
];
