# brainz — notes for agents

**`SPEC.md` is the product contract.** When behavior and spec disagree, the spec wins.
**`SPEC-CLOUD.md`** extends it for `apps/cloud` (Brainz Cloud on Cloudflare).

## Layout

npm workspaces monorepo (Node >= 26, the current LTS: root `.nvmrc`, every package's `engines`, CI's setup-node; TypeScript ~6.0, ESM throughout; workspaces `packages/*` + `apps/*` + `demos`):

- `packages/engine` — `@brainz/engine`, pure platform-agnostic logic (parse, slugify, RRF/cosine, BFS, context assembly, graph validation) — no fs/sqlite/node-only APIs, must stay Cloudflare Workers-compatible
- `packages/contracts` — `@brainz/contracts`, zod source of truth for every wire shape (MCP tool registry `MCP_TOOLS`, cloud REST API, CLI `--json`); mcp-server/cli consume it — Workers-compatible like engine
- `packages/core` — `@brainz/core`, vault engine over engine (SQLite/FTS5 index, file watching, embeddings); re-exports engine's public types + `slugify`
- `packages/mcp-server` — `@brainz/mcp-server`, MCP stdio server over core (binary `brainz-mcp`)
- `packages/cli` — `@brainz/cli`, the `brainz` command (binary `dist/bin.js`)
- `packages/web` — `@brainz/web`, graph-view server + esbuild-bundled frontend (`frontend/` → `dist/public`)
- `apps/cloud` — `@brainz/cloud`, SvelteKit app deployed as ONE Cloudflare Worker (https://brainz.brownmatter.ai): dashboard + REST API + remote MCP `/mcp`. One Durable Object per vault (`VaultDO`, DO SQLite = all vault content); D1 is only the control plane (Better Auth, vault registry, hashed API keys)
- `apps/marketing` — `brainz-marketing`, the static SvelteKit site (brownmatter.ai). Its `npm test` ends with a check over `build/`, so build it first
- `examples/demo-vault` — seeded demo vault used by tests and manual verification
- `demos` — `@brainz/demos`, the screencast recorder (Playwright + ffmpeg, ported from manifold): records `apps/cloud` on the root `compose.yaml` stack into `apps/marketing/static/demos/`, embedded with `#lib/components/Demo.svelte`. `mheavy npm run demos:record`, `npm run demos:check` (CI, warn-only). See demos/README.md

### apps/cloud specifics

- **Production deploys itself**: `.github/workflows/deploy.yml` runs after every green `ci` on main (D1 backup, migrations, deploy cloud + marketing, smoke check `apps/cloud/scripts/smoke-prod.mjs`, rollback on a failed smoke). A `deploy <sha>` run that ends `success` means that sha is LIVE; `cancelled` means superseded by a newer main. Lanes never deploy; a merge orchestrator watching a landing waits for a successful deploy run whose sha contains it. Runbook: apps/cloud/README.md "Automatic deploys".
- Commands (run in `apps/cloud`): `npm run dev` (vite HMR + a sidecar wrangler dev hosting VaultDO), `npm run preview:local` (build + wrangler dev, no CF login), `npm test` (vitest), `npm run e2e` (full journey vs wrangler dev), `npm run db:generate` / `db:migrate:local` (drizzle → D1). Copy `.dev.vars.example` → `.dev.vars` and migrate before first run.
- `npm run build` = `vite build` + `scripts/patch-worker.mjs`, which appends the `VaultDO` export to the adapter-generated `.svelte-kit/cloudflare/_worker.js` (adapter-cloudflare can't export DO classes). Never edit `_worker.js` by hand; never point wrangler `main` at a source file (the adapter overwrites whatever `main` names).
- Wire shapes come from `@brainz/contracts` (`MCP_TOOLS`, `api.ts`) — REST/MCP responses must safeParse against them; don't invent shapes.
- **Adding, renaming or changing an MCP tool** updates all of these in the same commit: the registry (`packages/contracts/src/mcp.ts`), both handler maps (`packages/mcp-server/src/server.ts`, `apps/cloud/src/lib/server/mcp.ts`), `apps/cloud/static/.well-known/mcp.json` with its `mcp/server-card.json` alias, `apps/cloud/static/skill.md` (hand-written tool list and workflow), SPEC.md's tool table and the marketing docs page (`apps/marketing/src/routes/docs/+page.svelte`). `discovery.test.ts` fails when the JSON files or skill.md miss a tool; nothing checks the prose.
- Backend/UI file ownership is listed in SPEC-CLOUD.md ("File ownership") and apps/cloud/README.md.
- UI layout: splash `/` + `/login`/`/signup` (Better Auth svelte client), session-guarded `(app)` group (`/dashboard`, `/v/[slug]` graph workspace, `/v/[slug]/settings`); slugs map to vault ids via `GET /api/vaults` in `(app)/v/[slug]/+layout.server.ts`; the typed REST client is `src/lib/api.ts` (parses every response with `@brainz/contracts`); UI journey check: `node scripts/e2e-ui.mjs`.

## Commands

From the repo root:

```sh
npm install

# While iterating: only what you touched
npx tsc -b packages/cli                                   # incremental; typechecks and builds every package
npx vitest run packages/core/test/vault.test.ts           # one package test file (-t "name" for one test)
npm test -w @brainz/cloud -- src/lib/server/mcp.test.ts   # one cloud test file

# Everything
npm run build        # all workspaces
npm run typecheck
npm test             # every unit suite; builds what it needs
npm run test:all     # THE gate, same steps as CI: typecheck, unit, build, marketing check, E2E (TESTING.md)
```

Packages import each other from `dist/`, so run the `tsc -b` line after editing engine, contracts or
core and before a targeted test. `packages/web`'s tests also need `npm run build -w @brainz/web`.

Before reporting a change as done, run `npm run test:all` (marketing only:
`node scripts/test-all.mjs --scope marketing`), unless your brief names another finish step that runs it.

Packages use TypeScript **project references** (`composite: true`, `tsc -b`), so building
any package builds its workspace dependencies first — build order does not matter.

## Conventions

- ESM + NodeNext: relative imports **must** use `.js` extensions (`./vault.js`, not `./vault`).
- All ids are slugs (lowercase alnum + dashes); `slugify()` lives in engine (re-exported by core).
- Never throw raw exceptions across the MCP boundary — return `isError` content.
- Broken wiki-links are *pending* concepts: `validate` warnings, never errors.
- `.brainz/` dirs are gitignored. `index.db` is derived (safe to delete, rebuilt on `Vault.open`; in a git-backed vault it replays the branch's history; a process on another branch has its own `index-*.db`). A git-backed vault's `meta.db` is side metadata, not derived: access marks, decision acks, lane heartbeats and host fields, and the working-tree base plus hand-edit pins. Losing it is tolerated but loses those (a pending hand edit then replaces the whole note instead of merging), so don't delete it casually.
- Git-backed local vaults (`brainz migrate`, SPEC.md "Git-backed vaults"): every write goes through `Vault.#commit` (plan against the head, then lockfile CAS). Code never writes a note file or the index of a git vault directly (people's hand edits are fine: reindex commits them), and never breaks a lock file by age.

Quick smoke test: `node packages/cli/dist/bin.js validate --vault examples/demo-vault`
(expect exit 0, 2 warnings, 13 concepts, 54 edges).
