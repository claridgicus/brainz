# Testing — the pre-deploy gate

**One command is the mandatory gate:** `npm run test:all` (repo root, runs
`scripts/test-all.mjs`). Deploys are wired to it: both `apps/cloud` and
`apps/marketing` have npm `predeploy` hooks, so **`npm run deploy` cannot
proceed if the gate fails** (npm runs `predeploy` automatically before
`deploy`). CI (`.github/workflows/ci.yml`) runs the same gate on every
pull request and every push to main, cut into four parallel jobs:
`npm run test:all -- --group <static|unit|e2e|graph>` (the groups are in
`scripts/gate-steps.mjs`; every step is in exactly one group and the matrix
runs them all, which `scripts/gate.test.mjs` checks). Each job uses the Node
major in the root `.nvmrc` (the current LTS, also every package's
`engines`) and `npm ci`; the `test-all` job is green only when every group
is. A newer push to a PR cancels its older run; main's runs never cancel.
The script stops with a clear message on an older Node.

## What the gate runs (in order, fail-fast)

| # | Step | Command |
|---|------|---------|
| 1 | typecheck | `npm run typecheck --workspaces --if-present` (tsc for packages; apps/cloud's typecheck IS `svelte-check`) |
| 2 | unit tests | `npm test` for engine, contracts, core, mcp-server, cli, web, cloud (vitest) |
| 3 | svelte-check | `npm run check -w brainz-marketing` (cloud's ran in step 1) |
| 4 | build | `npm run build --workspaces --if-present` (cloud: vite build + VaultDO worker patch) |
| 5 | marketing check-build | `npm test -w brainz-marketing` — post-build assertions over `build/` |
| 6 | cloud backend E2E | `npm run e2e -w @brainz/cloud` (`scripts/e2e.mjs` vs `wrangler dev --local`) |
| 7 | cloud UI E2E | `node scripts/e2e-ui.mjs` with `E2E_UI_SKIP_BUILD=1` (reuses step 4's build) |
| 8 | cloud graph E2E | `npm run e2e:graph -w @brainz/cloud` (Graph.svelte on the bench harness, headless Chrome) |

Steps that share nothing they write run at the same time (`parallel` in
`scripts/gate-steps.mjs`): core's unit tests beside the other unit and
integration tests, and the backend E2E beside the UI E2E. Each prints its
output whole when it ends. The graph E2E likewise cuts its checks into parts, each in its own Chrome: the frame budgets
alone, then the rest at the same time (`E2E_GRAPH_PART=<name>` runs one part).

Any red step exits non-zero and prints a step-by-step summary; later steps
show as skipped. `apps/marketing`'s `predeploy` runs the scoped subset
(`--scope marketing`: check → build → check-build); `apps/cloud`'s runs the
full gate.

**E2E prerequisites are self-contained.** Both E2E scripts apply D1
migrations to a scratch `--persist-to` dir and boot their own
`wrangler dev --local`, so no state leaks between runs and no Cloudflare
login is needed. Each picks its port itself: 8788 (backend) / 8791 (UI), or
the next free one above when something else holds it, and prints the one it
used (`E2E_PORT` / `E2E_UI_PORT` only move the starting point). The port is
claimed with a lock file in the temp dir until the run exits, so two runs on
one box that start together never pick the same port before their wrangler
binds it. If `apps/cloud/.dev.vars` is missing, the
gate writes a minimal one containing only `BETTER_AUTH_SECRET` —
deliberately **no `BETTER_AUTH_URL` line**, so Better Auth infers the base
URL from the wrangler-dev origin. An existing `.dev.vars` is left untouched.

## The browser tools (never silently skipped)

The cloud UI E2E drives a real browser through
[`agent-browser`](https://www.npmjs.com/package/agent-browser), and the graph
E2E drives headless Chrome. A missing tool **fails** the run with an
install hint; it never passes with fewer steps. `test:all` checks for
agent-browser and a launchable Chrome before it starts.

agent-browser is an `apps/cloud` devDependency (pinned in the lockfile), so
`npm install` / `npm ci` provides it under the repo's Node (the `.nvmrc`
major, 26) on any box; the scripts run the repo's copy
(`node_modules/.bin/agent-browser`) and fall back to one on PATH. Its Chrome
is not an npm package: the preflight (`scripts/e2e-preflight.mjs`, run by
`test:all` and the UI E2E) launches it headless, and when that fails runs
`agent-browser install` once, which caches Chrome in
`~/.agent-browser/browsers`. The graph E2E uses a system Chrome when there
is one, else that cached Chrome; when agent-browser launched a Chrome the
graph E2E can't see (Playwright's or Puppeteer's cache), it runs
`agent-browser install` itself so the two always agree. By hand:

```sh
nvm use                          # the repo's Node (.nvmrc)
npm install                      # brings agent-browser
npx agent-browser install        # its Chrome (Debian/Ubuntu: --with-deps adds system libs)
```

If Chrome still can't launch, it is missing system libraries: the error
names them (Amazon Linux 2023 / RHEL `dnf` packages, or `--with-deps` on
Debian/Ubuntu).

`E2E_UI_ALLOW_SKIP=1` lets `scripts/e2e-ui.mjs` / `e2e-graph.mjs` run
without their browser, loudly, for a local run that knowingly proves less.
CI never sets it, and the gate fails such a run anyway (below).

**Step-count floor.** `test:all` reads each E2E suite's "N passed" line and
fails the gate when it is below that suite's minimum in
`scripts/e2e-baseline.json`, so a section that skips itself (a missing tool,
an early return) can't report green. Adding steps? Raise the minimum in the
same commit.

## Current counts

The E2E rows are the floors in `scripts/e2e-baseline.json` (2027-01-01);
the unit rows date from the passwordless-auth gate.

| Suite | Count |
|-------|------:|
| packages/engine (vitest) | 62 |
| packages/contracts (vitest) | 45 |
| packages/core (vitest) | 48 |
| packages/mcp-server (vitest) | 30 |
| packages/cli (vitest) | 29 |
| packages/web (vitest) | 21 |
| apps/cloud unit (vitest) | 95 |
| **unit total** | **330** |
| cloud backend E2E steps | 413 |
| cloud UI E2E steps (with the browser sections) | 156 |
| cloud graph E2E steps | 127 |
| marketing check-build | 1 script |

What the new tests add:

- **engine** — `assembleContext` edge cases (depth clamping, exact-budget
  boundary, the `Code areas:` line counting toward truncation, product
  filtering of product-less nodes, pending-node traversal dedupe);
  `validateGraph` mixed errors+warnings, per-edge warnings, target-only
  checking.
- **core** — `createEmbedder` unit tests with mocked `fetch`: provider
  selection (`none`/unknown/missing-creds/`local`-not-installed → `null`),
  the Workers-AI HTTP contract (URL/auth/body), batch chunking with order
  preservation, and the non-2xx / `success:false` / count-mismatch error
  paths.
- **contracts** — registry integrity: tool names unique across
  `MCP_TOOLS` + `PUBLIC_MCP_TOOLS`; every tool's input/output schema parses a
  realistic sample and rejects wrong-typed payloads; REST schemas
  (vault/keys/search/related/context/concepts/error envelope) and CLI
  `--json` schemas round-trip shipped shapes; query-param coercion bounds.
- **cloud unit** — MCP handler error paths: `link_concepts` happy + DO-404,
  `get_related` 404 and 500 (both `isError`, never protocol errors), DO
  failures on `upsert_concept`/`vault_stats`, `get_context` ids-passthrough
  with footer mirroring the bundle's truncation numbers, empty-`ids` rejection.
- **cloud backend E2E** — **tenancy probes** (the load-bearing additions): a
  second user (minted the passwordless way — a fresh magic link followed into
  its own cookie jar) gets **404** on all 15 read/write routes against user A's
  vault, A's data provably survives the probes, B cannot revoke A's key; bearer
  keys are data-plane-only (PATCH/DELETE vault, key management → 401) and stay
  404 on the owner's *other* vault; anonymous data-plane requests → 401. Plus
  validation failures for every parse boundary (12 × 400, 2 × 409, non-JSON
  body) and vault/concept lifecycle (PATCH rename, slug clash 409, DELETE →
  204 → 404).
- **cloud UI E2E** — settings SSR never leaks the plaintext `bz_` key and
  mentions the onboard tool; anon `/signup` SSR; UI tenancy: user B (also
  minted via magic link) gets 404 on A's `/v/[slug]` and settings pages, and
  B's dashboard never lists A's vault.

All tenancy probes **pass** — vault isolation behaves as specified, so there
are no failing requirement-documenting tenancy tests to report.

## Known failing / xfail tests (intentional)

None. (The concept-list-query filter bug — `GET /api/vaults/:id/concepts?type=…`
previously inlined the original 6 concept types and rejected the v3 ontology
types — **is now fixed**: `concept-list-query.ts` uses `conceptTypeSchema` from
`@brainz/contracts`, and `concept-list-query.test.ts` asserts every
`CONCEPT_TYPES` entry is a valid filter as a plain passing test.)

## Known gaps (not closed, and why)

- **Magic-link / signup rate-limit window roll-over** — needs clock control
  inside `wrangler dev`; the exact per-hour boundaries (5/email and 20/IP for
  magic-link requests, 5/IP for signups) are unit-tested, and the 6th-request
  / 6th-signup rejections are E2E-tested within one window. The magic link's
  single-use property is covered E2E (second follow mints no session).
- **Embeddings "ready" path in cloud E2E** — Workers AI requires a
  Cloudflare login even in local dev; the E2E asserts the graceful
  keyword-only degradation instead. The "ready" path is unit-tested in core
  with a mocked fetch (`packages/core/test/vault.test.ts`, `embeddings.test.ts`).
- **Client-side interactivity** — the UI E2E asserts SSR HTML over HTTP (no
  browser dependency, per the no-new-deps constraint), so canvas graph
  interactions, copy-to-clipboard, and client-side form flows are untested.
- **VaultDO internals** — exercised only through the live wrangler-dev E2E;
  there is no Workers-runtime unit harness (would need `@cloudflare/vitest-pool-workers`,
  a new dev dependency).
- **GitHub OAuth** — needs real OAuth app credentials; only the
  enabled-when-configured wiring exists.
- **Observation (not a bug):** the vault workspace UI does not surface
  onboarded state anywhere; only the settings page mentions the `onboard`
  tool. If SPEC-CLOUD wants an onboarding badge in the workspace, that is UI
  work + a new SSR assertion.
- **Domain strings are asserted in tests**: marketing `check-build.mjs` pins
  `https://brainz.brownmatter.ai/...` CTA URLs (and fails if the retired
  `brain.brownmatter.ai` host reappears), and the cloud settings SSR test
  asserts the MCP snippet URL. If the app moves domains again, those
  assertions must move with the code in the same commit or the gate goes red —
  which is exactly the point.
