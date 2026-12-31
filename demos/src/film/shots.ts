/**
 * The bench shots, scripted (the burndown too, at the end): each opens the graph bench's Gource scene
 * (`apps/cloud/bench/graph`, the real GourceScene) over the vault snapshot,
 * hides the workspace chrome a viewer of the film doesn't need (the
 * transport, the mode switch, the depth buttons, the hints; the date, the
 * quiet-days note and the counters stay), and drives the camera the way
 * the storyboard says. Each returns the capture time its clip starts at.
 */
import type { Capture } from "./capture.js";

/** What the shots need to know about the vault and the film's picks. */
export interface ShotPlan {
  /** The bench page with the snapshot's query (`?view=gource&snapshot=…`), without the mode params. */
  readonly scene: string;
  /** The replay window (ISO) and speed (a transport speed: 1, 10, 100, 1000). */
  readonly from: string;
  readonly to: string;
  readonly speed: number;
  /** The concept the hub shot clicks. */
  readonly hub: string;
  /** The bench's burndown page over the snapshot (`?view=burndown&snapshot=…&scope=…`), when there is one. */
  readonly burndown?: string;
}

/** Everything but the date, the quiet-days note and the counters. */
const FILM_CSS = `.depth, .navhint, .hud-row, .shellkey, .transport, .note { visibility: hidden !important; }`;

const loaded = `document.querySelector('[data-testid="gource-scene"]')?.dataset.loaded === 'true'`;
const introOver = `document.querySelector('[data-testid="gource-scene"]')?.dataset.intro === 'false'`;

/** Open the scene at `query`, styled for film; returns once it has data. */
const open = async (capture: Capture, plan: ShotPlan, query: string): Promise<void> => {
  await capture.page.goto(`${plan.scene}${query}`);
  await capture.page.addStyleTag({ content: FILM_CSS });
  await capture.until(loaded);
};

/** Press one of the scene's (hidden) buttons, as a click would. */
const press = (capture: Capture, testId: string) =>
  capture.page.evaluate(`document.querySelector('[data-testid="${testId}"]').click()`);

const centre = (capture: Capture) => {
  const size = capture.page.viewportSize()!;
  return { x: size.width / 2, y: size.height / 2, width: size.width, height: size.height };
};

export type ShotScript = (capture: Capture, plan: ShotPlan, lengthMs: number) => Promise<number>;

/** 1 · Black, then the sphere assembles (the entry intro) on today's vault. */
const coldOpen: ShotScript = async (capture, plan, lengthMs) => {
  // The clock is frozen from the first instant of the load, so the intro
  // waits for the frame steps and plays at 60fps however long the data takes.
  await capture.freezeNextLoad();
  await capture.page.goto(`${plan.scene}`);
  // Today's live counters ("4 live lanes") would argue with the caption's all-time lane count.
  await capture.page.addStyleTag({ content: `${FILM_CSS} .counters { visibility: hidden !important; }` });
  await capture.start();
  await capture.until(loaded);
  // A beat of black, then the intro from its first frame.
  const from = Math.max(0, capture.now() - 250);
  await capture.hold(lengthMs + 300);
  return from;
};

/** 2 · The replay window plays while the camera orbits slowly. */
const replaySweep: ShotScript = async (capture, plan, lengthMs) => {
  await open(capture, plan, `&mode=replay&from=${plan.from}&to=${plan.to}&speed=${plan.speed}`);
  await capture.until(introOver);
  await capture.start();
  await capture.hold(200);
  const from = capture.now();
  await press(capture, "gource-play");
  const { x, y, width } = centre(capture);
  await capture.drag({ x: x - width * 0.12, y }, { x: x + width * 0.12, y: y - 20 }, lengthMs + 200);
  await capture.hold(200);
  return from;
};

/** 3 · From the outer shell in to the core. */
const flyIn: ShotScript = async (capture, plan, lengthMs) => {
  await open(capture, plan, "");
  await capture.until(introOver);
  await capture.start();
  await capture.hold(200);
  const from = capture.now();
  await capture.hold(300);
  // One button per shell the vault has: the middle one, then the core (the same one on a small vault).
  const shells = await capture.page.evaluate<number>(`Number(document.querySelector('[data-testid="gource-scene"]').dataset.shells)`);
  await press(capture, `gource-shell-${Math.max(0, Math.floor((shells - 1) / 2))}`);
  await capture.hold(1700);
  await press(capture, "gource-shell-0");
  await capture.hold(Math.max(0, lengthMs - 2000) + 300);
  return from;
};

/** 4 · The cursor glides in and clicks the hub; the sphere turns to it and its links burst out. */
const hubClick: ShotScript = async (capture, plan, lengthMs) => {
  await open(capture, plan, "");
  await capture.until(introOver);
  await capture.cursor();
  const { x, y, width, height } = centre(capture);
  await capture.showCursor(width * 0.78, height * 0.8);
  await capture.start();
  await capture.hold(200);
  const from = capture.now();
  await capture.hold(300);
  await capture.glide(x, y - height * 0.06, 800);
  await capture.ripple(x, y - height * 0.06);
  await capture.page.evaluate(`window.__bench.focus(${JSON.stringify(plan.hub)})`);
  await capture.hold(700);
  await capture.glide(width * 0.9, height * 0.86, 900);
  await capture.hold(Math.max(0, lengthMs - 2700) + 300);
  return from;
};

/** 6 (right half) · The sphere, turning slowly, behind the terminal. */
const mcpSphere: ShotScript = async (capture, plan, lengthMs) => {
  await open(capture, plan, "");
  await capture.until(introOver);
  await capture.page.evaluate(`window.__bench.focus(${JSON.stringify(plan.hub)})`);
  await capture.hold(1800);
  await capture.start();
  await capture.hold(200);
  const from = capture.now();
  const { x, y, width } = centre(capture);
  await capture.drag({ x: x - width * 0.05, y }, { x: x + width * 0.05, y }, lengthMs + 200);
  return from;
};

/** 5c · The real burndown, the camera drifting along its line. */
const burndown: ShotScript = async (capture, plan, lengthMs) => {
  if (plan.burndown === undefined) throw new Error("the burndown shot needs a snapshot");
  await capture.page.goto(plan.burndown);
  await capture.until(`!!document.querySelector('[data-testid="bench-burndown"] svg')`);
  // The square has no width to spare: a gentler drift keeps the chart's edges in frame.
  const square = capture.page.viewportSize()!.width <= capture.page.viewportSize()!.height;
  const [a, b] = square ? ["scale(0.96)", "scale(1.01)"] : ["scale(1.04) translateX(1.5%)", "scale(1.12) translateX(-2.5%)"];
  // Wide: the chart sits high and drifts from its top, so its date axis stays clear of the caption.
  if (!square) {
    await capture.page.addStyleTag({
      content: `.burndown-bench { place-items: start center !important; padding-top: 28px !important; }
        [data-testid="bench-burndown"] section { transform-origin: 50% 0; }`,
    });
  }
  await capture.hold(400);
  await capture.start();
  // Added once the clock is the film's, so the drift starts on frame 0.
  await capture.page.addStyleTag({
    content: `@keyframes film-drift { from { transform: ${a}; } to { transform: ${b}; } }
      [data-testid="bench-burndown"] section { animation: film-drift ${lengthMs + 600}ms linear both; }`,
  });
  const from = capture.now();
  await capture.hold(lengthMs + 300);
  return from;
};

/** The sphere shots by storyboard id (`mcp-sphere` is the MCP shot's right half). */
export const SPHERE_SHOTS: Readonly<Record<string, ShotScript>> = {
  "cold-open": coldOpen,
  "replay-sweep": replaySweep,
  "fly-in": flyIn,
  "hub-click": hubClick,
  "mcp-sphere": mcpSphere,
  burndown,
};
