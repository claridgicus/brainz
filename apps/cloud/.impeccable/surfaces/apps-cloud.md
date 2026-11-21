---
version: 1
slug: "apps-cloud"
primary_target: "apps/cloud"
related_targets: ["apps/marketing"]
---

## Scope

Brand overhaul across `apps/cloud` (Operate: shell, dashboard, graph workspace, board, burndown, features, settings, auth, OAuth consent, public share, emails) and `apps/marketing` (Persuade: landing, docs, legal). Direction pinned by James: C · Autopsy Plate (decision-brand-direction-autopsy-plate). Code-led (no image generation in this session); decision mocks in `.impeccable/mocks/c-*.png` are the critique reference.

## Direction contract

THESIS: Brainz is a lab bench for product knowledge: the specimen (your product) pinned to a gridded plate, labelled in condensed caps, with the brand joke owning one loud pink field. Refuses the category default of violet-on-near-black dev-tool chrome and the soft rounded SaaS card grid.

OWN-WORLD: Cool grey ground (#ececea light / #0f0f0e dark), near-black ink, hairline shared-border grids, 2px radii, no shadows except overlays. Brain pink (#e2457a) as a committed field: the app top bar and the marketing hero; ink tabs on it. Mark pink = selection/knowledge, mark green = live agent work. Archivo condensed uppercase for headings, Archivo for UI, Martian Mono only for ids, slugs, counts and code. Uppercase bold sans buttons.

STORY: The visitor sees their product's knowledge as a working specimen (graph, board, roll-ups), understands agents and humans share one brain, and starts free / gets back to work.

FIRST VIEWPORT: App: 52px pink top bar (mark + BRAINZ wordmark, vault crumb, ink-active tabs, search, avatar), then the working surface on the grey ground: graph canvas on a 32px plate grid with a 420px side panel; dashboard as a shared-border vault tray with a condensed caps VAULTS heading. Marketing: full pink hero, condensed caps headline at ~118px across the left half, Start free (ink) + docs (outline), CLI line; dark product panel with the live graph on the right.

FORM: Autopsy Plate, option C of the first round (A Specimen, B Night Shift). James then asked for the concept roll (seed key 7a0f2484, operate): it assigned a transit network-map direction, which he declined in his own words; he kept Autopsy Plate and asked for a vault-centred radial graph, choosing the domain-sector styling, to be built in a separate lane. All recorded in decision-brand-direction-autopsy-plate. This lane ships the force layout in Autopsy Plate; reference mocks for the radial lane are in apps/cloud/.impeccable/references/radial-graph/.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Signature interaction

Selecting a concept draws its edges in signal pink with a pink selection ring; live lanes (`takenBy`) carry a green pulse dot everywhere they appear (board cards, side panel, dashboard "N lanes live"). The vault crumb and the view tabs live on the pink bar, the current view in solid ink. On the pink bar the brain mark sits on an ink tile, because a pink brain on the pink field disappears. Motion: one ease-out (cubic-bezier(.2,.8,.2,1)) at 140ms for state changes; reduced-motion collapses it.

## Unresolved

Accepted risk: the pink bar on every working screen may tire; revisit after use.
