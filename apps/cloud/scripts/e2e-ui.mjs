#!/usr/bin/env node
/**
 * UI E2E (UI-wave owned; the backend journey lives in e2e.mjs): boots
 * `wrangler dev` on a scratch state dir and drives the real dashboard flow
 * over HTTP, asserting SSR HTML — no browser required.
 *
 * Flow: anon splash + auth redirects → signup via the Better Auth API
 * (session cookie) → empty dashboard → create vault + concepts via REST →
 * dashboard lists the vault → /v/[slug] SSR carries vault name, stats and
 * concept inventory (keyword-only badge asserted — no Workers AI locally) →
 * settings SSR shows keys/MCP/danger zone → unknown slug 404s → the OAuth
 * consent page with more than 5 vaults (search-and-select markup, "+ New
 * vault" above Allow, a duplicate approve getting the same code) → the
 * vault's "Dreaming for this vault" card (SSR, REST settings + bounds, and a
 * browser save of the mode select) → epics (create_task's epic, the
 * epic-grouped board's lanes, columns and roll-up, a re-parent, an epic
 * burndown scope; in a browser the card's epic picker and a remembered
 * collapsed lane) → the features tree (SSR, the board's ?scope= filter, and
 * in a browser collapse/expand, the node panel and Show on board) → theme
 * toggle persistence across reloads with the OS on the opposite scheme. A
 * real browser (`agent-browser`, required on PATH) also drives the consent
 * search, chips and a double-clicked Allow, which must reach the client's
 * callback exactly once. The decision inbox (two vaults' agents ask, a phone-
 * sized browser answers, each asker reads it on its feed) runs before it. Without agent-browser the run FAILS at once;
 * E2E_UI_ALLOW_SKIP=1 skips the browser checks knowingly (never in CI, and
 * test-all's step-count floor still fails such a run).
 *
 * Run: node scripts/e2e-ui.mjs   (set E2E_UI_SKIP_BUILD=1 to reuse a build;
 * the port is E2E_UI_PORT or 8791, or the next free one above it;
 * E2E_UI_ONLY=decisions runs just the sign-in and the decision inbox)
 */
import { spawn, spawnSync } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { requireNode } from "../../../scripts/require-node.mjs";
import { pickPort, requireAgentBrowser } from "../../../scripts/e2e-preflight.mjs";

requireNode("The cloud UI E2E (wrangler dev)");
// Checked once, before anything boots: a missing agent-browser (or a Chrome it
// can't launch) fails the run here instead of silently dropping the browser
// sections. The repo's own binary (devDependency) wins over PATH.
const AGENT_BROWSER = requireAgentBrowser("The cloud UI E2E");
const BROWSER = AGENT_BROWSER !== null;

const appDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = await pickPort(Number(process.env.E2E_UI_PORT ?? 8791), { label: "UI E2E wrangler dev" });
// Its own inspector port: the backend E2E starts a wrangler dev at the same time.
const INSPECTOR_PORT = await pickPort(9429, { label: "UI E2E inspector", quiet: true });
const BASE = `http://127.0.0.1:${PORT}`;
const STATE_DIR = path.join(appDir, ".wrangler", "e2e-ui-state");

let passed = 0;
let failed = 0;

function step(name, ok, detail = "") {
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (ok) passed++;
  else {
    failed++;
    process.exitCode = 1;
  }
}

async function burndownJourney(vaultId, task) {
  const today = new Date().toISOString().slice(0, 10);
  const end = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
  const it = await api("POST", `/api/vaults/${vaultId}/concepts`, {
    // Every new concept links to an existing one (the orphan guard); related_to
    // is no membership, so burndown scopes and the feature tree ignore it.
    body: {
      id: "sprint-1",
      title: "Sprint 1",
      type: "iteration",
      startDate: today,
      endDate: end,
      body: "First sprint.",
      relations: { related_to: ["auth-system"] },
    },
  });
  step(
    "create an iteration with dates → 201",
    it.status === 201 && it.json?.type === "iteration" && it.json?.startDate === today,
    `status ${it.status} ${it.json?.type} ${it.json?.startDate}`,
  );
  const current = await api("GET", `/api/vaults/${vaultId}/concepts/${task.id}`);
  const put = await api("PUT", `/api/vaults/${vaultId}/concepts/${task.id}`, {
    body: { title: current.json.title, body: current.json.body, estimate: 3, relations: { part_of: ["auth-system", "sprint-1"] } },
  });
  step("assign the task to the iteration (PUT part_of) → 200", put.status === 200 && put.json?.estimate === 3, `status ${put.status}`);
  // The board's picker: a second iteration, swapped server-side. The task's
  // other part_of (auth-system) must survive even though the request names
  // only the iteration.
  await api("POST", `/api/vaults/${vaultId}/concepts`, {
    body: { id: "sprint-0", title: "Sprint 0", type: "iteration", startDate: today, endDate: end, body: "", relations: { related_to: ["auth-system"] } },
  });
  const swap = await api("POST", `/api/vaults/${vaultId}/concepts/${task.id}/membership`, {
    body: { type: "iteration", target: "sprint-0" },
  });
  const back = await api("POST", `/api/vaults/${vaultId}/concepts/${task.id}/membership`, {
    body: { type: "iteration", target: "sprint-1" },
  });
  const graphAfter = await api("GET", `/api/vaults/${vaultId}/graph`);
  const partOf = (graphAfter.json?.edges ?? [])
    .filter((e) => e.from === task.id && e.relation === "part_of")
    .map((e) => e.to)
    .sort();
  step(
    "membership swap keeps the task's other links (server-side, atomic)",
    swap.status === 200 && back.status === 200 && JSON.stringify(partOf) === JSON.stringify(["auth-system", "sprint-1"]),
    `${swap.status}/${back.status} ${JSON.stringify(partOf)}`,
  );
  const take = await api("PATCH", `/api/vaults/${vaultId}/tasks/${task.id}`, { body: { action: "take", takenBy: "e2e-agent" } });
  const done = await api("PATCH", `/api/vaults/${vaultId}/tasks/${task.id}`, { body: { action: "complete", outcome: "Done in e2e." } });
  step("take + complete the task → 200", take.status === 200 && done.status === 200, `${take.status}/${done.status}`);

  const bd = await api("GET", `/api/vaults/${vaultId}/burndown?scope=sprint-1&unit=points`);
  step(
    "GET burndown for the iteration → 200 with the task done",
    bd.status === 200 && bd.json?.totals?.scope === 3 && bd.json?.totals?.done === 3 && bd.json?.scope?.type === "iteration",
    `status ${bd.status} ${JSON.stringify(bd.json?.totals)}`,
  );
  step(
    "burndown carries the ideal line and the agent",
    (bd.json?.series ?? []).some((p) => p.ideal !== null) && (bd.json?.agents ?? []).some((a) => a.agent === "e2e-agent"),
  );
  const unknown = await api("GET", `/api/vaults/${vaultId}/burndown?scope=no-such-thing`);
  step("burndown on an unknown scope → 404", unknown.status === 404, `status ${unknown.status}`);

  // Parallel iterations: Sprint 0 and Sprint 1 both start today. Under one
  // milestone their velocity rows share a start date, which once crashed the
  // panel with a duplicate {#each} key.
  await api("POST", `/api/vaults/${vaultId}/concepts`, {
    body: { id: "release-1", title: "Release 1", type: "milestone", endDate: end, body: "", relations: { related_to: ["auth-system"] } },
  });
  const parents = await Promise.all(
    ["sprint-0", "sprint-1"].map((id) =>
      api("POST", `/api/vaults/${vaultId}/concepts/${id}/membership`, { body: { type: "milestone", target: "release-1" } }),
    ),
  );
  const rel = await api("GET", `/api/vaults/${vaultId}/burndown?scope=release-1`);
  const periods = rel.json?.velocity?.periods ?? [];
  step(
    "parallel iterations under a milestone: one velocity row each, same start day",
    parents.every((r) => r.status === 200) &&
      rel.status === 200 &&
      rel.json?.velocity?.by === "iteration" &&
      periods.length === 2 &&
      periods[0].from === periods[1].from,
    `status ${rel.status} ${JSON.stringify(periods.map((p) => [p.id, p.from]))}`,
  );

  const panel = await page("/v/ui-vault/burndown?scope=sprint-1");
  step("/v/ui-vault/burndown → 200", panel.status === 200, `status ${panel.status}`);
  step(
    "panel SSR: scope picker, summary tiles and chart",
    panel.html.includes("Burndown") &&
      panel.html.includes("Sprint 1") &&
      panel.html.includes("Remaining") &&
      panel.html.includes("Projected") &&
      panel.html.includes('role="img"'),
  );
  step("panel SSR: agents table lists the agent", panel.html.includes("e2e-agent"));
  step(
    "panel SSR: the unit chips are real links (work before hydration)",
    /<a[^>]*data-unit="points"[^>]*href="\?scope=sprint-1&amp;unit=points"|<a[^>]*href="\?scope=sprint-1&amp;unit=points"[^>]*data-unit="points"/.test(panel.html),
  );
  step("panel SSR: iterations & milestones list + editor", panel.html.includes("Iterations &amp; milestones") && panel.html.includes("New iteration"));
  const boardIt = await page("/v/ui-vault/board");
  step("board SSR: the iteration picker", boardIt.html.includes("No iteration") && boardIt.html.includes("Sprint 1"));
  const ws = await page("/v/ui-vault");
  step("workspace links to the burndown", ws.html.includes("/v/ui-vault/burndown"));

  if (!hasAgentBrowser()) {
    console.log("  [SKIP] browser burndown panel (E2E_UI_ALLOW_SKIP=1, agent-browser missing)");
    return;
  }
  try {
    const base = new URL(BASE);
    for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${base.origin}/`]);
    // Everything below waits on a condition (hydration, the outcome) with a
    // generous deadline, never a fixed sleep: on a loaded box hydration and
    // client navigation can take far longer than any sleep we'd pick.
    agentBrowser(["open", `${BASE}/v/ui-vault/burndown?scope=sprint-1`]);
    const hydrated = await browserUntil(`document.querySelector('.bd-page')?.dataset.hydrated === 'true'`);
    step("browser: the burndown panel hydrates", hydrated !== null);
    const chart = await browserUntil(`!!document.querySelector('.bd-root svg path.remaining')`);
    step("browser: the chart renders", chart !== null);
    if (process.env.E2E_UI_SCREENSHOT) {
      agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-burndown-load.png")]);
    }

    // Hover: a real pointer moving across the plot, retried until the
    // tooltip shows (the handler only exists once hydrated).
    let tip = "";
    const tipDeadline = Date.now() + BROWSER_DEADLINE_MS;
    while (Date.now() < tipDeadline && !tip.includes("Remaining")) {
      agentBrowser(["eval", `document.querySelector('.bd-root svg')?.scrollIntoView({ block: 'center' })`]);
      const [bx, by] = agentBrowser([
        "eval",
        `(() => { const r = document.querySelector('.bd-root svg').getBoundingClientRect(); return Math.round(r.left + r.width * 0.3) + ',' + Math.round(r.top + r.height * 0.5); })()`,
      ])
        .replace(/"/g, "")
        .split(",")
        .map(Number);
      agentBrowser(["mouse", "move", String(bx), String(by)]);
      agentBrowser(["mouse", "move", String(bx + 20), String(by)]);
      tip = (await browserUntil(`document.querySelector('.bd-root .tip')?.textContent ?? ''`, { timeoutMs: 2000 })) ?? "";
    }
    step("browser: hovering the chart shows the crosshair tooltip", tip.includes("Remaining") && tip.includes("Scope"), tip.slice(0, 80));
    if (process.env.E2E_UI_SCREENSHOT) {
      agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-burndown.png")]);
    }

    // The unit chips are real links (they work before hydration too).
    agentBrowser(["click", 'a.chip[data-unit="points"]']);
    const unitUrl = await browserUntil(
      `location.search.includes('unit=points') && document.querySelector('a.chip[data-unit="points"]')?.getAttribute('aria-current') === 'true' ? location.search : ''`,
    );
    step("browser: the Points chip switches the unit in the URL", Boolean(unitUrl?.includes("unit=points")), unitUrl ?? "(timed out)");

    // The editor needs JS: its button is disabled until hydrated, so wait for
    // it to be enabled, then for the form, then for the saved concept.
    const enabled = await browserUntil(
      `(() => { const b = document.querySelector('[data-testid="new-iteration"]'); return !!b && !b.disabled; })()`,
    );
    step("browser: New iteration is enabled once hydrated", enabled !== null);
    agentBrowser(["click", '[data-testid="new-iteration"]']);
    const formOpen = await browserUntil(`!!document.querySelector('#bd-title')`);
    step("browser: the iteration form opens", formOpen !== null);
    // Set values the way a user's typing lands for Svelte's bind:value (native
    // date inputs don't take typed text from agent-browser).
    const setValue = (sel, value) =>
      agentBrowser([
        "eval",
        `(() => { const el = document.querySelector('${sel}'); el.value = '${value}'; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value; })()`,
      ]);
    setValue("#bd-title", "Sprint 2");
    setValue("#bd-start", new Date().toISOString().slice(0, 10));
    setValue("#bd-end", new Date(Date.now() + 13 * 86_400_000).toISOString().slice(0, 10));
    // A new concept must link to the graph (the orphan guard): file it under
    // the milestone (the form's only link; a select's bind:value reads change).
    agentBrowser([
      "eval",
      `(() => { const el = document.querySelector('#bd-parent'); if (!el) return 'no milestone picker'; el.value = 'release-1'; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; })()`,
    ]);
    agentBrowser(["click", ".draft button[type=submit]"]);
    let created = { status: 0, json: null };
    const savedDeadline = Date.now() + BROWSER_DEADLINE_MS;
    while (Date.now() < savedDeadline) {
      created = await api("GET", `/api/vaults/${vaultId}/concepts/sprint-2`);
      if (created.status === 200) break;
      await sleep(500);
    }
    if (process.env.E2E_UI_SCREENSHOT) {
      agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-burndown-saved.png")]);
    }
    step(
      "browser: creating an iteration from the panel saves it with dates",
      created.status === 200 && created.json?.type === "iteration" && Boolean(created.json?.endDate),
      `status ${created.status} ${created.json?.startDate} → ${created.json?.endDate}`,
    );

    // A new milestone (no milestone parent exists for it) relates to a concept
    // through the form's "Relates to" picker (the orphan guard refuses one linked to nothing).
    // The save is over once its form has closed; a form opened before that closes with it.
    await browserUntil(`!document.querySelector('#bd-title')`);
    agentBrowser(["click", '[data-testid="new-milestone"]']);
    const msForm = await browserUntil(`!!document.querySelector('#bd-title') && !!document.querySelector('#bd-link')`);
    step("browser: the milestone form offers a Relates to picker", msForm !== null, msForm === null ? browserDiagnostics() : "");
    setValue("#bd-title", "Q1 launch");
    setValue("#bd-end", new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10));
    agentBrowser([
      "eval",
      `(() => { const el = document.querySelector('#bd-link'); el.value = 'auth-system'; el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; })()`,
    ]);
    agentBrowser(["click", ".draft button[type=submit]"]);
    let milestone = { status: 0, json: null };
    const msDeadline = Date.now() + BROWSER_DEADLINE_MS;
    while (Date.now() < msDeadline) {
      milestone = await api("GET", `/api/vaults/${vaultId}/concepts/q1-launch`);
      if (milestone.status === 200) break;
      await sleep(500);
    }
    step("browser: a new milestone saves linked to the concept it relates to", milestone.status === 200, `status ${milestone.status}`);

    // The milestone with two same-day iterations renders both velocity rows
    // after hydration (a duplicate key would throw and leave the page broken).
    agentBrowser(["open", `${BASE}/v/ui-vault/burndown?scope=release-1`]);
    const relHydrated = await browserUntil(`document.querySelector('.bd-page')?.dataset.hydrated === 'true'`);
    const rows = await browserUntil(
      `(() => { const s = [...document.querySelectorAll('section.card')].find((c) => c.querySelector('h2')?.textContent?.startsWith('Velocity')); const labels = [...(s?.querySelectorAll('.bars li .bar-label') ?? [])].map((l) => l.textContent.trim()); return labels.includes('Sprint 0') && labels.includes('Sprint 1') ? labels.join('|') : ''; })()`,
    );
    step("browser: parallel iterations each get a velocity row", relHydrated !== null && rows !== null, rows ?? "(timed out)");
  } finally {
    spawnSync(AGENT_BROWSER, ["--session", "brainz-e2e-ui", "close"]);
  }
}

async function epicJourney(vaultId) {
  const mk = (body) => api("POST", `/api/vaults/${vaultId}/concepts`, { body });
  // Each new concept links to an existing one (the orphan guard); related_to
  // is no membership, so the epics stay roots of the feature tree.
  const e1 = await mk({ id: "checkout-epic", title: "Checkout v2", type: "epic", body: "An epic.", relations: { related_to: ["auth-system"] } });
  await mk({ id: "platform-epic", title: "Platform", type: "epic", body: "Another epic.", relations: { related_to: ["auth-system"] } });
  await mk({ id: "pay-button", title: "Pay button", type: "feature", body: "", relations: { part_of: ["checkout-epic"] } });
  step("create an epic → 201 typed epic", e1.status === 201 && e1.json?.type === "epic", `status ${e1.status} ${e1.json?.type}`);
  const direct = await api("POST", `/api/vaults/${vaultId}/tasks`, {
    body: { title: "Epic direct task", body: "x", domain: "auth-system", epic: "checkout-epic" },
  });
  const inherited = await api("POST", `/api/vaults/${vaultId}/tasks`, {
    body: { title: "Epic feature task", body: "x", realizes: ["pay-button"] },
  });
  const edgesOf = async (id) =>
    ((await api("GET", `/api/vaults/${vaultId}/graph`)).json?.edges ?? [])
      .filter((e) => e.from === id && e.relation === "part_of")
      .map((e) => e.to)
      .sort();
  const directEdges = await edgesOf(direct.json?.id);
  step(
    "POST /tasks with an epic links it part_of the domain and the epic",
    direct.status === 201 && inherited.status === 201 && JSON.stringify(directEdges) === JSON.stringify(["auth-system", "checkout-epic"]),
    `${direct.status}/${inherited.status} ${JSON.stringify(directEdges)}`,
  );
  const types = await api("GET", `/api/vaults/${vaultId}/types`);
  step(
    "the type registry carries the epic built-in",
    (types.json?.types ?? []).some((t) => t.key === "epic" && t.builtin),
    `status ${types.status}`,
  );

  const board = await page("/v/ui-vault/board?group=epic");
  const h = board.html;
  step("/v/ui-vault/board?group=epic → 200", board.status === 200, `status ${board.status}`);
  step(
    "epic board SSR: one lane per epic plus No epic",
    h.includes('aria-label="Epic: Checkout v2"') && h.includes('aria-label="Epic: Platform"') && h.includes('aria-label="Epic: No epic"'),
  );
  step(
    "epic board SSR: each lane keeps its open/taken columns; done is hidden until Show done",
    h.includes('aria-label="Checkout v2 · open"') &&
      h.includes('aria-label="Checkout v2 · taken"') &&
      !h.includes('aria-label="Checkout v2 · done"') &&
      h.includes('data-testid="show-done-toggle"'),
  );
  // Both the direct task and the one under the epic's feature count (closure).
  step("epic board SSR: the lane roll-up counts inherited tasks (0/2 done)", /0\/2<\/strong>/.test(h));
  step("epic board SSR: cards carry the epic picker", h.includes("No epic</option>"));

  // Re-parent the direct task (what a drag to the Platform lane sends).
  const move = await api("POST", `/api/vaults/${vaultId}/concepts/${direct.json?.id}/membership`, {
    body: { type: "epic", target: "platform-epic" },
  });
  const moved = await edgesOf(direct.json?.id);
  step(
    "re-parent to another epic keeps the domain link (server-side, atomic)",
    move.status === 200 && JSON.stringify(moved) === JSON.stringify(["auth-system", "platform-epic"]),
    `${move.status} ${JSON.stringify(moved)}`,
  );
  const wrong = await api("POST", `/api/vaults/${vaultId}/concepts/${direct.json?.id}/membership`, {
    body: { type: "epic", target: "pay-button" },
  });
  step("re-parent onto a non-epic → 400", wrong.status === 400, `status ${wrong.status}`);
  // "No epic" (relation "any", what the board sends) on a task whose epic is
  // inherited through its feature: refused, naming the epic, nothing written.
  const noEpic = await api("POST", `/api/vaults/${vaultId}/concepts/${inherited.json?.id}/membership`, {
    body: { relation: "any", type: "epic", target: null },
  });
  step(
    "No epic while an epic is inherited → 409 naming it",
    noEpic.status === 409 && String(noEpic.json?.error ?? "").includes("Checkout v2"),
    `status ${noEpic.status} ${JSON.stringify(noEpic.json)}`,
  );
  const bd = await api("GET", `/api/vaults/${vaultId}/burndown?scope=checkout-epic`);
  step(
    "an epic is a burndown scope (closure counts the feature's task)",
    bd.status === 200 && bd.json?.scope?.type === "epic" && bd.json?.totals?.scope === 1,
    `status ${bd.status} ${JSON.stringify(bd.json?.totals)}`,
  );

  if (!hasAgentBrowser()) {
    console.log("  [SKIP] browser epic board (E2E_UI_ALLOW_SKIP=1, agent-browser missing)");
    return;
  }
  try {
    const base = new URL(BASE);
    for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${base.origin}/`]);
    agentBrowser(["open", `${BASE}/v/ui-vault/board?group=epic`]);
    // The card pickers are disabled until hydrated: wait for them, never a sleep.
    const ready = await browserUntil(
      `(() => { const s = document.querySelector('.epic-pick select'); return !!s && !s.disabled; })()`,
    );
    step("browser: the epic board hydrates (pickers enabled)", ready !== null);
    if (process.env.E2E_UI_SCREENSHOT) {
      agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-board-epics.png")]);
    }
    // Move the inherited task to Platform with its card's epic picker.
    agentBrowser([
      "eval",
      `(() => { const card = [...document.querySelectorAll('.task-card')].find((c) => c.textContent.includes('Epic feature task')); if (!card) return 'no card'; const s = card.querySelector('.epic-pick select'); s.value = 'platform-epic'; s.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`,
    ]);
    const lane = await browserUntil(
      `[...document.querySelectorAll('[aria-label="Epic: Platform"] .task-card')].some((c) => c.textContent.includes('Epic feature task'))`,
    );
    step("browser: the epic picker moves a card into the other epic's lane", lane !== null);
    let after = [];
    const storedDeadline = Date.now() + BROWSER_DEADLINE_MS;
    while (Date.now() < storedDeadline) {
      after = await edgesOf(inherited.json?.id);
      if (after.includes("platform-epic")) break;
      await sleep(500);
    }
    step("browser: the move is stored server-side", after.includes("platform-epic"), JSON.stringify(after));
    // Collapse the Checkout lane; the choice survives a reload.
    agentBrowser(["click", '[aria-label="Epic: Checkout v2"] .epic-toggle']);
    const stored = await prefsUntil((p) => p[`vault:${vaultId}:board.epicCollapsed`]?.includes("checkout-epic"));
    step("browser: collapsing a lane stores it in the account's prefs", stored !== null, JSON.stringify(stored));
    agentBrowser(["open", `${BASE}/v/ui-vault/board?group=epic`]);
    // Collapse state is restored on mount, so wait for the toggle to report it.
    const collapsed = await browserUntil(
      `document.querySelector('[aria-label="Epic: Checkout v2"] .epic-toggle')?.getAttribute('aria-expanded') === 'false'`,
    );
    step("browser: a collapsed epic lane stays collapsed after reload", collapsed !== null);
  } finally {
    spawnSync(AGENT_BROWSER, ["--session", "brainz-e2e-ui", "close"]);
  }
}

/**
 * Theme persistence (browser): the shell toggle cycles Auto → Light → Dark → Auto, a
 * pinned theme survives a reload with the OS on the opposite scheme (the
 * pre-paint script in app.html), and Auto clears the pin and follows the OS.
 */
async function themeSteps() {
  // Runs inside featuresJourney's browser session (already signed in): a
  // fresh session opened right after another closes can lose its cookies.
  const LIGHT_BG = "rgb(235, 235, 232)";
  const DARK_BG = "rgb(15, 15, 14)";
  const state = () =>
    JSON.parse(
      JSON.parse(
        agentBrowser([
          "eval",
          `JSON.stringify({ theme: document.documentElement.dataset.theme ?? null, stored: localStorage.getItem("brainz-theme"), pref: document.querySelector('[data-testid="theme-toggle"]')?.dataset.pref ?? null, bg: getComputedStyle(document.body).backgroundColor })`,
        ]),
      ),
    );
  const hydrated = `!!document.querySelector('[data-testid="theme-toggle"][data-hydrated="true"]')`;
  {
    agentBrowser(["set", "media", "light"]);
    agentBrowser(["open", `${BASE}/dashboard`]);
    agentBrowser(["eval", `localStorage.removeItem("brainz-theme"); 1`]);
    agentBrowser(["reload"]);
    await browserUntil(hydrated);
    let s = state();
    step("theme: Auto by default follows the OS (light)", s.theme === null && s.stored === null && s.pref === "system" && s.bg === LIGHT_BG, JSON.stringify(s));

    agentBrowser(["click", '[data-testid="theme-toggle"]']);
    await browserUntil(`document.documentElement.dataset.theme === "light"`);
    s = state();
    step("theme: first click pins Light and stores it", s.theme === "light" && s.stored === "light" && s.pref === "light", JSON.stringify(s));

    agentBrowser(["click", '[data-testid="theme-toggle"]']);
    await browserUntil(`document.documentElement.dataset.theme === "dark"`);
    s = state();
    step("theme: second click pins Dark", s.theme === "dark" && s.stored === "dark" && s.bg === DARK_BG, JSON.stringify(s));

    // OS stays light: a reload must come back dark before and after hydration.
    agentBrowser(["reload"]);
    await browserUntil(hydrated);
    s = state();
    step("theme: pinned Dark survives a reload with the OS on light", s.theme === "dark" && s.pref === "dark" && s.bg === DARK_BG, JSON.stringify(s));

    // The theme is an account view preference: it reaches the server, and a
    // fresh browser context (no localStorage, same account) opens dark too.
    const prefs = await prefsUntil((p) => p.theme === "dark");
    step("theme: the pin is stored in the account's prefs", prefs !== null, JSON.stringify(prefs));
    const FRESH = "brainz-e2e-ui-fresh";
    try {
      const base = new URL(BASE);
      for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${base.origin}/`], FRESH);
      agentBrowser(["set", "media", "light"], FRESH);
      agentBrowser(["open", `${BASE}/dashboard`], FRESH);
      const fresh = await browserUntil(
        `document.querySelector('[data-testid="theme-toggle"][data-hydrated="true"]') && JSON.stringify({ theme: document.documentElement.dataset.theme ?? null, pref: document.querySelector('[data-testid="theme-toggle"]').dataset.pref })`,
        { session: FRESH },
      );
      const f = fresh ? JSON.parse(fresh.replace(/\\"/g, '"')) : null;
      step("theme: a fresh browser context opens with the account's Dark", f?.theme === "dark" && f?.pref === "dark", fresh ?? browserDiagnostics(FRESH));
    } finally {
      spawnSync(AGENT_BROWSER, ["--session", FRESH, "close"]);
    }

    agentBrowser(["click", '[data-testid="theme-toggle"]']);
    await browserUntil(`!document.documentElement.dataset.theme`);
    s = state();
    step("theme: third click returns to Auto and clears the pin", s.theme === null && s.stored === null && s.pref === "system" && s.bg === LIGHT_BG, JSON.stringify(s));

    // Auto then follows an OS on dark across a reload.
    agentBrowser(["set", "media", "dark"]);
    agentBrowser(["reload"]);
    await browserUntil(hydrated);
    s = state();
    step("theme: Auto follows the OS to dark after a reload", s.theme === null && s.pref === "system" && s.bg === DARK_BG, JSON.stringify(s));
    agentBrowser(["set", "media", "light"]);
  }
}

async function laneJourney(vaultId) {
  const tasks = await api("GET", `/api/vaults/${vaultId}/tasks`);
  const task = tasks.json?.tasks?.find((t) => t.title === "Ship the board");
  step("lane: the board task exists", Boolean(task), JSON.stringify(tasks.json?.tasks?.map((t) => t.title)));
  if (!task) return;
  const put = await api("PUT", `/api/vaults/${vaultId}/tasks/${task.id}/lane`, {
    body: { state: "stuck", lane: { branch: "ui-lane", runner: "e2e", machine: "box" } },
  });
  step("lane: PUT .../lane → 200 with job-stuck", put.status === 200 && put.json?.task?.tags?.includes("job-stuck"), `status ${put.status}`);
  const board = await page("/v/ui-vault/board");
  step(
    "board SSR: the card carries the lane badge (state + branch) instead of the job-* tag chip",
    board.html.includes('data-lane-state="stuck"') && board.html.includes("stuck · ui-lane") && !board.html.includes("#job-stuck"),
  );
  step("board SSR: the badge tooltip names the runner and machine", board.html.includes("e2e on box"));
  const del = await api("DELETE", `/api/vaults/${vaultId}/tasks/${task.id}/lane`);
  step("lane: DELETE .../lane → 200, no job-* tags", del.status === 200 && !del.json?.task?.tags?.some((t) => t.startsWith("job-")), `status ${del.status}`);
  const after = await page("/v/ui-vault/board");
  step("board SSR: no badge once the lane is cleared", !after.html.includes('data-lane-state="stuck"'));
}

async function featuresJourney() {
  // Runs after epicJourney: checkout-epic (Checkout v2) ← pay-button ← "Epic
  // feature task", plus the earlier domain-linked tasks.
  const ft = await page("/v/ui-vault/features");
  step("/v/ui-vault/features → 200", ft.status === 200, `status ${ft.status}`);
  step(
    "features SSR: the tree renders nodes with a roll-up state",
    ft.html.includes('aria-label="Feature tree"') && /data-state="(not-started|in-progress|done|blocked|empty)"/.test(ft.html),
  );
  step("features SSR: tasks-done count and links to the other views", /\d+\/\d+ tasks done/.test(ft.html) && ft.html.includes("/v/ui-vault/board"));
  const ws = await page("/v/ui-vault");
  step("workspace links to the features tab", ws.html.includes("/v/ui-vault/features"));
  // "Show on board" lands on the epic board narrowed to the node's closure.
  // Card titles only: the hydration data still carries the whole pile.
  const scoped = await page("/v/ui-vault/board?group=epic&scope=pay-button");
  const cards = [...scoped.html.matchAll(/<h3[^>]*>(.*?)<\/h3>/g)].map((m) => m[1].replace(/<!--.*?-->/g, "").trim());
  step(
    "board ?scope= narrows to the subtree (closure)",
    scoped.status === 200 && scoped.html.includes('data-scope="pay-button"') && cards.includes("Epic feature task") && !cards.includes("Ship the board"),
    `status ${scoped.status} cards ${JSON.stringify(cards)}`,
  );

  if (!hasAgentBrowser()) {
    console.log("  [SKIP] browser features tree (E2E_UI_ALLOW_SKIP=1, agent-browser missing)");
    return;
  }
  try {
    const base = new URL(BASE);
    for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${base.origin}/`]);
    await featuresTreeBrowserSteps();
    // Same browser session: closing and reopening back to back races the
    // session's shutdown (the cookies landed in the closing one).
    await featuresEmptyStartSteps();
    // Theme toggle persistence, still in this signed-in session.
    await themeSteps();
  } finally {
    spawnSync(AGENT_BROWSER, ["--session", "brainz-e2e-ui", "close"]);
  }
}

/** The features tree in the browser (session open, cookies set). */
async function featuresTreeBrowserSteps() {
  const featuresUrl = `${BASE}/v/ui-vault/features`;
  const hydratedExpr = `document.querySelector('.ft-page')?.dataset.hydrated === 'true'`;
  agentBrowser(["open", featuresUrl]);
  // Controls are disabled until hydrated: wait for the marker, never a sleep.
  let ready = await browserUntil(hydratedExpr, { timeoutMs: Math.min(60_000, BROWSER_DEADLINE_MS) });
  if (ready === null) {
    // A gate run once fell back to SvelteKit's error page while loading the
    // route's modules (not reproducible). Report what the browser saw, then
    // load the page once more: a real client error fails again below.
    console.log(`  [NOTE] the features tree did not hydrate on first load; reloading once — ${browserDiagnostics()}`);
    agentBrowser(["open", featuresUrl]);
    ready = await browserUntil(hydratedExpr);
  }
  step("browser: the features tree hydrates", ready !== null, ready === null ? browserDiagnostics() : "");
  if (ready === null) return; // the clicks below need a hydrated tree
  if (process.env.E2E_UI_SCREENSHOT) {
    agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-features.png")]);
  }
  // Collapse to the roots and frame them, then open one epic.
  const clickControl = (label) =>
    browserUntil(
      `(() => { const b = [...document.querySelectorAll('.ft-page .controls .chip')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b || b.disabled) return ''; b.click(); return 'clicked'; })()`,
    );
  const collapsed = (await clickControl("Collapse all")) !== null && (await clickControl("Fit")) !== null;
  step("browser: the Collapse all and Fit controls respond", collapsed, collapsed ? "" : browserDiagnostics());
  if (!collapsed) return;
  const root = await browserUntil(
    `!document.querySelector('[data-id="pay-button"]') && !!document.querySelector('[data-id="checkout-epic"]')`,
  );
  step("browser: Collapse all leaves the roots (the epic is one)", root !== null);
  if (root === null) return; // the epic node is needed below
  agentBrowser(["click", '[data-id="checkout-epic"] .toggle']);
  const opened = await browserUntil(`!!document.querySelector('[data-id="pay-button"]')`);
  step("browser: expanding the epic reveals its feature", opened !== null);
  agentBrowser(["click", '[data-id="checkout-epic"]']);
  const link = await browserUntil(`document.querySelector('.panel-actions a')?.getAttribute('href') ?? ''`);
  step(
    "browser: clicking a node opens the panel with Show on board",
    Boolean(link?.includes("/v/ui-vault/board?group=epic&scope=checkout-epic")),
    link ?? "(timed out)",
  );
  if (process.env.E2E_UI_SCREENSHOT) {
    agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-features-panel.png")]);
  }
  if (!link) return; // no panel, so nothing to follow
  agentBrowser(["eval", `document.querySelector('.panel-actions a')?.click()`]);
  const chip = await browserUntil(`document.querySelector('.scope-chip')?.dataset.scope ?? ''`);
  step("browser: Show on board opens the board scoped to the node", chip === "checkout-epic", chip ?? "(timed out)");

  // "Open in graph" lands on the graph workspace in the node's ego view, with
  // the node selected; Esc returns to the graph, focused and centred on it
  // (the workspace reads ?focus=).
  agentBrowser(["open", featuresUrl]);
  const again = await browserUntil(hydratedExpr);
  step("browser: the features tree hydrates again", again !== null, again === null ? browserDiagnostics() : "");
  if (again === null) return;
  const graphHref = await browserUntil(
    `(() => { document.querySelector('[data-id="checkout-epic"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); return [...document.querySelectorAll('.panel-actions a')].find((a) => a.textContent.trim() === 'Open in graph')?.getAttribute('href') ?? ''; })()`,
  );
  step("browser: the panel links Open in graph with ?focus=", graphHref === "/v/ui-vault?focus=checkout-epic", graphHref ?? "(timed out)");
  if (!graphHref) return;
  agentBrowser(["eval", `[...document.querySelectorAll('.panel-actions a')].find((a) => a.textContent.trim() === 'Open in graph')?.click()`]);
  const wsReady = await browserUntil(`document.querySelector('.workspace')?.dataset.hydrated === 'true'`);
  step("browser: the graph workspace hydrates", wsReady !== null, wsReady === null ? browserDiagnostics() : "");
  if (wsReady === null) return;
  // Centred: the focused node's screen centre sits near the canvas centre
  // (polled: the layout settles, then the view pans).
  const focusedExpr = `(() => {
    const title = document.querySelector('aside.panel h2')?.textContent?.trim();
    const g = document.querySelector('svg g.node.focused');
    const svg = g?.ownerSVGElement;
    if (title !== 'Checkout v2' || g?.dataset.id !== 'checkout-epic' || !svg) return '';
    const a = g.getBoundingClientRect(), b = svg.getBoundingClientRect();
    const off = Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2));
    return off < 60 ? 'centred' : '';
  })()`;
  const egoOpen = await browserUntil(`(() => { const e = document.querySelector('[data-testid="ego-view"]');
    return e?.dataset.center === 'checkout-epic' && document.querySelector('aside.panel h2')?.textContent?.trim() === 'Checkout v2' ? 'ego' : ''; })()`);
  step("browser: Open in graph opens the node's ego view with the panel", egoOpen === "ego", egoOpen ?? browserDiagnostics());
  // An open modal owns Escape: it closes, the ego view stays.
  agentBrowser(["eval", `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '+ New concept')?.click()`]);
  const modalOpen = await browserUntil(`document.querySelector('[aria-modal="true"]') ? 'open' : ''`);
  agentBrowser(["eval", `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`]);
  const modalFirst = await browserUntil(`!document.querySelector('[aria-modal="true"]') && document.querySelector('[data-testid="ego-view"]') ? 'modal-closed' : ''`);
  step("browser: Esc with the editor open closes the editor, not the ego view", modalOpen === "open" && modalFirst === "modal-closed", `${modalOpen} ${modalFirst ?? browserDiagnostics()}`);
  agentBrowser(["eval", `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`]);
  const focused = await browserUntil(focusedExpr);
  const whyNot = () =>
    agentBrowser(["eval", `JSON.stringify({ ego: !!document.querySelector('[data-testid="ego-view"]'), title: document.querySelector('aside.panel h2')?.textContent?.trim() ?? null,
      focused: document.querySelector('svg g.node.focused')?.dataset.id ?? null, nodes: document.querySelectorAll('svg g.node').length,
      off: (() => { const g = document.querySelector('svg g.node.focused'); const svg = g?.ownerSVGElement; if (!g || !svg) return null; const a = g.getBoundingClientRect(), b = svg.getBoundingClientRect(); return Math.round(Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2))); })() })`]);
  step("browser: Esc leaves the ego view for the graph, focused and centred on the node", focused === "centred", focused ?? `${whyNot()} ${browserDiagnostics()}`);
  const noFocusParam = await browserUntil(`new URLSearchParams(location.search).has('focus') ? '' : 'dropped'`);
  step("browser: leaving the ego view drops ?focus from the address bar", noFocusParam === "dropped", noFocusParam ?? browserDiagnostics());
  // A live update reaches the graph without a reload: the workspace holds the graph as raw
  // state (replaced whole on every refresh), so a save must still redraw it.
  agentBrowser(["eval", `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '+ New concept')?.click()`]);
  const editorOpen = await browserUntil(`document.querySelector('#ce-title') ? 'open' : ''`);
  if (editorOpen) {
    agentBrowser(["fill", "#ce-title", "Live update probe"]);
    agentBrowser(["select", "#ce-type", "feature"]);
    agentBrowser(["fill", "#ce-body", "Linked to [[checkout-epic]]."]);
    agentBrowser(["click", '[aria-modal="true"] button[type=submit]']);
  }
  const liveNode = await browserUntil(`(() => {
    const g = document.querySelector('svg g.node[data-id="live-update-probe"]');
    const edge = [...document.querySelectorAll('svg path.edge')].some((p) => (p.dataset.key ?? '').includes('live-update-probe'));
    return g && edge ? 'drawn' : '';
  })()`);
  step("browser: a concept saved in the workspace appears in its graph, with its link, without a reload", liveNode === "drawn", liveNode ?? browserDiagnostics());

  // Gource: the third layout reads the vault's real task feed and is stored as graph.layoutKind.
  agentBrowser(["eval", `document.querySelector('[data-testid="layout-gource"]')?.click()`]);
  // The sphere is WebGL: a browser without it gets the static radial view and says why.
  const gource = await browserUntil(`(() => { const g = document.querySelector('[data-testid="gource-scene"]');
    if (g?.dataset.loaded === 'true' && Number(g.dataset.concepts) > 0) return 'sphere:' + g.dataset.concepts;
    return /no WebGL/.test(document.querySelector('.motion-note')?.textContent ?? '') ? 'fallback:no-webgl' : ''; })()`);
  step("browser: Gource loads the vault's history on the sphere (or falls back to radial without WebGL)", gource !== null, gource ?? browserDiagnostics());
  const gourcePref = await prefsUntil((p) => p["graph.layoutKind"] === "gource");
  step("browser: choosing Gource stores graph.layoutKind", gourcePref !== null, JSON.stringify(gourcePref));
  const stillDropped = await browserUntil(`new URLSearchParams(location.search).has('focus') ? '' : 'dropped'`);
  step("browser: a later layout switch doesn't write the dropped ?focus back", stillDropped === "dropped", stillDropped ?? `${await browserUntil("location.search")}`);

  // The Radial/Force toggle is the account pref graph.layoutKind: Force reaches
  // GET /api/prefs, the next server render already highlights it, and Radial
  // (the default) clears the row.
  agentBrowser(["eval", `document.querySelector('[data-testid="layout-toggle"] button:nth-child(3)')?.click()`]);
  const forced = await prefsUntil((p) => p["graph.layoutKind"] === "force");
  step("browser: choosing Force stores graph.layoutKind in the account's prefs", forced !== null, JSON.stringify(forced));
  const ssr = await api("GET", "/v/ui-vault");
  const forceOn = typeof ssr.text === "string" && /aria-pressed="true"[^>]*>\s*Force/.test(ssr.text.replace(/<!--[^>]*-->/g, ""));
  step("SSR: the workspace renders the stored layout (Force highlighted on first paint)", ssr.status === 200 && forceOn, `status ${ssr.status}`);
  agentBrowser(["eval", `document.querySelector('[data-testid="layout-toggle"] button:nth-child(2)')?.click()`]);
  const cleared = await prefsUntil((p) => !("graph.layoutKind" in p));
  step("browser: back to Radial (the default) clears the pref", cleared !== null, JSON.stringify(cleared));

  // The flat ego view never sits over the sphere: open it in Radial, switch to Gource.
  agentBrowser(["open", `${BASE}/v/ui-vault?focus=checkout-epic`]);
  const egoFirst = await browserUntil(`document.querySelector('.workspace')?.dataset.hydrated === 'true' && document.querySelector('[data-testid="ego-view"]')?.dataset.center === 'checkout-epic' ? 'ego' : ''`);
  agentBrowser(["eval", `document.querySelector('[data-testid="layout-gource"]')?.click()`]);
  const overSphere = await browserUntil(`(() => { const g = document.querySelector('[data-testid="gource-scene"]');
    if (g?.dataset.loaded === 'true') return document.querySelector('[data-testid="ego-view"]') ? 'ego-over-sphere' : 'sphere-clear';
    return /no WebGL/.test(document.querySelector('.motion-note')?.textContent ?? '') ? 'fallback' : ''; })()`);
  step("browser: switching to Gource closes the flat ego view (the sphere has its own click view)", egoFirst === "ego" && (overSphere === "sphere-clear" || overSphere === "fallback"), `${egoFirst} → ${overSphere ?? browserDiagnostics()}`);
  agentBrowser(["eval", `document.querySelector('[data-testid="layout-toggle"] button:nth-child(2)')?.click()`]);
  await prefsUntil((p) => !("graph.layoutKind" in p));

  // Moving to another vault by a client-side link (same route) resets the ego
  // walk, the panel and a shared replay's window: none of it belongs there.
  // A throwaway vault, deleted after so later vault counts are unchanged.
  const other = await api("POST", "/api/vaults", { body: { name: "Switch Vault", slug: "switch-vault" } });
  const otherId = other.json?.id;
  const seeded = await api("POST", `/api/vaults/${otherId}/concepts`, { body: { title: "Switch concept", body: "A concept in another vault." } });
  if (seeded.status >= 300) console.log(`  the other vault's concept was not written: vault ${other.status}, concept ${seeded.status} ${seeded.text.slice(0, 300)}`);
  agentBrowser(["open", `${BASE}/v/ui-vault?focus=checkout-epic&view=gource&mode=replay&speed=1000&from=2026-01-01T00:00:00.000Z&to=2026-01-01T00:00:01.000Z`]);
  // With WebGL, ?focus opens the sphere's click view; without it, the radial fallback's ego view.
  const before = await browserUntil(`(() => { if (document.querySelector('.workspace')?.dataset.hydrated !== 'true') return '';
    const g = document.querySelector('[data-testid="gource-scene"]');
    if (g?.dataset.mode === 'replay' && g.dataset.focus === 'checkout-epic') return 'sphere';
    return /no WebGL/.test(document.querySelector('.motion-note')?.textContent ?? '') && document.querySelector('[data-testid="ego-view"]')?.dataset.center === 'checkout-epic' ? 'fallback' : ''; })()`);
  step("browser: a shared replay link with ?focus opens Gource in replay, focused on the concept", before === "sphere" || before === "fallback", before ?? browserDiagnostics());
  agentBrowser(["eval", `(() => { const a = document.createElement('a'); a.href = '/v/switch-vault'; a.textContent = 'switch'; document.body.append(a); a.click(); })()`]);
  const after = await browserUntil(`(() => { if (location.pathname !== '/v/switch-vault' || document.querySelector('.workspace')?.dataset.hydrated !== 'true') return '';
    const g = document.querySelector('[data-testid="gource-scene"]');
    const common = ['ego=' + (document.querySelector('[data-testid="ego-view"]') ? 1 : 0), 'panel=' + (document.querySelector('aside.panel') ? 1 : 0)];
    // The counters are drawn a few frames after the history has loaded.
    if (g) return g.dataset.loaded === 'true' && g.dataset.concepts !== '0' ? [...common, 'focus=' + (g.dataset.focus || '-'), 'mode=' + g.dataset.mode, 'concepts=' + g.dataset.concepts].join(' ') : '';
    return document.querySelector('svg[aria-label="Concept graph"]') ? [...common, 'fallback'].join(' ') : ''; })()`);
  step("browser: switching vaults closes the click/ego view and the panel and drops the replay window", after === "ego=0 panel=0 focus=- mode=live concepts=1" || after === "ego=0 panel=0 fallback", after ?? browserDiagnostics());
  // A plain Radial switch draws the new vault as a fresh load does: its own
  // fit, zoom and type chips, never the old vault's.
  const radialState = `(() => { const svg = document.querySelector('svg[aria-label="Concept graph"]');
    if (!svg || document.querySelector('.workspace')?.dataset.hydrated !== 'true' || svg.dataset.layout !== 'radial') return '';
    const m = /scale\\(([\\d.]+)\\)/.exec(svg.querySelector('g')?.getAttribute('transform') ?? '');
    return ['nodes=' + svg.querySelectorAll('g.node').length, 'chips=' + document.querySelectorAll('.filters .chip:not(.off):not(.chip-mode):not(.chip-action)').length, 'k=' + (m ? Number(m[1]).toFixed(2) : '?')].join(' '); })()`;
  /** The state once two reads 400ms apart agree (the fit animates in). */
  const settled = async (expr) => {
    let prev = null;
    for (let i = 0; i < 40; i++) {
      const v = await browserUntil(expr);
      if (v && v === prev) return v;
      prev = v;
      await new Promise((r) => setTimeout(r, 400));
    }
    return null;
  };
  agentBrowser(["open", `${BASE}/v/switch-vault`]);
  const fresh = await settled(radialState);
  agentBrowser(["open", `${BASE}/v/ui-vault`]);
  await settled(radialState);
  agentBrowser(["eval", `(() => { const a = document.createElement('a'); a.href = '/v/switch-vault'; document.body.append(a); a.click(); })()`]);
  await browserUntil(`location.pathname === '/v/switch-vault' ? 'ok' : ''`);
  const viaLink = await settled(radialState);
  step("browser: a Radial vault switch draws the new vault like a fresh load (nodes, chips, zoom)", fresh !== null && viaLink === fresh, `fresh=${fresh} switched=${viaLink}`);
  if (otherId) await api("DELETE", `/api/vaults/${otherId}`);
}

/**
 * The features tree on a vault that starts empty: wheel zoom must work once
 * polling renders the first tasks (the SVG appears after mount). Uses a
 * throwaway vault, deleted at the end so later vault counts are unchanged.
 * Runs inside featuresJourney's browser session.
 */
async function featuresEmptyStartSteps() {
  const created = await api("POST", "/api/vaults", { body: { name: "Empty Tree", slug: "empty-tree" } });
  step("create an empty vault for the features tree → 201", created.status === 201, `status ${created.status}`);
  if (created.status !== 201) return;
  const vaultId = created.json.id;
  try {
    // Narrow (phone-width): the first fit must frame the tree in the real
    // canvas, not the 1200px server-render placeholder. The session closes
    // after this, so the viewport isn't restored.
    agentBrowser(["set", "viewport", "420", "900"]);
    agentBrowser(["open", `${BASE}/v/empty-tree/features`]);
    const ready = await browserUntil(
      `document.querySelector('.ft-page')?.dataset.hydrated === 'true' && !!document.querySelector('.ft-page .empty') && !document.querySelector('svg.tree')`,
    );
    step("browser: an empty vault's features tab hydrates with the empty state", ready !== null, ready === null ? browserDiagnostics() : "");
    if (ready === null) return;
    const task = await api("POST", `/api/vaults/${vaultId}/tasks`, { body: { title: "First task", body: "x", force: true } });
    step("create the first task → 201", task.status === 201, `status ${task.status}`);
    const appeared = await browserUntil(`!!document.querySelector('svg.tree [data-id]')`);
    step("browser: polling renders the tree once the first task exists", appeared !== null, appeared === null ? browserDiagnostics() : "");
    if (appeared === null) return;
    const inside = await browserUntil(`(() => {
      const svg = document.querySelector('svg.tree');
      const nodes = [...document.querySelectorAll('svg.tree [data-id]')];
      if (!svg || nodes.length === 0) return '';
      const b = svg.getBoundingClientRect();
      const out = nodes.filter((n) => { const r = n.getBoundingClientRect(); return r.left < b.left || r.right > b.right; });
      return out.length === 0 ? 'inside' : '';
    })()`);
    step(
      "browser: on a narrow screen the first fit frames the tree inside the canvas",
      inside === "inside",
      inside ?? agentBrowser(["eval", `JSON.stringify({ svg: document.querySelector('svg.tree')?.getBoundingClientRect(), nodes: [...document.querySelectorAll('svg.tree [data-id]')].map((n) => [n.dataset.id, Math.round(n.getBoundingClientRect().left), Math.round(n.getBoundingClientRect().right)]) })`]),
    );
    const scaleExpr = `(document.querySelector('svg.tree > g[transform]')?.getAttribute('transform') ?? '').match(/scale\\(([^)]+)\\)/)?.[1] ?? ''`;
    const before = await browserUntil(scaleExpr);
    // Dispatch until the zoom lands: each wheel-in (deltaY < 0) zooms in.
    const zoomed = await browserUntil(
      `(() => { const s = document.querySelector('svg.tree'); const r = s.getBoundingClientRect(); s.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, bubbles: true, cancelable: true })); const k = (s.querySelector(':scope > g[transform]')?.getAttribute('transform') ?? '').match(/scale\\(([^)]+)\\)/)?.[1]; return k && Number(k) > Number(${JSON.stringify(before ?? "0")}) ? k : ''; })()`,
    );
    step("browser: wheel zoom works after an empty start", zoomed !== null, `scale ${before} → ${zoomed}`);
  } finally {
    const del = await api("DELETE", `/api/vaults/${vaultId}`);
    step("delete the empty-start vault → 204", del.status === 204, `status ${del.status}`);
  }
}

// --------------------------------------------------------------- http utils

const jar = new Map();

function storeCookies(res, target = jar) {
  for (const raw of res.headers.getSetCookie?.() ?? []) {
    const [pair] = raw.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) target.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

/** GET a page (no redirect following) and return { status, location, html }. */
async function page(pathname, { cookie = true } = {}) {
  const headers = {};
  if (cookie && jar.size > 0) headers.cookie = cookieHeader();
  const res = await fetch(`${BASE}${pathname}`, { headers, redirect: "manual" });
  storeCookies(res);
  return { status: res.status, location: res.headers.get("location"), html: await res.text() };
}

async function api(method, pathname, { body, cookie = true } = {}) {
  // Real browser-like Origin — Better Auth rejects undici's `Origin: null`.
  const headers = { origin: BASE };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie && jar.size > 0) headers.cookie = cookieHeader();
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  storeCookies(res);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, text };
}

// ------------------------------------------------------------------ wrangler

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: appDir, encoding: "utf8" });
  if (res.status !== 0) {
    console.error(res.stdout, res.stderr);
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status})`);
  }
}

async function waitForReady(proc) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`wrangler dev exited early (${proc.exitCode})`);
    try {
      const res = await fetch(`${BASE}/`, { redirect: "manual" });
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not become ready within 60s");
}

// ----------------------------------------------------------------- dreaming

/** The settings page's per-vault Dreaming card + its REST surface (SPEC-CLOUD "Per-vault settings"). */
async function dreamingJourney(vaultId, settingsHtml) {
  step(
    "settings SSR has the vault Dreaming card with editor controls + diary",
    settingsHtml.includes("Dreaming for this vault") &&
      settingsHtml.includes("Save dreaming settings") &&
      settingsHtml.includes("Dream Diary"),
  );
  const got = await api("GET", `/api/vaults/${vaultId}/dreaming`);
  step(
    "GET dreaming → 200 with default settings",
    got.status === 200 && got.json?.status?.settings?.mode === "apply" && Array.isArray(got.json?.entries),
    `status ${got.status}`,
  );
  const patched = await api("PATCH", `/api/vaults/${vaultId}/dreaming`, {
    body: { mode: "propose", runHourUtc: 3, caps: { maxLinks: 4 }, phases: { contradictions: false } },
  });
  const s = patched.json?.status?.settings;
  step(
    "PATCH dreaming → settings merged (mode, run hour, caps, phases)",
    patched.status === 200 &&
      s?.mode === "propose" &&
      s?.runHourUtc === 3 &&
      s?.caps?.maxLinks === 4 &&
      s?.caps?.maxMerges === 5 &&
      s?.phases?.contradictions === false,
    `status ${patched.status}`,
  );
  const loose = await api("PATCH", `/api/vaults/${vaultId}/dreaming`, { body: { lossRail: { maxTouchFraction: 0.5 } } });
  step("PATCH a looser loss rail → 400", loose.status === 400, `status ${loose.status}`);
  const missing = await api("POST", `/api/vaults/${vaultId}/dreaming/dream-nope/apply`, { body: {} });
  step("apply an unknown dream → 404", missing.status === 404, `status ${missing.status}`);

  if (!hasAgentBrowser()) {
    console.log("  [SKIP] browser dreaming card (E2E_UI_ALLOW_SKIP=1, agent-browser missing)");
    return;
  }
  try {
    const base = new URL(BASE);
    for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${base.origin}/`]);
    agentBrowser(["open", `${BASE}/v/ui-vault/settings`]);
    // Wait on conditions (hydration, then the stored outcome) against a
    // deadline, never a fixed wait: under load hydration lands late, and a
    // select/submit before it is dropped.
    const hydrated = await browserUntil(
      `document.querySelector('main.page')?.dataset.hydrated === 'true' && !document.querySelector('[data-testid="vault-dreaming"] button[type="submit"]')?.disabled`,
    );
    step("browser: the settings page hydrates (dreaming save enabled)", hydrated !== null);
    const shown = (await browserUntil(`document.querySelector('select[aria-label="Dreaming mode"]')?.value ?? ''`)) ?? "";
    step("browser: the card shows the saved mode", shown === "propose", shown);
    agentBrowser(["select", 'select[aria-label="Dreaming mode"]', "light-only"]);
    agentBrowser(["click", '[data-testid="vault-dreaming"] button[type="submit"]']);
    let after = { status: 0, json: null };
    const savedDeadline = Date.now() + BROWSER_DEADLINE_MS;
    while (Date.now() < savedDeadline) {
      after = await api("GET", `/api/vaults/${vaultId}/dreaming`);
      if (after.json?.status?.settings?.mode === "light-only") break;
      await sleep(500);
    }
    step(
      "browser: saving the card persists the mode (other settings kept)",
      after.json?.status?.settings?.mode === "light-only" && after.json?.status?.settings?.caps?.maxLinks === 4,
      after.json?.status?.settings?.mode,
    );
    if (process.env.E2E_UI_SCREENSHOT) {
      agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, "-dreaming.png")]);
    }
  } finally {
    spawnSync(AGENT_BROWSER, ["--session", "brainz-e2e-ui", "close"]);
  }
}

// ------------------------------------------------------------------ consent

/** A loopback "client" that records every OAuth callback it receives. */
async function callbackServer() {
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    // Only the OAuth callback counts (the browser also asks for /favicon.ico).
    if (url.pathname === "/callback") hits.push(url);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("callback received");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { hits, port: server.address().port, close: () => server.close() };
}

function agentBrowser(args, session = "brainz-e2e-ui") {
  const res = spawnSync(AGENT_BROWSER, ["--session", session, ...args], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`agent-browser ${args[0]} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

const BROWSER_DEADLINE_MS = Number(process.env.E2E_UI_BROWSER_DEADLINE_MS ?? 120_000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll a page expression until it is truthy (not "", false, null, undefined)
 * or the deadline passes. Returns its value as a string, or null on timeout.
 * agent-browser's own waits cap at 25s; a loaded box needs more headroom.
 */
async function browserUntil(expr, { timeoutMs = BROWSER_DEADLINE_MS, everyMs = 300, session } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const raw = agentBrowser(["eval", expr], session).trim();
      const value = raw.replace(/^"|"$/g, "");
      if (value && !["false", "null", "undefined", "0"].includes(value)) return value;
    } catch {
      /* page still loading or navigating — try again */
    }
    await sleep(everyMs);
  } while (Date.now() < deadline);
  return null;
}

/**
 * Poll the signed-in account's view preferences (GET /api/prefs) until `pred`
 * holds (writes reach the server debounced). Returns the prefs, or null.
 */
async function prefsUntil(pred, { timeoutMs = BROWSER_DEADLINE_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const res = await api("GET", "/api/prefs");
    const prefs = res.json?.prefs;
    if (res.status === 200 && prefs && pred(prefs)) return prefs;
    await sleep(300);
  } while (Date.now() < deadline);
  return null;
}

/** Where the browser is and what went wrong there, for a failed step's detail. */
function browserDiagnostics(session) {
  const run = (args) => {
    try {
      return agentBrowser(args, session).replace(/\s+/g, " ").slice(0, 600);
    } catch (err) {
      return `(${args[0]} failed: ${err instanceof Error ? err.message.slice(0, 200) : err})`;
    }
  };
  return [
    `at ${run(["eval", "location.href + ' | ' + document.title"])}`,
    `page errors: ${run(["errors"]) || "(none)"}`,
    `console: ${run(["console"]) || "(none)"}`,
  ].join(" — ");
}

function hasAgentBrowser() {
  return BROWSER;
}

async function consentJourney() {
  // Six more vaults (seven in all) puts the consent page in search mode.
  for (let i = 1; i <= 6; i++) {
    await api("POST", "/api/vaults", { body: { name: `Consent ${i}`, slug: `consent-${i}` } });
  }
  const listed = (await api("GET", "/api/vaults")).json?.vaults ?? [];
  step("seeded 7 vaults for the consent picker", listed.length === 7, `${listed.length} vaults`);
  const byslug = Object.fromEntries(listed.map((v) => [v.slug, v.id]));

  const reg = await api("POST", "/oauth/register", {
    cookie: false,
    body: { client_name: "E2E UI app", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" },
  });
  step("DCR registers a loopback client → 201", reg.status === 201, `status ${reg.status}`);
  const clientId = reg.json?.client_id;
  const callbacks = await callbackServer();
  const verifier = `ui-verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const redirectUri = `http://127.0.0.1:${callbacks.port}/callback`;
  const authorizeQs = (state) =>
    new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      scope: "vault",
    });

  try {
    const consent = await page(`/oauth/authorize?${authorizeQs("ui-http")}`);
    const html = consent.html;
    step("consent page → 200", consent.status === 200, `status ${consent.status}`);
    step(
      "more than 5 vaults: search-and-select over the checkboxes (search hidden until hydrated)",
      html.includes('data-picker="search"') && /<div class="search[^"]*"[^>]*hidden/.test(html) &&
        html.includes('id="vault-search"') && (html.match(/name="vault_id"/g) ?? []).length === 7,
      `${(html.match(/name="vault_id"/g) ?? []).length} vault checkboxes`,
    );
    step("scope copy reflects multi-select", html.includes("the vaults you pick") && !html.includes("the vault you pick"));
    const iPicker = html.indexOf('id="vault-options"');
    const iNew = html.indexOf('action="?/createVault"');
    const iAllow = html.indexOf('form="consent-approve"');
    const iCancel = html.indexOf('action="?/deny"');
    step(
      "order: picker, + New vault, Allow access, Cancel",
      iPicker > 0 && iPicker < iNew && iNew < iAllow && iAllow < iCancel,
      `${iPicker} < ${iNew} < ${iAllow} < ${iCancel}`,
    );
    step("+ New vault input uses the design-system input", /<input[^>]*id="new-vault-name"[^>]*class="input/.test(html) || /<input[^>]*class="input[^"]*"[^>]*id="new-vault-name"/.test(html));

    // Server-side idempotency: two concurrent approves of one request, with
    // different selections, both 303 with ONE code.
    const approve = (state, ids) => {
      const form = authorizeQs(state);
      for (const id of ids) form.append("vault_id", id);
      return fetch(`${BASE}/oauth/authorize?/approve`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", origin: BASE, cookie: cookieHeader() },
        body: form.toString(),
      });
    };
    const [a, b] = await Promise.all([approve("ui-http", [byslug["consent-1"]]), approve("ui-http", [byslug["consent-1"], byslug["consent-2"]])]);
    const codeOf = (r) => new URL(r.headers.get("location") ?? "http://x.invalid/").searchParams.get("code");
    step(
      "two concurrent approves of one request → the same code",
      a.status === 303 && b.status === 303 && Boolean(codeOf(a)) && codeOf(a) === codeOf(b),
      `${a.status}/${b.status}`,
    );

    if (!hasAgentBrowser()) {
      console.log("  [SKIP] browser consent checks (E2E_UI_ALLOW_SKIP=1, agent-browser missing)");
      return;
    }
    const base = new URL(BASE);
    for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${base.origin}/`]);
    agentBrowser(["set", "viewport", "480", "1100"]);
    agentBrowser(["open", `${BASE}/oauth/authorize?${authorizeQs("ui-browser")}`]);
    // The search box is server-rendered hidden; it shows once the page hydrates.
    // Poll for it against the long deadline (agent-browser's own wait caps at 25s).
    await browserUntil(`!!document.querySelector(".search:not([hidden]) #vault-search")`);
    const visibleRows = () => Number(agentBrowser(["eval", `document.querySelectorAll("#vault-options .vault:not([hidden])").length`]));
    const chips = () => agentBrowser(["eval", `[...document.querySelectorAll(".chip")].map((c) => c.getAttribute("aria-label")).join("|")`]).replace(/^"|"$/g, "");
    step("browser: the search box shows once hydrated", agentBrowser(["is", "visible", "#vault-search"]).includes("true"));
    agentBrowser(["fill", "#vault-search", "consent-4"]);
    step("browser: searching by slug narrows the list to one vault", visibleRows() === 1, `${visibleRows()} visible`);
    agentBrowser(["press", "Enter"]);
    step(
      "browser: Enter ticks the match (chip added) without submitting",
      chips().includes("Remove Consent 4") && callbacks.hits.length === 0,
      chips(),
    );
    step("browser: the search clears after picking", visibleRows() === 7, `${visibleRows()} visible`);
    agentBrowser(["click", '[aria-label="Remove Consent 1"]']);
    step("browser: a chip's remove button unticks that vault", chips() === "Remove Consent 4", chips());
    agentBrowser(["check", 'input[name="all_vaults"]']);
    step(
      "browser: 'All my vaults' disables the picker and says so",
      agentBrowser(["is", "enabled", "#vault-search"]).includes("false") &&
        agentBrowser(["get", "text", "#vault-picker-status"]).includes("picking single vaults is off"),
    );
    agentBrowser(["uncheck", 'input[name="all_vaults"]']);
    if (process.env.E2E_UI_SCREENSHOT) agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT]);

    // A double-clicked Allow reaches the client once, with the picked vault.
    // Count the submits the browser actually sends (not cancelled by the
    // page's guard). A window listener runs after the form's own handler; the
    // count lives in this origin's localStorage, so it outlives the redirect.
    agentBrowser([
      "eval",
      `localStorage.setItem("e2eSubmits", "0"); addEventListener("submit", (e) => { if (!e.defaultPrevented) localStorage.setItem("e2eSubmits", String(Number(localStorage.getItem("e2eSubmits")) + 1)); }); 1`,
    ]);
    // Bring Allow on screen first: at this 480x1100 viewport it can sit below
    // the fold, and a double-click aimed off screen never lands.
    agentBrowser(["scrollintoview", 'button[form="consent-approve"]']);
    agentBrowser(["dblclick", 'button[form="consent-approve"]']);
    const deadline = Date.now() + BROWSER_DEADLINE_MS;
    while (callbacks.hits.length === 0 && Date.now() < deadline) await sleep(100);
    // Then a short quiet window: a second (duplicate) callback would land here.
    await sleep(1500);
    step(
      "browser: a double-clicked Allow reaches the callback exactly once",
      callbacks.hits.length === 1,
      callbacks.hits.map((u) => u.pathname + u.search.slice(0, 20)).join(" | "),
    );
    agentBrowser(["open", `${BASE}/`]);
    const sent = agentBrowser(["eval", `localStorage.getItem("e2eSubmits")`]).replace(/"/g, "");
    step("browser: the double click submitted the approve form once", sent === "1", `${sent} submit(s) sent`);
    const code = callbacks.hits[0]?.searchParams.get("code");
    const token = await fetch(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: code ?? "", code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId }).toString(),
    });
    step("browser: that code exchanges for tokens", token.status === 200, `status ${token.status}`);
    await connectedAppsSteps(clientId, (await token.json().catch(() => ({}))) ?? {});
  } finally {
    callbacks.close();
    if (hasAgentBrowser()) spawnSync(AGENT_BROWSER, ["--session", "brainz-e2e-ui", "close"]);
  }
}

/**
 * Connected apps (SPEC-CLOUD "Connected apps"): the grant just made is listed
 * over REST and on /account; Revoke there kills its tokens at once.
 */
async function connectedAppsSteps(clientId, tokens) {
  const listed = await api("GET", "/api/account/connected-apps");
  const app = listed.json?.apps?.find((a) => a.clientName === "E2E UI app");
  step(
    "connected apps: the new grant is listed with its vault and last refresh",
    listed.status === 200 && !!app && app.vaults.length === 1 && app.lastRefreshAt !== null,
    `status ${listed.status}, ${JSON.stringify(app ?? listed.json).slice(0, 200)}`,
  );
  const anon = await api("GET", "/api/account/connected-apps", { cookie: false });
  step("connected apps: no session → 401", anon.status === 401, `status ${anon.status}`);
  if (!app) return;

  agentBrowser(["open", `${BASE}/account`]);
  const ready = await browserUntil(
    `!!document.querySelector('main[data-hydrated="true"] [data-testid="connected-apps"]') && document.querySelector('[data-testid="connected-apps"]').textContent.includes("E2E UI app")`,
  );
  step("browser: /account lists the connected app", ready !== null, ready === null ? browserDiagnostics() : "");
  agentBrowser(["click", `[data-testid="connected-apps"] button[aria-label="Revoke E2E UI app"]`]);
  const gone = await browserUntil(
    `!document.querySelector('[data-testid="connected-apps"]').textContent.includes("E2E UI app") && !!document.querySelector('[data-testid="connected-apps"] [role="status"]')`,
  );
  step("browser: Revoke removes the app from /account", gone !== null, gone === null ? browserDiagnostics() : "");

  const refresh = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token ?? "", client_id: clientId }).toString(),
  });
  const refreshBody = await refresh.json().catch(() => ({}));
  step(
    "connected apps: a revoked grant's refresh token → invalid_grant",
    refresh.status === 400 && refreshBody.error === "invalid_grant",
    `status ${refresh.status} ${JSON.stringify(refreshBody).slice(0, 120)}`,
  );
  const mcp = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.access_token ?? ""}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  step("connected apps: a revoked grant's access token → 401 on /mcp", mcp.status === 401, `status ${mcp.status}`);
  const again = await api("DELETE", `/api/account/connected-apps/${encodeURIComponent(app.id)}`);
  step("connected apps: revoking again → 404", again.status === 404, `status ${again.status}`);
}

/** A stand-in push service: records every message a device would get. */
const pushed = [];
const pushService = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    pushed.push({ path: req.url, headers: req.headers, bytes: Buffer.concat(chunks).length });
    res.writeHead(201).end();
  });
});

/** Poll an async read until it gives something truthy; null on timeout. */
async function until(read, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await sleep(250);
  } while (Date.now() < deadline);
  return null;
}

/**
 * The decision inbox across two vaults on a phone (SPEC-CLOUD.md "Decision
 * inbox"): agents ask with their vault keys, the open inbox shows it without a
 * reload, a device is notified, and each asker reads the answer on its feed.
 */
async function decisionsJourney() {
  const anon = await page("/decisions", { cookie: false });
  step("decisions: anon /decisions redirects to /login", anon.status === 302 && (anon.location ?? "").includes("next=%2Fdecisions"), `${anon.status} ${anon.location}`);

  const agents = [];
  for (const name of ["Ask One", "Ask Two"]) {
    const vault = (await api("POST", "/api/vaults", { body: { name } })).json;
    await api("POST", `/api/vaults/${vault.id}/concepts`, { body: { id: "checkout", title: "Checkout", type: "feature", body: "The checkout." } });
    const { key } = (await api("POST", `/api/vaults/${vault.id}/keys`, { body: { name: "agent" } })).json;
    const bearer = async (method, path, body) => {
      const res = await fetch(`${BASE}/api/vaults/${vault.id}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };
    const cursor = (await bearer("GET", "/task-events?since=now")).json.cursor;
    agents.push({
      vault,
      ask: async (question, extra = {}) =>
        (
          await bearer("POST", "/decisions", {
            question,
            askedBy: "lane-agent",
            lane: "checkout-lane",
            governs: ["checkout"],
            options: [
              { id: "split", label: "Split the payment step", detail: "Two smaller releases." },
              { id: "keep", label: "Keep it as one" },
            ],
            recommended: "split",
            // Twice on purpose: nothing stops an agent from repeating a link.
            context: [{ label: "Report", url: "https://example.com/report" }, { label: "Report", url: "https://example.com/report" }],
            ...extra,
          })
        ).json.decision,
      /** The `decision_answered` event for a request, as the asking agent sees it. */
      answered: (id) =>
        until(async () => (await bearer("GET", `/task-events?since=${encodeURIComponent(cursor)}`)).json.events?.find((e) => e.kind === "decision_answered" && e.concept === id)),
      read: async (id) => (await bearer("GET", `/decisions/${id}`)).json.decision,
    });
  }
  const [one, two] = agents;

  const devices = await api("GET", "/api/push");
  step("decisions: GET /api/push gives the key to subscribe with", devices.status === 200 && Boolean(devices.json?.publicKey), devices.text.slice(0, 80));
  const receiver = createECDH("prime256v1");
  receiver.generateKeys();
  const subscribed = await api("POST", "/api/push", {
    body: {
      endpoint: `http://127.0.0.1:${pushService.address().port}/device`,
      keys: { p256dh: receiver.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") },
      label: "E2E phone",
    },
  });
  step("decisions: a device can turn notifications on", subscribed.status === 204, `status ${subscribed.status} ${subscribed.text}`);
  const elsewhere = await api("POST", "/api/push", {
    body: { endpoint: "https://example.com/x", keys: { p256dh: receiver.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") }, label: "x" },
  });
  step("decisions: an endpoint that isn't a push service → 400", elsewhere.status === 400, `status ${elsewhere.status}`);
  const account = await page("/account");
  step("decisions: the account page lists the device", account.html.includes("E2E phone"));

  if (!hasAgentBrowser()) {
    console.log("  [SKIP] browser decision inbox (E2E_UI_ALLOW_SKIP=1, agent-browser missing)");
    return;
  }
  const shot = (name) => {
    if (process.env.E2E_UI_SCREENSHOT) agentBrowser(["screenshot", "--full", process.env.E2E_UI_SCREENSHOT.replace(/(\.png)?$/, `-decisions-${name}.png`)]);
  };
  const cards = `[...document.querySelectorAll('main > .list [data-testid="decision"]')].map((c) => c.dataset.id)`;
  const shows = (ids) => browserUntil(`JSON.stringify(${cards}) === JSON.stringify(${JSON.stringify(ids)})`);
  const card = (id) => `[data-testid="decision"][data-id="${id}"]`;
  try {
    for (const [name, value] of jar) agentBrowser(["cookies", "set", name, value, "--url", `${new URL(BASE).origin}/`]);
    agentBrowser(["set", "viewport", "390", "844"]);
    agentBrowser(["open", `${BASE}/decisions`]);
    const live = await browserUntil(`document.querySelector('main')?.dataset.hydrated === 'true' && document.querySelector('main').dataset.live === 'true'`);
    step("decisions: the empty inbox opens with a live socket to every vault", live !== null, live ?? browserDiagnostics());

    const first = await one.ask("Split the payment step into its own release?");
    step("decisions: a new request appears without a reload", (await shows([first.id])) !== null, browserDiagnostics());
    const second = await two.ask("Rename the checkout route?", { urgency: "high" });
    step("decisions: requests from both vaults are listed, oldest first", (await shows([first.id, second.id])) !== null, browserDiagnostics());
    const count = await browserUntil(`document.querySelector('[data-testid="inbox-count"]')?.textContent === '2'`);
    step("decisions: the nav badge counts both", count !== null);
    const push = await until(() => pushed.length >= 2 && pushed);
    step(
      "decisions: the device is notified of each, encrypted and signed",
      push !== null && push.every((p) => p.path === "/device" && p.headers["content-encoding"] === "aes128gcm" && p.headers.authorization?.startsWith("vapid t=") && p.bytes > 100),
      JSON.stringify(pushed.map((p) => p.bytes)),
    );
    const fits = await browserUntil(`(() => { const c = document.querySelector('.content'); return document.documentElement.scrollWidth <= innerWidth && c.scrollWidth <= c.clientWidth; })()`, { timeoutMs: 3000 });
    step("decisions: nothing overflows a 390px phone", fits !== null);
    const small = await browserUntil(`JSON.stringify([...document.querySelectorAll('main button, main .pick')].filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.textContent.trim())) === '[]'`, { timeoutMs: 3000 });
    step("decisions: every control in the inbox is at least 44px tall", small !== null);
    shot("phone");

    agentBrowser(["click", `${card(first.id)} [data-option="split"]`]);
    step("decisions: one tap answers and clears the request", (await shows([second.id])) !== null, browserDiagnostics());
    const event = await one.answered(first.id);
    step("decisions: the asker sees decision_answered on its feed", event !== null, JSON.stringify(event)?.slice(0, 160));
    const read = await one.read(first.id);
    step("decisions: the asker reads the chosen option", read?.state === "answered" && read?.answer?.option === "split", JSON.stringify(read?.answer));

    agentBrowser(["click", `${card(second.id)} [data-testid="later"]`]);
    agentBrowser(["click", `${card(second.id)} .later button`]);
    step("decisions: Ask me later takes it off the list", (await shows([])) !== null, browserDiagnostics());
    const uncounted = await browserUntil(`!document.querySelector('[data-testid="inbox-count"]')`);
    step("decisions: and off the badge", uncounted !== null);
    step("decisions: the asker still sees it pending", (await two.read(second.id))?.state === "pending");
    agentBrowser(["click", '[data-testid="later-list"] summary']);
    agentBrowser(["find", "text", "Show now", "click"]);
    step("decisions: Show now brings it back", (await shows([second.id])) !== null, browserDiagnostics());

    agentBrowser(["click", `${card(second.id)} [data-testid="hold"]`]);
    const held = await browserUntil(`!!document.querySelector('[data-testid="held-list"] [data-id="${second.id}"]') && !document.querySelector('[data-testid="inbox-count"]')`);
    step("decisions: Hold moves it to Held and off the badge", held !== null, browserDiagnostics());
    step("decisions: the asker still sees a held request pending", (await two.read(second.id))?.state === "pending");
    agentBrowser(["reload"]);
    await browserUntil(`document.querySelector('main')?.dataset.hydrated === 'true'`);
    const stillHeld = await browserUntil(`!!document.querySelector('[data-testid="held-list"] [data-id="${second.id}"]')`);
    step("decisions: it is still held after a reload", stillHeld !== null, browserDiagnostics());
    agentBrowser(["click", '[data-testid="held-list"] summary']);
    shot("held");
    agentBrowser(["click", `${card(second.id)} [data-testid="release"]`]);
    step("decisions: Release brings it back", (await shows([second.id])) !== null, browserDiagnostics());
    const counted = await browserUntil(`document.querySelector('[data-testid="inbox-count"]')?.textContent.includes("1")`);
    step("decisions: and back on the badge", counted !== null);

    const third = await one.ask("Drop the old webhook?", { options: undefined, recommended: undefined });
    await shows([second.id, third.id]);
    const fourth = await one.ask("Ship behind a flag?");
    await shows([second.id, third.id, fourth.id]);
    agentBrowser(["find", "text", "Add note", "click"]);
    agentBrowser(["fill", `${card(second.id)} .note textarea`, "Only for new orders."]);
    agentBrowser(["click", "main .head button"]);
    await browserUntil(`!!document.querySelector('[data-testid="approve"]')`);
    shot("batch");
    agentBrowser(["click", '[data-testid="approve"]']);
    step("decisions: batch approve answers only those with a recommendation, across vaults", (await shows([third.id])) !== null, browserDiagnostics());
    const both = [await two.answered(second.id), await one.answered(fourth.id)];
    step("decisions: both askers get their answer", both.every(Boolean));
    step("decisions: a note goes with a batch approval", (await two.read(second.id))?.answer?.note === "Only for new orders.");

    agentBrowser(["fill", `${card(third.id)} form textarea`, "Yes, after the migration."]);
    agentBrowser(["click", `${card(third.id)} form button`]);
    step("decisions: a free-text answer clears the last one", (await shows([])) !== null, browserDiagnostics());
    step("decisions: the asker reads the text", (await one.read(third.id))?.answer?.text === "Yes, after the migration.");
    shot("empty");

    // Someone else answers while this page can't refetch, so it still shows the request, below others.
    const above = [];
    for (const q of ["Above one?", "Above two?", "Above three?"]) above.push((await one.ask(q)).id);
    const fifth = await two.ask("Keep the old route for a month?");
    await shows([...above, fifth.id]);
    agentBrowser(["network", "route", "**/api/decisions*", "--abort"]);
    const beaten = await api("POST", `/api/vaults/${two.vault.id}/decisions/${fifth.id}/answer`, { body: { option: "keep" } });
    agentBrowser(["click", `${card(fifth.id)} [data-option="split"]`]);
    await browserUntil(`!!document.querySelector('${card(fifth.id)} .error-text')`);
    agentBrowser(["network", "unroute"]);
    // A refetch that leaves the page scrolled where it is.
    await browserUntil(`document.dispatchEvent(new Event("visibilitychange"))`);
    await shows(above);
    const told = await browserUntil(`document.querySelector('[data-testid="lost"]')?.textContent.includes("Keep the old route for a month?")`);
    step("decisions: an answer someone else beat is still reported once its card has gone", beaten.status === 200 && told !== null, browserDiagnostics());
    const inView = await browserUntil(
      `(() => { const m = document.querySelector('[data-testid="lost"]'); const r = m.getBoundingClientRect(); return document.querySelector(".content").scrollTop > 300 && m.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 8)); })()`,
    );
    step("decisions: and where the user had scrolled to", inView !== null, browserDiagnostics());
    shot("beaten");
  } finally {
    spawnSync(AGENT_BROWSER, ["--session", "brainz-e2e-ui", "close"]);
    for (const a of agents) await api("DELETE", `/api/vaults/${a.vault.id}`);
  }
}

// ----------------------------------------------------------------------- go

async function main() {
  console.log("== Brainz Cloud UI E2E ==");

  if (process.env.E2E_UI_SKIP_BUILD !== "1") {
    console.log("-- building app (vite build + DO patch)…");
    run("npm", ["run", "build"]);
  }

  rmSync(STATE_DIR, { recursive: true, force: true });
  console.log("-- applying D1 migrations to scratch state…");
  run("npx", ["wrangler", "d1", "migrations", "apply", "brainz", "--local", "--persist-to", STATE_DIR]);

  await new Promise((resolve) => pushService.listen(0, "127.0.0.1", resolve));
  console.log(`-- starting wrangler dev on :${PORT}…`);
  // The consent journey creates ~10 vaults for one user within minutes; lift
  // the hourly creation limit (default 10) so it never trips here.
  const dev = spawn(
    "npx",
    [
      "wrangler", "dev", "--local", "--port", String(PORT), "--inspector-port", String(INSPECTOR_PORT), "--persist-to", STATE_DIR, "--show-interactive-dev-session=false",
      "--var", "VAULT_CREATE_RATE_LIMIT:100",
      // The example key pair of RFC 8291: public, for this local run only.
      "--var", "VAPID_PUBLIC_KEY:BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
      "--var", "VAPID_PRIVATE_KEY:yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      "--var", `PUSH_TEST_ORIGIN:http://127.0.0.1:${pushService.address().port}`,
    ],
    { cwd: appDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  let devLog = "";
  dev.stdout.on("data", (d) => (devLog += d));
  dev.stderr.on("data", (d) => (devLog += d));

  // Sign `email` in the passwordless way: request a magic link, capture it from
  // the mailer output (DevMailer stderr line or MailChannels/miniflare .eml
  // file), follow it, and store the session cookie into `targetJar`. Returns
  // the captured link (or null). This is the only account-creation path now
  // that email+password sign-up is gone — used for the primary user and for
  // "user B" in the tenancy probe.
  async function signInViaMagicLink(email, targetJar) {
    const marker = devLog.length;
    const linkRes = await fetch(`${BASE}/api/auth/sign-in/magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ email, callbackURL: "/dashboard" }),
    });
    if (linkRes.status !== 200) return { status: linkRes.status, magicUrl: null };
    const escEmail = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const devRe = new RegExp(`\\[DevMailer\\] magic link for ${escEmail}: (\\S+)`);
    const magicRe = /\/api\/auth\/magic-link\/verify\?[^\s"'<>)]+/;
    let magicUrl = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !magicUrl) {
      const slice = devLog.slice(marker);
      const dev = slice.match(devRe);
      if (dev) {
        magicUrl = dev[1];
        break;
      }
      // miniflare stubs send_email: the mailer sends a raw-MIME EmailMessage and
      // miniflare logs the block header then the .eml path (full MIME) on a
      // following line. Read every .eml since the marker, match `To:` to this
      // recipient, and pull the verify URL out of the MIME body.
      for (const block of slice.split("send_email binding called")) {
        const fileMatch = block.match(/(\S+\.eml)/);
        if (!fileMatch) continue;
        try {
          const contents = readFileSync(fileMatch[1], "utf8");
          if (!contents.includes(email)) continue;
          const um = contents.match(magicRe);
          if (um) {
            magicUrl = um[0].startsWith("http") ? um[0] : `${BASE}${um[0]}`;
            break;
          }
        } catch {
          /* file not flushed yet */
        }
      }
      if (!magicUrl) await new Promise((r) => setTimeout(r, 100));
    }
    if (!magicUrl) return { status: linkRes.status, magicUrl: null };
    const mu = new URL(magicUrl);
    const verified = await fetch(`${BASE}${mu.pathname}${mu.search}`, {
      method: "GET",
      redirect: "manual",
      headers: { origin: BASE },
    });
    storeCookies(verified, targetJar);
    return { status: linkRes.status, magicUrl };
  }

  try {
    await waitForReady(dev);
    console.log("-- wrangler dev ready\n");

    // 1. anonymous pages
    const splash = await page("/");
    step("anon / → 200 splash", splash.status === 200, `status ${splash.status}`);
    step("splash carries the wordmark + tagline", splash.html.includes("Brainz") && splash.html.includes("shared brain"));
    step("splash links to brownmatter.ai", splash.html.includes("https://brownmatter.ai"));
    step("splash has sign-in and sign-up CTAs", splash.html.includes("/login") && splash.html.includes("/signup"));

    const guarded = await page("/dashboard");
    step("anon /dashboard redirects to /login", guarded.status === 302, `status ${guarded.status}`);
    step(
      "guard preserves ?next=",
      (guarded.location ?? "").includes("/login?next=%2Fdashboard"),
      guarded.location ?? "(none)",
    );

    const login = await page("/login");
    step(
      "anon /login → 200, passwordless single email form (no password field)",
      login.status === 200 &&
        login.html.includes("Sign in") &&
        login.html.includes('type="email"') &&
        !login.html.includes('type="password"'),
    );

    // 2. passwordless magic-link sign-in → session cookie. In wrangler dev the
    // send_email binding is stubbed by miniflare, so the app uses
    // MailChannelsMailer, which sends a raw-MIME EmailMessage; miniflare writes
    // it to a temp .eml file and logs that path — read the .eml for the verify
    // URL. (If a build ever runs DevMailer instead, its stderr
    // "[DevMailer] …: <url>" line works too.)
    const email = `e2e-ui-${Date.now()}@example.com`;
    const signIn = await signInViaMagicLink(email, jar);
    step("magic-link request returns 200", signIn.status === 200, `status ${signIn.status}`);
    step("captured the sign-in link from the mailer", Boolean(signIn.magicUrl), (signIn.magicUrl ?? "").slice(0, 50));
    step("following the link signs in (session cookie)", jar.size > 0, `${jar.size} cookie(s)`);

    if (process.env.E2E_UI_ONLY === "decisions") return await decisionsJourney();

    // 3. signed-in redirects + empty dashboard
    const home = await page("/");
    step("signed-in / redirects to /dashboard", home.status === 302 && home.location === "/dashboard", `${home.status} → ${home.location}`);
    const loginAuthed = await page("/login");
    step("signed-in /login redirects away", loginAuthed.status === 302, `status ${loginAuthed.status}`);

    const emptyDash = await page("/dashboard");
    step("empty dashboard teaches", emptyDash.status === 200 && emptyDash.html.includes("Create your first vault"));

    // 4. create vault + concepts via REST
    const vaultRes = await api("POST", "/api/vaults", { body: { name: "UI Vault" } });
    step("create vault → 201", vaultRes.status === 201, `status ${vaultRes.status}`);
    const vault = vaultRes.json;
    step("vault slug derived", vault?.slug === "ui-vault", vault?.slug);

    const c1 = await api("POST", `/api/vaults/${vault.id}/concepts`, {
      body: {
        id: "auth-system",
        title: "Auth System",
        type: "feature",
        tags: ["auth"],
        body: "Sessions and tokens. See [[missing-note]].",
      },
    });
    const c2 = await api("POST", `/api/vaults/${vault.id}/concepts`, {
      body: {
        title: "User Model",
        type: "concept",
        body: "Canonical user record; credentials live in [[auth-system]].",
      },
    });
    step("create concepts → 201", c1.status === 201 && c2.status === 201, `${c1.status}/${c2.status}`);

    // 5. dashboard lists the vault
    const dash = await page("/dashboard");
    step("dashboard lists the vault", dash.status === 200 && dash.html.includes("UI Vault") && dash.html.includes("ui-vault"));

    // 6. vault workspace SSR
    const ws = await page("/v/ui-vault");
    step("/v/ui-vault → 200", ws.status === 200, `status ${ws.status}`);
    step("workspace SSR carries the vault name", ws.html.includes("UI Vault"));
    step("workspace SSR carries stats (2 concepts)", ws.html.includes("2 concepts"), "expected '2 concepts' in stats bar");
    step(
      "workspace SSR inventories concept titles",
      ws.html.includes("Auth System") && ws.html.includes("User Model"),
    );
    step("keyword-only badge shown (no Workers AI locally)", ws.html.includes("keyword-only"));
    step("pending edge target counted", ws.html.includes("1 pending"));
    step("workspace links to the board", ws.html.includes("/v/ui-vault/board"));

    // 6b. Kanban board SSR (columns + a task card)
    const taskRes = await api("POST", `/api/vaults/${vault.id}/tasks`, {
      body: {
        title: "Ship the board",
        body: "Build the Kanban view.",
        tags: ["high"],
        domain: "auth-system",
        codeAreas: ["apps/cloud/src/routes/(app)/v/[slug]/board/**"],
      },
    });
    step("create task via REST → 201", taskRes.status === 201, `status ${taskRes.status}`);
    const board = await page("/v/ui-vault/board");
    step("/v/ui-vault/board → 200", board.status === 200, `status ${board.status}`);
    step(
      "board SSR renders the Open · Taken columns (Done hidden until Show done) and the orphan/done toggles",
      board.html.includes(">open<") &&
        board.html.includes(">taken<") &&
        board.html.includes('data-testid="show-done-toggle"') &&
        board.html.includes('data-testid="orphans-toggle"'),
    );
    step("board SSR renders the task card", board.html.includes("Ship the board"));
    step("board SSR carries the group-by control", board.html.includes("Group by"));

    // A concept-linked task exercises the graph→lane path: the board load pulls
    // the concept graph (source of lane labels / card titles) alongside tasks,
    // and the client then keeps it fresh via a low-cadence graph re-fetch.
    const linkedTask = await api("POST", `/api/vaults/${vault.id}/tasks`, {
      body: {
        title: "Rework auth flow",
        body: "Touches the auth concept.",
        tags: ["medium"],
        domain: "auth-system",
      },
    });
    step("create concept-linked task via REST → 201", linkedTask.status === 201, `status ${linkedTask.status}`);
    const board2 = await page("/v/ui-vault/board");
    step("board SSR renders after loading the concept graph", board2.status === 200, `status ${board2.status}`);
    step("board SSR renders both task cards", board2.html.includes("Ship the board") && board2.html.includes("Rework auth flow"));

    // 6c. Burndown panel: an iteration with dates, a task assigned to it via
    // the concept PUT (what the board's iteration picker sends), a take +
    // complete, then the REST burndown and the SSR panel.
    await burndownJourney(vault.id, linkedTask.json);

    // 6d. Epics: the epic type, create_task's epic, the epic-grouped board
    // (lanes with status columns + roll-up), re-parenting, burndown scope.
    await epicJourney(vault.id);

    // 6e. Feature tree: /v/[slug]/features over the same epics and tasks,
    // and the board's ?scope= subtree filter behind "Show on board".
    await featuresJourney();

    // 6f. Lane badge: a runner's set_lane state shows on the board card.
    await laneJourney(vault.id);

    // Dashboard shows the open-task count, linked to the board, now that
    // open tasks exist: the count must be at least one.
    const dash2 = await page("/dashboard");
    const openLink = dash2.html.match(/<a[^>]*data-testid="open-tasks"[^>]*>/)?.[0] ?? "";
    const openCount = Number(openLink.match(/data-count="(\d+)"/)?.[1] ?? 0);
    step(
      "dashboard links a non-zero open-task count to the board",
      openCount >= 1 && openLink.includes('href="/v/ui-vault/board"'),
      `count ${openCount}`,
    );

    // 7. settings SSR (+ a key created via REST shows up)
    const keyRes = await api("POST", `/api/vaults/${vault.id}/keys`, { body: { name: "ui-e2e-key" } });
    step("create key → 201 with bz_ plaintext", keyRes.status === 201 && keyRes.json?.key?.startsWith("bz_"), `status ${keyRes.status}`);

    const settings = await page("/v/ui-vault/settings");
    step("/v/ui-vault/settings → 200", settings.status === 200, `status ${settings.status}`);
    step("settings SSR has API keys + danger zone", settings.html.includes("API keys") && settings.html.includes("Danger zone"));
    step("settings lists the created key by name + prefix", settings.html.includes("ui-e2e-key") && settings.html.includes(keyRes.json.keyPrefix));
    step("settings shows the MCP setup snippets", settings.html.includes("https://brainz.brownmatter.ai/mcp") && settings.html.includes("claude mcp add"));
    step("settings teaches onboard as step 1", settings.html.includes("onboard"));
    await dreamingJourney(vault.id, settings.html);

    // 8. unknown slug 404s
    const missing = await page("/v/never-created");
    step("/v/<unknown-slug> → 404", missing.status === 404, `status ${missing.status}`);

    // 9. settings never leaks the plaintext key into SSR (prefix only), and
    // teaches onboarding.
    step(
      "settings SSR never contains the plaintext bz_ key",
      !settings.html.includes(keyRes.json.key),
      `key prefix shown: ${keyRes.json.keyPrefix}`,
    );
    step(
      "settings SSR mentions the onboard tool",
      settings.html.includes("onboard"),
    );

    // 10. anon auth pages: signup SSR. (/claim/[token] — the Wave G claim
    // approval page — is exercised end-to-end in e2e.mjs, where a real
    // emailed token exists.)
    const signupPage = await page("/signup", { cookie: false });
    step(
      "anon /signup → 200 with the signup form",
      signupPage.status === 200 && signupPage.html.includes("Sign up"),
      `status ${signupPage.status}`,
    );

    // 11. UI tenancy: a second user's session gets a 404 for user A's
    // workspace slug — same as a slug that never existed. User B is minted the
    // passwordless way (fresh magic link → own cookie jar); email+password
    // sign-up is gone.
    const jarB = new Map();
    const signInB = await signInViaMagicLink(`e2e-ui-b-${Date.now()}@example.com`, jarB);
    step(
      "second user signs in via magic link → own session cookie",
      Boolean(signInB.magicUrl) && jarB.size > 0,
      `status ${signInB.status}, ${jarB.size} cookie(s)`,
    );
    const cookieB = [...jarB.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const crossWorkspace = await fetch(`${BASE}/v/ui-vault`, { headers: { cookie: cookieB }, redirect: "manual" });
    step("user B's session on A's /v/ui-vault → 404", crossWorkspace.status === 404, `status ${crossWorkspace.status}`);
    const crossSettings = await fetch(`${BASE}/v/ui-vault/settings`, { headers: { cookie: cookieB }, redirect: "manual" });
    step("user B's session on A's settings page → 404", crossSettings.status === 404, `status ${crossSettings.status}`);
    const dashB = await fetch(`${BASE}/dashboard`, { headers: { cookie: cookieB } });
    const dashBHtml = await dashB.text();
    step(
      "user B's dashboard never lists A's vault",
      dashB.status === 200 && !dashBHtml.includes("UI Vault"),
      `status ${dashB.status}`,
    );

    // 12. The decision inbox across two vaults, on a phone-sized viewport.
    await decisionsJourney();

    // 13. OAuth consent with more than 5 vaults: search-and-select, "+ New
    // vault" above Allow, and a single submit (SPEC-CLOUD.md "Authorization").
    await consentJourney();
  } catch (err) {
    step("journey completed without exceptions", false, err instanceof Error ? err.message : String(err));
    if (devLog) console.error("\n---- wrangler dev log (tail) ----\n" + devLog.slice(-4000));
  } finally {
    dev.kill("SIGTERM");
    pushService.close();
    if (process.env.E2E_UI_ONLY) {
      console.log(`\n== UI E2E (${process.env.E2E_UI_ONLY} only): ${passed} passed, ${failed} failed ==`);
      process.exit(failed > 0 ? 1 : 0);
    }
  }

  console.log(`\n== UI E2E: ${passed} passed, ${failed} failed ==`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
