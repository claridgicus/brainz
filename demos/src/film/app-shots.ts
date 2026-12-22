/**
 * The app shots (board, briefing) on a local copy of the vault: the demos
 * compose stack (`stack.ts`, built from the working tree), a demo account
 * signed up by magic link (`tenant.ts`), a vault named like the real one
 * holding the snapshot's concepts (`seed.ts`), and the board filmed in the
 * app's dark theme. Nothing here talks to the real vault.
 */
import { DEMOS_FILM_PERSONA } from "./persona.js";
import type { Capture } from "./capture.js";
import { seedPlan, type SeedInput } from "./seed.js";
import { client, signUp, type SessionCookie } from "../tenant.js";

export interface AppPlan {
  /** The copy's vault slug. */
  readonly slug: string;
  /** The task whose briefing (inherited decisions) shot 5b opens. */
  readonly task: string;
}

/** A custom type as the snapshot's registry lists it. */
interface TypeEntry {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly weight?: number;
  readonly order?: number;
  readonly hidden?: boolean;
  readonly builtin?: boolean;
}

/**
 * Sign the film's account up on the stack and write the copy: the vault,
 * its custom types, then every concept in `seedPlan` order. Returns the
 * session and what was left out.
 */
export const seedCopy = async (
  origin: string,
  snapshot: SeedInput & { readonly vault: { readonly name: string; readonly slug?: string }; readonly types?: unknown },
  now: Date,
): Promise<{ readonly cookies: ReadonlyArray<SessionCookie>; readonly slug: string; readonly unreached: ReadonlyArray<string> }> => {
  const cookies = await signUp(origin, DEMOS_FILM_PERSONA);
  const api = client(origin, cookies);
  const slug = snapshot.vault.slug ?? "manifold";
  const vault = await api.post<{ id: string; slug: string }>("/api/vaults", { name: snapshot.vault.name, slug });
  const types = (snapshot.types as { types?: TypeEntry[] } | undefined)?.types ?? [];
  for (const type of types.filter((t) => t.builtin === false)) {
    await api.post(`/api/vaults/${vault.id}/types`, {
      key: type.key,
      label: type.label,
      color: type.color,
      ...(type.weight === undefined ? {} : { weight: type.weight }),
      ...(type.order === undefined ? {} : { order: type.order }),
      ...(type.hidden === undefined ? {} : { hidden: type.hidden }),
    });
  }
  const plan = seedPlan(snapshot, now);
  for (const write of plan.writes) await api.post(`/api/vaults/${vault.id}/concepts`, write);
  return { cookies, slug: vault.slug, unreached: plan.unreached };
};

/**
 * The MCP shot's terminal: a real `get_context` on the local copy (the real
 * vault would stamp every included concept as accessed), seeded by the hub,
 * shown as the concepts it pulled in (its section headings), as many as fit
 * the panel. The copy has no bodies, so headings are what it has to say.
 */
export const contextTranscript = async (
  origin: string,
  cookies: ReadonlyArray<SessionCookie>,
  slug: string,
  hub: string,
  agent: string,
  maxLines = 16,
): Promise<{ readonly agent: string; readonly command: string; readonly output: ReadonlyArray<string> }> => {
  const api = client(origin, cookies);
  const { vaults } = await api.get<{ vaults: Array<{ id: string; slug: string }> }>("/api/vaults");
  const vault = vaults.find((v) => v.slug === slug);
  if (!vault) throw new Error(`no vault ${slug} on the stack`);
  const bundle = await api.post<{ markdown: string; included: unknown[]; approxTokens: number; truncated: boolean }>(
    `/api/vaults/${vault.id}/context`,
    { ids: [hub], depth: 1, tokenBudget: 1500 },
  );
  // The concepts it pulled in, one heading each, without the slug: what an agent skims first.
  const lines = bundle.markdown
    .split("\n")
    .filter((line) => line.startsWith("## "))
    .map((line) => line.replace(/\s*\([a-z0-9-]+\)\s*$/, "").trimEnd());
  const output = [...lines.slice(0, maxLines), `{"included":${bundle.included.length},"truncated":${bundle.truncated},"approxTokens":${bundle.approxTokens}}`];
  return { agent: `${agent} · brainz MCP`, command: `get_context({ ids: ["${hub}"] })`, output };
};

const cards = `document.querySelectorAll('.task-card').length > 0`;

/** Open the board grouped by epic and wait for its cards. */
const openBoard = async (capture: Capture, origin: string, plan: AppPlan): Promise<void> => {
  await capture.page.goto(`${origin}/v/${plan.slug}/board?group=epic`);
  await capture.until(cards);
  await capture.page.waitForLoadState("networkidle").catch(() => undefined);
};

/**
 * A slow push toward a point of the page (a transform on the body: film
 * only), driven from the page's frame clock so it moves on every frame
 * the capture steps, from its first to its last.
 */
const push = async (capture: Capture, px: number, py: number, lengthMs: number, scale: number): Promise<void> => {
  // The origin stays on screen, so the push can only move toward what is in frame.
  const size = capture.page.viewportSize()!;
  const x = Math.round(Math.min(size.width * 0.9, Math.max(size.width * 0.1, px)));
  const y = Math.round(Math.min(size.height * 0.9, Math.max(size.height * 0.1, py)));
  // A string, not a function: the runner's transpiler would wrap a function in helpers the page lacks.
  await capture.page.evaluate(`(() => {
    const body = document.body, ms = ${lengthMs + 400}, to = ${scale};
    body.style.transformOrigin = "${x}px ${y}px";
    const t0 = performance.now();
    const tick = () => {
      const u = Math.min(1, (performance.now() - t0) / ms);
      body.style.transform = "scale(" + (1 + (to - 1) * u) + ")";
      if (u < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })()`);
};

/** 5a · The board by epic, pushing toward the first live lane badge. */
export const boardShot = async (capture: Capture, origin: string, plan: AppPlan, lengthMs: number): Promise<number> => {
  await openBoard(capture, origin, plan);
  // Bring a live lane into the middle of the view first: pushing toward a
  // badge below the fold slides the whole board out of frame.
  // A live claim's pill on a task card (not a column header or a stale claim), else any card's pill.
  const liveSelector = '.task-card .lane-badge[data-live="true"]';
  const live = (await capture.page.locator(liveSelector).count()) > 0
    ? capture.page.locator(liveSelector).first()
    : capture.page.locator(".task-card .lane-badge").first();
  await live.evaluate((el) => el.scrollIntoView({ block: "center", inline: "center" })).catch(() => undefined);
  await capture.hold(300);
  const badge = await live.boundingBox().catch(() => null);
  const size = capture.page.viewportSize()!;
  await capture.start();
  await capture.hold(150);
  const from = capture.now();
  // The push's fixed point is the badge's centre: it stays put and grows while the board closes in round it.
  await push(capture, badge ? badge.x + badge.width / 2 : size.width / 2, badge ? badge.y + badge.height / 2 : size.height / 3, lengthMs, 1.35);
  await capture.hold(lengthMs + 300);
  return from;
};

/** 5b · The task's card opened: the panel's inherited decisions, pushed toward. */
export const briefingShot = async (capture: Capture, origin: string, plan: AppPlan, lengthMs: number): Promise<number> => {
  await openBoard(capture, origin, plan);
  const card = capture.page.locator(".task-card", { has: capture.page.locator(`h3`) }).filter({ hasText: await titleOf(capture, origin, plan) }).first();
  await card.scrollIntoViewIfNeeded();
  await card.click();
  const decisions = capture.page.locator('[data-testid="task-decisions"]');
  await decisions.waitFor({ state: "visible", timeout: 20_000 });
  await decisions.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await capture.hold(500);
  const box = await decisions.boundingBox();
  const size = capture.page.viewportSize()!;
  await capture.start();
  await capture.hold(150);
  const from = capture.now();
  await push(capture, box ? box.x + box.width / 2 : size.width * 0.8, box ? box.y : size.height / 2, lengthMs, 1.22);
  await capture.hold(lengthMs + 300);
  return from;
};

/** The briefing task's title, read from the board's own data so the card match is exact. */
const titleOf = async (capture: Capture, origin: string, plan: AppPlan): Promise<string> => {
  const vaults = await capture.page.evaluate(async (o) => (await fetch(`${o}/api/vaults`)).json(), origin);
  const vault = (vaults as { vaults: Array<{ id: string; slug: string }> }).vaults.find((v) => v.slug === plan.slug);
  if (!vault) throw new Error(`no vault ${plan.slug} on the stack`);
  const concept = await capture.page.evaluate(
    async ([o, v, t]) => (await fetch(`${o}/api/vaults/${v}/concepts/${encodeURIComponent(t!)}`)).json(),
    [origin, vault.id, plan.task] as const,
  );
  return (concept as { title: string }).title;
};
