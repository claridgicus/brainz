---
name: Brainz
description: Product-knowledge graph for agent orchestration. Brainz app (apps/cloud, Operate) and brownmatter.ai (apps/marketing, Persuade) share one system.
colors:
  plate: "#ebebe8"
  plate-deep: "#f8f8f6"
  plate-raised: "#f8f8f6"
  plate-overlay: "#e1e1de"
  plate-popover: "#ffffff"
  plate-grid: "#e2e2df"
  hairline: "#d0cfcb"
  hairline-strong: "#84837e"
  ink: "#111111"
  ink-dim: "#53524e"
  ink-faint: "#6b6a65"
  ink-hover: "#2b2b29"
  shell-pink: "#e2457a"
  shell-dim: "#260812"
  shell-tab-ink: "#f5a9c3"
  signal-pink: "#b8285a"
  live-green: "#3d6b0c"
  ok: "#1d7a4a"
  warn: "#8a5a00"
  danger: "#b8232b"
  st-done: "#2c5bc7"
  st-empty: "#b9b8b3"
  edge: "#c4c3be"
  node-concept: "#6d4fd8"
  node-feature: "#16855a"
  node-decision: "#a05f00"
  node-constraint: "#c8333f"
  node-pattern: "#0a7a93"
  node-glossary: "#c2357d"
  node-domain: "#2f62d6"
  node-workflow: "#bf5212"
  node-story: "#577f10"
  node-spec: "#0d7f72"
  node-task: "#86650a"
  node-iteration: "#4f55d0"
  node-milestone: "#a23bb8"
  node-epic: "#c2364f"
  node-pending: "#85827a"
  plate-dark: "#0f0f0e"
  plate-deep-dark: "#0b0b0a"
  plate-raised-dark: "#181817"
  plate-overlay-dark: "#242422"
  plate-popover-dark: "#1e1e1c"
  plate-grid-dark: "#171716"
  hairline-dark: "#2b2a28"
  hairline-strong-dark: "#6a6863"
  bone: "#f1f0ec"
  bone-dim: "#a6a39c"
  bone-faint: "#8d8a84"
  signal-pink-dark: "#f27aa3"
  live-green-dark: "#b5d94a"
  ok-dark: "#4fd39a"
  warn-dark: "#f2c14e"
  danger-dark: "#f2787d"
  st-done-dark: "#78a6ff"
  st-empty-dark: "#3a3936"
  edge-dark: "#34322f"
  node-concept-dark: "#a594f9"
  node-feature-dark: "#4fd39a"
  node-decision-dark: "#f2c14e"
  node-constraint-dark: "#f2787d"
  node-pattern-dark: "#45c8e6"
  node-glossary-dark: "#f08cbf"
  node-domain-dark: "#78a6ff"
  node-workflow-dark: "#f5965a"
  node-story-dark: "#b5d94a"
  node-spec-dark: "#3fd0bd"
  node-task-dark: "#e0a43a"
  node-iteration-dark: "#8f95ff"
  node-milestone-dark: "#e48af5"
  node-epic-dark: "#ff8aa0"
  node-pending-dark: "#7f7c75"
typography:
  display-hero:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(56px, 7.2vw, 104px)"
    fontWeight: 850
    lineHeight: 0.84
    letterSpacing: "0"
    fontVariation: "'wdth' 62"
  display:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "44px"
    fontWeight: 800
    lineHeight: 0.98
    letterSpacing: "0"
    fontVariation: "'wdth' 74"
  headline:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "26px"
    fontWeight: 800
    lineHeight: 0.98
    fontVariation: "'wdth' 74"
  title:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "18px"
    fontWeight: 800
    lineHeight: 1.1
    fontVariation: "'wdth' 82"
  body:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0.07em"
  control:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.06em"
  mono:
    fontFamily: "Martian Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.2
    fontVariation: "'wdth' 85"
rounded:
  sm: "2px"
  lg: "3px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "16px"
  lg: "20px"
  xl: "32px"
  section: "96px"
components:
  button-default:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.control}"
    rounded: "{rounded.sm}"
    padding: "10px 14px"
  button-default-hover:
    backgroundColor: "{colors.plate-overlay}"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.plate-deep}"
    typography: "{typography.control}"
    rounded: "{rounded.sm}"
    padding: "10px 14px"
  button-primary-hover:
    backgroundColor: "{colors.ink-hover}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-dim}"
    rounded: "{rounded.sm}"
    padding: "10px 14px"
  button-danger:
    backgroundColor: "transparent"
    textColor: "{colors.danger}"
    rounded: "{rounded.sm}"
    padding: "10px 14px"
  input:
    backgroundColor: "{colors.plate-deep}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "9px 11px"
  card:
    backgroundColor: "{colors.plate-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "20px"
  badge:
    backgroundColor: "transparent"
    textColor: "{colors.ink-dim}"
    typography: "{typography.mono}"
    rounded: "{rounded.sm}"
    padding: "3px 6px"
  shell-bar:
    backgroundColor: "{colors.shell-pink}"
    textColor: "{colors.ink}"
    height: "52px"
    padding: "0 16px 0 12px"
  shell-tab-active:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.shell-tab-ink}"
    rounded: "{rounded.sm}"
    padding: "9px 10px"
---

# Design System: Brainz

Token sources: `apps/cloud/src/app.css` (full set, app) and `apps/marketing/src/app.css` (subset, same values). The frontmatter keys are descriptive names; the CSS custom property for each is given in prose. `*-dark` keys are the dark-theme values of the same property.

## Overview

**Creative North Star: "Autopsy Plate"**

The product's knowledge is a specimen pinned to a gridded lab plate: a cool grey ground, near-black ink, hairline shared-border grids, 2px corners, condensed uppercase headings, and one loud field of brain pink. The brand joke (a half-eaten zombie brain mark) is played straight against a precise, flat UI. Working screens are dense and calm; the pink field carries the identity so the content surfaces do not have to.

Light and dark are both first-class. Light values sit on `:root`. Dark applies under `prefers-color-scheme: dark` unless `<html data-theme="light">`, and always under `<html data-theme="dark">`. The app's theme toggle (`ThemeToggle.svelte`) cycles Auto / Light / Dark and persists the choice in `localStorage["brainz-theme"]` (Auto removes the key and the attribute). Marketing follows the OS only. The pink field and the ink tile are identical in both themes.

The system rejects violet-on-near-black dev-tool chrome and the soft rounded SaaS card grid. factory.com was a past style reference only; nothing of it (logo, wordmark, copy, imagery, fonts) is used.

**Key Characteristics:**
- Cool grey plate, near-black ink, hairline borders; flat at rest.
- One committed pink field per surface (app top bar, marketing hero and nav), ink only on it.
- Archivo condensed heavy caps for headings; Archivo for UI; Martian Mono for data only.
- Two state hues from the mark: pink = selection / knowledge links, green = live agent work.
- 2px radii, shared-border trays, shadows only on floating overlays.
- A 32px hairline plate grid behind pan/zoom graph canvases.

## Colors

A neutral grey-and-ink plate with one saturated pink field and a small set of tokenised state hues; every text and node colour meets WCAG AA on its surface in both themes.

### Primary
- **Brain Pink Field** (`--shell`): the app top bar, the marketing hero and nav, demo clip backdrops and email header bands. Same value in both themes. Text on it is always ink (`--shell-ink`), secondary text `--shell-dim`, hover wash `rgb(17 17 17 / 0.1)`.
- **Signal Pink** (`--accent`; light `signal-pink`, dark `signal-pink-dark`): links, focus outlines, selected graph edges and the node selection ring, wiki-link tints (`--accent-soft`). Never a fill for large areas.

### Secondary
- **Live Green** (`--live`, `--live-soft`): agent working. Taken tasks, live lane badges, the pulsing live dot. Used nowhere else.

### Tertiary
- **State set** (`--st-open` = warn, `--st-taken` = live, `--st-done`, `--st-blocked` = danger, `--st-empty`, `--st-not-started`): task lifecycle and feature-tree roll-ups (board, burndown, features, dashboard strip). `--ok`, `--warn`, `--danger` (+ `--danger-soft`) for system feedback.
- **Graph node palette** (`--node-<type>`, 14 built-in types + `pending`): one hue per concept type, each at least 4:1 on its theme's canvas (`--bg-deep`). Light hues are deep; dark hues are pastel. `graph-data.ts` `paintColor()` maps a registry colour equal to the seeded default to `var(--node-<key>)`, so built-ins retheme; a user-chosen custom colour passes through unchanged.

### Neutral
- **Plate** (`--bg`): page ground.
- **Plate Deep** (`--bg-deep`): graph canvas, inputs, recessed wells, `pre`.
- **Plate Raised** (`--bg-raised`): cards, panels, side panes (equals Plate Deep in light).
- **Plate Overlay** (`--bg-overlay`): hovers, inline code, table heads.
- **Plate Popover** (`--bg-popover`): menus, modals, tooltips.
- **Plate Grid** (`--grid`): the 32px canvas grid lines.
- **Hairline** (`--border`) and **Hairline Strong** (`--border-strong`, >= 3:1, for control boundaries).
- **Ink / Bone** (`--text`, `--text-dim`, `--text-faint`): ink in light, bone in dark.
- **Edge** (`--edge`): unselected graph edges; `--node-ring` is the gap ring around node discs (equals the canvas).

Marketing aliases the same values: `--bg-card` = Plate Raised, `--bg-tile` = Plate Overlay, `--rule` = ink (bone in dark), `--btn-primary` = ink (bone in dark), `--ink` = #111111 in both themes for code panels.

### Named Rules
**The Ink On Pink Rule.** Anything placed on the pink field is ink (#111111) or `--shell-dim`. No white, no grey, no signal pink on pink. Primary buttons on pink are ink with pink text.

**The Two Mark Colours Rule.** Pink means selected / linked knowledge; green means an agent is working right now. Do not use either for decoration or generic success/brand emphasis.

**The Tokenised Paint Rule.** Every built-in graph, state and surface colour paints through a CSS custom property so both themes (and future layouts) inherit it. Literal hex is reserved for user-chosen type colours and theme-invariant ink/pink.

## Typography

**Display Font:** Archivo, variable width 62-125% and weight 100-900 (fallback ui-sans-serif, system-ui)
**Body Font:** Archivo at 100% width
**Label/Mono Font:** Martian Mono, variable width 75-112.5% (fallback ui-monospace, Menlo)

Both are SIL OFL 1.1, self-hosted from `/fonts/*.woff2` with licenses beside the files; no external font requests.

**Character:** Condensed heavy caps read as specimen labels; the same family at normal width keeps UI copy quiet. Mono is for machine data so humans can tell agent-produced identifiers apart at a glance.

### Hierarchy
- **Display hero** (850, `clamp(56px, 7.2vw, 104px)`, 0.84, width 62%): marketing hero headline only. Marketing section titles use `clamp(44px, 7vw, 88px)` at width 70%.
- **Display** (800, 44px, 0.98, width `--display-stretch` 74%, uppercase): app h1; dashboard h1 runs `clamp(40px, 7vw, 64px)`.
- **Headline** (800, 26px, 0.98, width 74%, uppercase): h2, modal titles (24px).
- **Title** (800, 18px, 1.1, width 82%, uppercase): h3. Marketing feature/step titles 30px at width 80%.
- **Body** (400, 15px/1.55 app, 16px/1.6 marketing): sentence case, normal width. Rendered markdown 14.5px/1.68, max 68ch; marketing prose max 72ch.
- **Label** (700, 11.5px, 0.07em, uppercase, `--text-dim`): field labels, table heads, section heads (h4 is 13px/0.06em).
- **Control** (700, 12px, 0.06em, uppercase): buttons, tabs, toggles (11px small, 12.5-13.5px marketing).
- **Mono** (500, 11px, width 85-88%): ids, slugs, counts, badges, code, relation names. Code blocks 12.5px/1.6.

### Named Rules
**The Mono Is Data Rule.** Martian Mono only for ids, slugs, counts, relation names, emails and code. Never for headings, prose or buttons.

**The Caps Are Headings Rule.** Condensed caps (h1-h3, `.display`, wordmark, crumb, big counts) are for headings and figures; body copy stays sentence case at normal width.

## Layout

App shell: a 52px pink top bar (mark tile + BRAINZ wordmark, slanted-rule vault crumb, view tabs, support, user email in mono, theme toggle, outlined sign-out), then the working surface on the plate. Below 1100px the email hides; below 860px the tabs drop to a second pink row that scrolls sideways with a faded trailing edge; below 640px the crumb flexes and the theme label hides.

Graph workspace: full-bleed canvas with a toolbar row (search, type filter chips, primary action) and a right side panel up to 420px. Dashboard: max 1120px, padding 40px 24px 64px, vaults in an auto-fill `minmax(280px, 1fr)` shared-border tray. Marketing: 1200px container, 96px sections separated by hairline top borders, hero as a 7fr/5fr grid that stacks below 900px with the product panel bleeding off the right edge.

The plate grid (`--grid` lines, `background-size: 32px 32px`, on `--bg-deep`) belongs only to pan/zoom canvases: the graph (`Graph.svelte`), the feature tree canvas, and the marketing hero's product panel (which is a fixed ink panel in both themes). Static pages and cards stay plain.

Future work: the vault-centred radial graph with domain sectors and a radial/force toggle (task `radial-graph-vault-centred-layout-with-domain-sectors-and-a-radial-force-toggle`; mocks in `apps/cloud/.impeccable/references/radial-graph/`) inherits this system by painting through the same tokens: `--bg-deep` + `--grid` plate, `--node-*` discs with `--node-ring`, `--edge` lines, `--accent` selection, `--text`/`--text-dim` labels with a `--bg-deep` halo stroke. Relation strand colours (`RELATION_COLORS` in `graph-data.ts`) are currently fixed muted hex in both themes, not tokens.

## Elevation & Depth

Flat. Depth comes from tonal steps (plate, deep, raised, overlay, popover) and hairlines, not shadows. The only shadow is `--shadow-pop`, applied to floating overlays: modals, the search results popover, graph and burndown tooltips. The dark theme redefines it heavier. The live dot's pulse is a state animation, not elevation.

### Shadow Vocabulary
- **Pop** (`--shadow-pop`, light `0 10px 30px rgb(17 17 17 / 0.14), 0 1px 3px rgb(17 17 17 / 0.1)`): elements that float above the page and dismiss.

### Named Rules
**The Overlays Only Rule.** A shadow means "this floats and will go away". Cards, panels, tiles and buttons never carry one.

## Shapes

Corners are nearly square: `--radius` 2px on buttons, inputs, badges, tabs, code, the mark tile; `--radius-lg` 3px on cards and the feature canvas. Tray tiles are 0px with 1px borders overlapping by -1px so neighbours share a single hairline. Circles are reserved for node discs, status dots and the spinner. Icons (`Icon.svelte`) are drawn on a 16px grid in one 1.5px stroke with square caps and mitred joins. Pending concepts render with dashed rings (`3 3`).

## Components

### Buttons
Uppercase bold sans, flat and exact.
- **Shape:** near-square (2px).
- **Default:** transparent with a `--border-strong` outline and ink text; hover darkens the border to ink and fills `--bg-overlay`.
- **Primary:** solid `--accent-strong` (ink in light, bone in dark) with `--on-accent` text; hover `--accent-hover`. On pink: ink fill, pink text. On the marketing ink band: pink fill, ink text.
- **Ghost:** no border, `--text-dim`, hover fills `--bg-overlay`. **Danger:** `--danger` outline and text, hover `--danger-soft`. **Small:** 7px 10px, 11px.
- **Focus:** global 2px `--accent` outline, 2px offset. Transitions 140ms `cubic-bezier(0.2, 0.8, 0.2, 1)`.

### Chips / Badges
- **Badge:** mono 11px, transparent with hairline border, optional 7px colour dot (node type). Role badges: owner = ink border, editor = `--st-done` at 50%, viewer = dim.
- **Lane badge:** `--live-soft` fill, ink mono text, leading live dot pulsing every 2.4s. Used wherever a `takenBy` lane appears.
- **Graph type filter chips:** hairline boxes with the type's dot; inactive types fade.

### Cards / Containers
- **Corner Style:** 3px. **Background:** `--bg-raised`. **Border:** 1px `--border`. **Padding:** 20px app, 28px marketing. **Shadow:** none.
- **Trays:** dashboard vaults and marketing features are shared-border grids (0 gap, 0 radius, one hairline between tiles), not floating cards.

### Inputs / Fields
- **Style:** `--bg-deep` fill, 1px `--border-strong`, 2px radius, 9px 11px, 14px Archivo; textareas switch to mono 12.5px.
- **Hover:** border `--text-dim`. **Focus:** border ink plus `0 0 0 2px var(--accent-soft), inset 0 0 0 1px var(--text)`.
- **Labels:** the uppercase label style above the field, 6px gap. Errors in `--danger` 13.5px.

### Navigation
- **App:** view tabs on the pink bar in 11.5px uppercase bold ink; hover a 10% ink wash; current view solid ink (`--shell-tab`) with pink text (`--shell-tab-ink`). Vault crumb in 19px condensed caps after an 18-degree slanted ink rule.
- **Marketing:** pink nav bar continuous with the hero; ink sign-up button.

### Wordmark and Mark
The zombie half-eaten brain SVG (`Mark.svelte`, pink #F58EA8 with #C24D6F folds and #A4C93F ooze) beside BRAINZ in 21px condensed caps (850, width 78%). Wherever the mark sits on pink (app bar, demo cards, OG card) it sits on a 30px ink tile with 2px corners, because a pink brain on the pink field disappears. Emails cannot render SVG and use the brain emoji in its place. Brownmatter (the company) keeps its own emoji mark on marketing.

### Graph Canvas
Nodes are discs sized by degree (`6 + sqrt(degree) * 2.4`) in `--node-*`, ringed 1.5px in `--node-ring`, with a 14%-opacity halo. Labels 11px `--text-dim` with a `--bg-deep` paint-order stroke. Selection: edges and ring turn `--accent` (ring 2.5px, halo becomes a 1.5px accent ring at 1.25x), label goes ink bold; unrelated nodes fade. A mono stats strip and relation legend sit on `--bg-raised` panels over the canvas.

### Transactional Email
React Email components in `apps/cloud/src/lib/emails/` (shared layout `_components/brainz-email.tsx`; preview with `npm run email:preview` in `apps/cloud`). Plate ground, a 520px raised card with a hairline border, a pink header band with 🧠 on a 30px ink tile beside "BRAINZ", a condensed-caps heading, body copy, one ink primary button, a footnote, then the link again in mono under a hairline. Values mirror the light tokens and the email declares `color-scheme: light only`.

Built for desktop Outlook's Word engine, which ignores `max-width`, padding on divs and tables, `border-radius`, `font-stretch`, flex and web fonts:
- **Tables only.** Structure is `Container`/`Row`/`Column` tables; padding and background colours go on `<td>`s. Vertical gaps between blocks are fixed-height cells, not margins.
- **Fixed width.** The card is `width="520"` (Outlook obeys the attribute); a `@media (max-width: 600px)` rule makes it 100% on phones and narrows the side padding to 20px.
- **Bulletproof button.** React Email `Button` (MSO hair-space padding) inside an ink-filled cell, so Outlook still shows a solid ink block. One button per email.
- **Fonts degrade.** Archivo loads from `https://brainz.brownmatter.ai/fonts/` with `mso-font-alt: Arial`; headings fall back through `Archivo Narrow`, `Arial Narrow`, Helvetica, Arial. Condensed width and 2px corners are decoration that may drop.
- **No SVG.** The 🧠 emoji stands in for the mark.

## Do's and Don'ts

### Do:
- **Do** paint every built-in colour through its custom property (`--node-*`, `--st-*`, `--live`, `--accent`) so light and dark both work.
- **Do** keep ink (#111111) as the only foreground on the pink field, and put the mark on an ink tile there.
- **Do** use shared-border trays (0 gap, -1px overlap) for collections of tiles.
- **Do** use Martian Mono for ids, slugs, counts and code, and Archivo condensed caps for headings and big figures.
- **Do** reserve the 32px plate grid for pan/zoom canvases.
- **Do** use one easing and duration for state changes (`--ease`, `--dur` 140ms); reduced motion collapses them.
- **Do** check new node or state hues for >= 4:1 on `--bg-deep` in both themes.

### Don't:
- **Don't** add shadows to cards, panels, tiles or buttons; `--shadow-pop` is for floating overlays only.
- **Don't** round corners beyond 3px or introduce pill buttons.
- **Don't** use pink or green as decoration: pink is selection/links, green is live agent work.
- **Don't** spread pink beyond its one field per surface or use signal pink as a large fill.
- **Don't** set prose, buttons or headings in Martian Mono.
- **Don't** put small uppercase lines above headings; a heading stands alone.
- **Don't** load fonts or assets from a CDN; fonts are self-hosted.
