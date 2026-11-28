# Brainz — Product Knowledge Graph for Agent Orchestration

## Vision

Brainz is an Obsidian-like knowledge vault whose primary consumer is **not a human — it's an orchestrator agent**. A product's concepts (features, decisions, constraints, patterns, glossary) live as markdown notes linked into a graph. Coding agents working on a feature query Brainz over **MCP** to pull only the concepts relevant to their task — so the orchestrator's context stays clean and subagents get precise, curated product knowledge.

## Monorepo layout (npm workspaces)

```
brainz/
  package.json            # workspaces: ["packages/*"], name: "brainz-monorepo", private
  tsconfig.base.json      # strict, ES2022, NodeNext modules, composite refs
  packages/
    core/                 # @brainz/core   — vault engine (parse, index, search, graph)
    mcp-server/           # @brainz/mcp-server — MCP stdio server over core
    cli/                  # @brainz/cli    — `brainz` command
    web/                  # @brainz/web    — local graph-view web app
  examples/
    demo-vault/           # seeded example vault (a fictional SaaS product)
```

- Node >= 20, TypeScript ~5.5, ESM throughout (`"type": "module"`).
- Build: `tsc -b` per package; web frontend bundled with `esbuild`.
- Tests: `vitest` in each package. Root scripts: `build`, `test`, `typecheck`.

## Vault format

A vault is a directory:

```
my-vault/
  brainz.config.json      # { "name": "...", "embedding": { "provider": "cloudflare" | "local" | "none" } }
  concepts/               # all *.md notes, may be nested in subfolders
  .brainz/                # derived data, gitignored: index.db (SQLite)
```

### Note format

```markdown
---
id: auth-session-model        # slug; defaults to filename-without-ext; unique per vault
title: Auth Session Model
type: concept                 # concept | feature | decision | constraint | pattern | glossary
product: acme-app             # optional grouping key
tags: [auth, backend]
status: active                # active | draft | deprecated
relations:                    # optional TYPED edges (in addition to inline wiki-links)
  depends_on: [jwt-tokens]
  part_of: [auth-system]
lane:                         # tasks only, optional: orchestration lane (see Orchestration protocol)
  branch: auth-refresh
  updatedAt: "2026-11-20T08:30:00.000Z"
---

Body is markdown. Inline [[jwt-tokens]] wiki-links create edges of
relation "references". [[jwt-tokens|display text]] also supported.
```

Edge types: `references` (inline links) plus any key under `relations:` (conventional: `depends_on`, `part_of`, `constrains`, `supersedes`, `related_to`). Edges are directed; traversal may follow both directions.

## `@brainz/core` public API (exact contract — other packages import this)

```ts
// ---- types ----
export type ConceptType = "concept" | "feature" | "decision" | "constraint" | "pattern" | "glossary";
export type ConceptStatus = "active" | "draft" | "deprecated";

export interface ConceptMeta {
  id: string; title: string; type: ConceptType; status: ConceptStatus;
  product?: string; tags: string[]; filePath: string;      // absolute path
  createdAt?: string; updatedAt?: string;                  // ISO dates from frontmatter if present
}
export interface Concept extends ConceptMeta { body: string /* markdown body sans frontmatter */; }

export interface Edge { from: string; to: string; relation: string; }

export interface SearchOptions {
  query: string; mode?: "hybrid" | "keyword" | "semantic";  // default "hybrid"
  product?: string; tags?: string[]; type?: ConceptType; limit?: number; // default 10
}
export interface SearchHit { concept: ConceptMeta; score: number; snippet: string; }

export interface RelatedOptions { depth?: number /* default 1, max 3 */; limit?: number; relations?: string[]; }
export interface RelatedNode { concept: ConceptMeta; distance: number; via: Edge[]; }

export interface ContextOptions {
  query?: string;            // seed via search…
  ids?: string[];            // …or explicit seeds (at least one of query/ids)
  product?: string; depth?: number /* default 1 */;
  tokenBudget?: number;      // default 4000; approx tokens = chars/4
}
export interface ContextBundle {
  markdown: string;          // assembled, ready to inject into an agent prompt
  included: ConceptMeta[]; truncated: boolean; approxTokens: number;
}

export interface UpsertInput {
  id?: string; title: string; body: string; type?: ConceptType; status?: ConceptStatus;
  product?: string; tags?: string[]; relations?: Record<string, string[]>;
}
export interface VaultStats { concepts: number; edges: number; products: string[]; tags: string[]; byType: Record<string, number>; }

// ---- entry point ----
export class Vault {
  static open(dir: string): Promise<Vault>;   // creates dirs/config if missing, opens SQLite, reindexes stale files
  readonly dir: string;
  reindex(): Promise<void>;                    // full rebuild from markdown (source of truth)
  watch(onChange?: () => void): () => void;    // chokidar watcher, returns stop fn
  search(opts: SearchOptions): Promise<SearchHit[]>;
  getConcept(id: string): Concept | null;
  related(id: string, opts?: RelatedOptions): RelatedNode[];
  edges(): Edge[];                             // all edges (for graph view)
  listConcepts(filter?: { product?: string; type?: ConceptType; tag?: string }): ConceptMeta[];
  assembleContext(opts: ContextOptions): Promise<ContextBundle>;
  upsertConcept(input: UpsertInput): Promise<Concept>;   // writes/updates the .md file, reindexes it
  link(from: string, to: string, relation?: string): Promise<void>; // default "related_to"; edits frontmatter of `from`
  stats(): VaultStats;
  close(): void;
}
```

### Index & search internals

- SQLite via `better-sqlite3`; tables `concepts`, `edges`, FTS5 table `concepts_fts(title, body, tags)`, `embeddings(id, vector BLOB /* float32 */)`. Content hash per file to skip unchanged notes on reindex.
- **Keyword**: FTS5 bm25. **Semantic**: cosine over embeddings, computed in JS (fine ≤ ~10k nodes). **Hybrid**: reciprocal-rank-fusion of the two lists.
- Embeddings pluggable: `cloudflare` (default; Workers AI REST API `POST /accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-base-en-v1.5`, auth `Bearer CLOUDFLARE_API_TOKEN`, 768-dim — the SAME model Brainz Cloud uses, so vectors are portable between local vaults and brainz.brownmatter.ai; batch texts per request where the API allows) | `local` (`@xenova/transformers`, `Xenova/all-MiniLM-L6-v2`, lazy-loaded, fully offline) | `none`. If the configured provider fails (offline, missing `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_API_TOKEN`, absent optional package), **degrade gracefully to keyword-only** — never crash. `embeddingStatus` reflects it. (History: an `openai` provider shipped in v1 and was removed in favor of `cloudflare` — a vault config still saying `openai` should be treated as `cloudflare`-with-warning or `none`, not a crash.)
- `assembleContext`: seed nodes (search hits or ids) → expand graph to `depth` → rank (seed score, then distance) → concatenate as `## <title> (<id>)` sections until `tokenBudget`; set `truncated` if cut.

## `@brainz/mcp-server` — MCP tools (stdio, `@modelcontextprotocol/sdk`)

Env/arg: vault dir via `--vault <dir>` or `BRAINZ_VAULT` (default cwd). Binary: `brainz-mcp`.

| tool | input | returns |
|---|---|---|
| `search_concepts` | `{query, mode?, product?, tags?, type?, limit?}` | hits: id, title, type, score, snippet |
| `get_concept` | `{id}` | full markdown + meta + direct neighbors list |
| `get_related` | `{id, depth?, limit?, relations?}` | related nodes w/ distance & path relations |
| `get_context` | `{query?, ids?, product?, depth?, tokenBudget?}` | **the flagship**: assembled markdown bundle for injection into a coding agent's prompt |
| `upsert_concept` | `{id?, title, body, type?, product?, tags?, relations?}` | saved concept meta |
| `link_concepts` | `{from, to, relation?}` | ok |
| `list_concepts` | `{product?, type?, tag?}` | metas |
| `burndown` | `{scope?, from?, to?, bucket?, unit?, staleAfterHours?, metrics?}` | BurndownResult (see Burndown) |
| `task_events` | `{since?, limit?, tags?, epic?}` | `{events, cursor, hasMore, reset?}` (see Task event feed) |
| `set_lane` | `{id, lane?, state?}` | `{task}` (see Orchestration protocol) |
| `clear_lane` | `{id}` | `{task}` |
| `vault_stats` | `{}` | VaultStats |

Tool descriptions must tell an orchestrator **when** to call them (e.g. get_context: "Call before delegating a coding task; inject result into the subagent prompt."). All responses are JSON text content; get_context returns the markdown directly.

### MCP tool annotations

Every tool in every registry (`MCP_TOOLS`, `PUBLIC_MCP_TOOLS`, `CLOUD_MCP_TOOLS` in `@brainz/contracts`) declares a `title` and an explicit, complete `annotations` set — `readOnlyHint`, `destructiveHint`, `openWorldHint`, all true/false, none omitted (`toolAnnotationsSchema`). The stdio server and both cloud `/mcp` surfaces register them verbatim as MCP `ToolAnnotations` (plus `title`), so `tools/list` carries them. Meanings: **readOnly** = never changes vault/account state; **destructive** = may delete or overwrite existing data (false = additive writes or task-state transitions only); **openWorld** = reaches outside Brainz (sends email, calls an external LLM). These are the justifications submitted to the Anthropic/OpenAI directories; a change to a handler's side effects must update its row here and in `registry-integrity.test.ts`.

| tool | readOnly | destructive | openWorld | why |
|---|---|---|---|---|
| `search_concepts`, `get_concept`, `get_related`, `get_context`, `list_concepts`, `vault_stats`, `list_tasks`, `burndown`, `task_events` | ✓ | — | — | pure reads of this vault's index (and, for `burndown` / `task_events`, its task history) |
| `session_hook` | ✓ | — | — | returns a playbook text; the caller applies any edits itself |
| `upsert_concept` | — | ✓ | — | overwrites an existing note's title/body/fields when the id exists |
| `delete_concept` | — | ✓ | — | permanently removes a concept and its outgoing edges |
| `dream` | — | ✓ | ✓ | `run` merges/tombstones duplicates (`revert` restores preimages); REM calls an LLM provider (Workers AI or the account's BYOK key) |
| `link_concepts` | — | — | — | adds an edge to frontmatter |
| `create_task` | — | — | — | creates a new task concept |
| `take_task`, `complete_task` | — | — | — | task lifecycle transitions; `complete_task` appends an Outcome section |
| `set_lane`, `clear_lane` | — | — | — | write one task's lane field and its `job-*` tags; title, body and lifecycle untouched |
| `onboard`, `sync` | — | — | — | `start`/`status` read; `complete` stamps onboarding/sync time and writes or appends the vault's own onboarding-summary note |
| `signup` | — | — | ✓ | provisions a new workspace; with `email` it sends a claim email |
| `sign_in` | — | — | ✓ | emails a magic sign-in link |
| `claim` (cloud) | — | — | ✓ | emails a claim-approval link |

## `@brainz/cli` — `brainz` binary (commander)

```
brainz init [dir]                      # scaffold vault + config + sample note
brainz add <title> [--type --product --tags --body|--stdin]
brainz search <query> [--mode --product --limit]
brainz show <id>
brainz related <id> [--depth]
brainz link <from> <to> [--relation]
brainz context (--query <q> | --ids a,b) [--budget N]
brainz reindex | validate              # validate: broken links, dup ids, bad frontmatter → exit 1 on errors
brainz burndown [scope] [--from --to --bucket --unit --stale-hours --metrics]  # task burndown/velocity/projection (see Burndown)
brainz task-events [--since --limit --tags --epic]  # task event feed; prints the cursor (see Task event feed)
brainz mcp [--vault dir]               # run MCP stdio server
brainz web [--vault dir --port 4680]   # run graph-view web app
```

Global `--vault <dir>` (default cwd). Human-readable output; `--json` flag for machine output.

## `@brainz/web` — graph view

- Small HTTP server (node http or express) on `--port` (default 4680): serves static frontend + JSON API: `GET /api/graph` (nodes+edges), `GET /api/concept/:id` (incl. body), `GET /api/search?q=`, `GET /api/stats`.
- Frontend: single page, **no framework needed** (or lightweight): force-directed graph via `d3-force` rendered to SVG/canvas. Color by `type`, size by degree. Click node → side panel with rendered markdown (use `marked`), list of edges, button to focus neighborhood. Search box filters/highlights. Dark theme.
- Bundle with esbuild to `dist/public`; no CDN dependencies at runtime.

## Conventions

### Local vaults: one writer

Per `decision-local-vaults-single-writer` (James, 2026-11-21): a local vault has ONE writer process at a time.
- **The lock dies with its process.** `Vault.open(dir)` (write mode) opens `<vault>/.brainz/writer.lock` as a SQLite database with `locking_mode=EXCLUSIVE` and holds an exclusive transaction for the writer's lifetime. It is an OS file lock: released by `close()`, and by the OS when the process exits or crashes. There is no stale-lock detection or reclaim.
- A second writer (another MCP server, a writing CLI command, a second write-mode `Vault` in the same process) is refused with `VaultLockedError`: *"vault is already open for writing by pid N on HOST (since …): local vaults have one writer at a time. Stop that process (an MCP server or another brainz command), or open this vault read-only."* The holder's pid/host come from the sidecar `.brainz/writer.json`, read only to word this message (missing ⇒ "another process"). The CLI prints it and exits 1; `brainz-mcp` prints it and exits 1.
- **Read-only opens never write anything.** `Vault.open(dir, {readOnly: true})` takes no lock, opens the index SQLite read-only (no reindex, no cleanup, no embeddings, no config change) and reads what is there: the writer's index as the writer keeps it, or, when there is no index yet, a private in-memory index built from the markdown. A reader's `watch()` reports changes but never indexes them. Every write throws (before touching any state). The CLI's read commands (`search`, `show`, `related`, `context`, `burndown`, `task-events`, `validate`, and the `status`/`start`/`diary` actions of `onboard`/`sync`/`dream`) and the `brainz web` viewer open read-only, so they run beside an MCP server. `add`, `link`, `reindex` and the completing or running actions are writers.
- Within the writer, note writes run on one in-process queue per vault. `close()` refuses new writes at once, waits for writes in flight (a temp file syncing, an embedding), then closes the index and releases the lock, so nothing of a closed writer lands after another writer took over. It returns a promise.

## Known limitations

- **Dream and revert concurrency.** A dream plans from a snapshot. A write that lands between the snapshot and the dream's write can still be affected, in both stores: a link redirect replaces the whole body (an Outcome appended meanwhile can be lost); a planned promotion or edit doesn't re-check that the concept still exists or is still eligible; a multi-note dream that fails half-way has no revert record yet; revert checks conflicts before it protects the restore. Field-level merging (`mergeDreamConcept`) already keeps lanes, claims and tags written meanwhile. The rest is the task `dream-concurrency-dream-merge-redirect-promote-and-revert-never-erase-concurrent-writes`.

## Orchestration protocol (runner-agnostic)

Per the decision `decision-graph-run-orchestration` (James, 2026-11-20): **the graph is the orchestrator's state.** An orchestrator ("runner") keeps lane state on the Brainz task, reads it back at the start of every loop, and reacts to the task event feed rather than to its own memory, so compaction, a crash or a second runner loses nothing. Brainz defines the protocol and imposes no runner: herdr's `m*` toolkit is the first adapter and the `brainz-orchestrate` plugin (below) is another. Everything here is reachable over MCP (`task_events`, `set_lane`, `clear_lane` plus the task tools) and over REST with an API key, so a bash client with `curl` and `jq` can implement it.

### Task state

| state | encoding | written by |
|---|---|---|
| queued | `taskStatus: open`, tag `ready` (`needs-<person>` while blocked on a decision) | anyone (`create_task`, board, `upsert_concept`) |
| running | `taskStatus: taken`, `takenBy: <runner>:<branch>`, tag `job-running`, `lane` set | worker `take_task`; runner `set_lane {state: "running"}` |
| awaiting review | tag `job-review` | runner `set_lane {state: "review"}` when the worker reports ready |
| stuck | tag `job-stuck` (removed when the worker resumes) | runner `set_lane {state: "stuck"}` |
| PR open | tag `job-pr`, `lane.review` / `lane.gate` as known | runner `set_lane {state: "pr"}` |
| landed | `taskStatus: done` via `complete_task` whose outcome names the commit (or PR URL) and what was verified; lane and `job-*` tags removed | runner `complete_task`, then `clear_lane` |
| released | `taskStatus: open`, tag `released`, lane cleared | runner `upsert_concept {taskStatus: "open"}` + `clear_lane` |

`job-running`, `job-review`, `job-stuck` and `job-pr` are mutually exclusive: `set_lane` with `state` removes the other three. They are ordinary tags, so they show in `list_tasks`, filter the feed (`tags=job-stuck`) and are scope events in the history.

### Lane fields

A task's `lane` is a structured field (frontmatter `lane:` map; VaultDO column `lane_json`; `lane` on every concept and task wire shape, contracts `taskLaneSchema`). All values are strings; unknown keys are dropped.

| field | meaning |
|---|---|
| `branch` | git branch the work is on |
| `worktree` | worktree path on the runner's machine |
| `runner` | which runner drives it (`herdr`, `brainz-orchestrate`, …) |
| `machine` | host the worker runs on |
| `terminal` | pane / window handle (tmux pane, herdr pane id) |
| `head` | latest commit on the branch |
| `review.verdict`, `review.sha` | latest review verdict (e.g. `approve`, `changes`) and the commit it judged |
| `gate.status`, `gate.sha` | latest gate run (e.g. `pending`, `pass`, `fail`) and its commit |
| `updatedAt` | ISO time of the last `set_lane`: **the lease heartbeat**. Brainz stamps it; callers can't set it. |

- **`set_lane {id, lane?, state?}`** (MCP) / **`PUT /api/vaults/:vaultId/tasks/:id/lane`** body `{lane?, state?}`: merges `lane` into the stored lane (a string sets a field, `null` clears it, an absent key is kept; `review` / `gate` merge key by key, `null` drops the whole map), stamps `updatedAt`, and with `state` (`running|review|stuck|pr`, or `null` for none) swaps the `job-*` tag. Title, body, `taskStatus` and the claim are untouched. Only `task`-type concepts (else an error; unknown id ⇒ not found). Returns `{task}` (contracts `laneOutputSchema`, no body).
- **`clear_lane {id}`** / **`DELETE …/tasks/:id/lane`**: removes the lane and all four `job-*` tags. Returns `{task}`.
- `upsert_concept` never touches `lane` (it keeps the stored one), so an agent editing a task body can't drop a lane.
- **No lost writes.** A lane write merges into the lane as stored at the moment of the write, never into a copy read earlier, so two runners (or a heartbeat and a review) patching different fields both land, and an edit to the same task is never undone.
  - *Cloud.* `set_lane` / `clear_lane` are one synchronous update of the row (lane, tags, history) in the VaultDO. Every upsert awaits its content hash *before* reading the stored row, so nothing lands between its read and its write (a claim taken meanwhile stays taken). `complete_task` hashes, then re-reads and commits only if the whole row is unchanged and still a `task` (else retries, then 409).
  - *Local.* Every note write runs read → merge → write → index on the writer's in-process queue, after re-indexing the note from disk to pick up hand edits (other processes can't write: see "Local vaults: one writer"). Embedding runs after the queue slot is released, and a returned vector is stored only if the note still has the content it was computed from (hash check); the cloud stores embeddings under the same check.
  - **The commit point is the rename.** A task or lane write first appends an `intent` line (a txn id, the note's path, the new content's hash and the events, its after-state predicted from the new text with the index's own parser). The feed and burndown never read intents, so the feed's head (`since: "now"`) never moves past a change that hasn't landed. Then the note is written (renamed into place, or unlinked). Only then are the events appended, each tagged with the txn: from that moment they are visible. A note write that fails appends an `intent-abort` and nothing else (no compensating events, so no claim is renewed). A crash between the intent and the publish is settled when the next writer opens: if the note has the intended content (or is gone, for a removal) the events are published, else the intent is aborted. After the rename nothing is ever reversed: events that failed to append are retried before the next write, and a note whose indexing failed is marked dirty and reindexed then (the error is still reported). Each append first closes a line torn by an earlier failed append. In the cloud the row and its history are written in one synchronous section of the VaultDO, so they commit together.
  - **Replacing a note.** A note is replaced atomically (a sibling temp file, fsynced, renamed over it) only when the replacement provably keeps its access: the writer owns the note, and the temp file, after `fchmod` to the original mode and, if needed, `fchown` to the original group, shows exactly the original's mode, owner and group (checked with `fstat` before any content is written). Otherwise (someone else's note, a setgid directory handing out another group, a group the writer isn't in) the note is written in place, as Brainz always has: inode, owner, group, mode and ACL stay, at the old risk of a partial note if the write dies. POSIX ACLs can't be read without native xattr support, so a note whose access comes from a per-file ACL loses it on an atomic replace (directory default ACLs are inherited normally); don't rely on per-file ACLs in a vault. A note with no `createdAt` frontmatter gets its file birth time (mtime where unsupported) stamped as `createdAt` before an atomic replace, so burndown keeps dating it from its real creation. A lane write rewrites only the frontmatter and keeps the body bytes after the closing `---` exactly.
  - Local `take_task` checks the status and claims on the write queue against the file as it is now (two callers can't both claim one task; with no id, it moves on to the next task still open). `complete_task` builds its Outcome from the body as it is then.
  - A dream write merges onto the concept as it is now (engine `mergeDreamConcept`): only fields the dream changed take the dream's value, so a lane, claim, tag or edit written after the dream's snapshot is kept. In the cloud the lane and burndown fields always stay the row's.
- Annotations: both readOnly —, destructive —, openWorld — (task-state writes on one task).

### Lease and stale rules

- A claim's **heartbeat** is the later of `takenAt` and `lane.updatedAt` (engine `claimHeartbeat`). The cloud's claim TTL (30 min: `staleClaim` on `list_tasks`, reclaimable by `take_task`) is measured from it, so **a runner keeps its lease by calling `set_lane` at least every 30 minutes** while a worker is alive (any call, e.g. `set_lane {id, lane: {head}}` from its watch loop).
- A runner owns the tasks whose `lane.runner` and `lane.machine` are its own. It never edits another runner's lane. A task `taken` with a fresh heartbeat and someone else's lane is left alone.
- **Stale** = heartbeat older than the runner's lease (`leaseMinutes`, default 60; never less than the 30-minute claim TTL). The owning runner then checks its worker (peek): alive ⇒ heartbeat; gone ⇒ relaunch, or release the task (`released` row above) once the user agrees. A different runner may release someone else's stale task only after the user agrees.
- A task re-taken after a stale claim belongs to the new taker: it overwrites the lane with its own `set_lane` (fields it doesn't know it clears with `null`).

### Landing completes the task

Landing is the only path to `done` for orchestrated work: after the gates pass and the branch reaches the main branch (or the PR merges), the runner calls `complete_task {id, outcome}` with the landed commit hash (or PR URL) and what was and wasn't verified, then `clear_lane {id}`. A worker never calls `complete_task`. `complete_task` and the other lifecycle moves go over MCP (the runner's own agent session); the REST task moves (`PATCH …/tasks/:id`) stay session-only board actions, so a bash runner's API key covers the reads, the feed and the lane, not the lifecycle. PR mode keeps `job-pr` (and the lane, with `review`/`gate`) until the merge.

### The loop: reconcile, then react

Every loop iteration (start-up, each wake-up, after compaction) **starts with a reconcile from the graph**, never from local memory:
0. First start only: capture the feed head (`since: "now"`) **before** reconciling and store it as the cursor, so anything that happens during the reconcile is still read in step 2 (handlers are idempotent, so seeing it in both is harmless).
1. `list_tasks {taskStatus: "taken"}` and `{taskStatus: "open"}`: rebuild the lane table from `takenBy`, the `job-*` tags and `lane`. Adopt this runner's lanes (match `lane.runner` + `lane.machine`); compare each with the local worktree/pane (missing ⇒ gone; a newer local `head` ⇒ `set_lane`).
2. Read the feed from the stored cursor (below) and act on what changed: a new `ready` task (scope_added `tag:ready`, or `created` with it), a `needs-*` tag removed (the decision arrived), a `decision` event on a running task (relay it to its worker), a lane another runner changed, a task released or reopened.
3. Launch, review, land, heartbeat. Write every state change to the task (`set_lane`, tags, `complete_task`) before acting on it locally, so the next reconcile sees it.

### Subscribing through the feed

A runner keeps one opaque cursor (a file such as `~/.cache/<runner>/<repo>.cursor`) and polls `task_events` with it. Contract:
- Start by capturing the head (`since: "now"`, no events) **before** the first reconcile, then reconcile, then consume from that cursor. The head is the last COMMITTED event: a write still in flight has only an intent in the log, and its events are appended after the cursor once it lands, so they are delivered. A head taken after the reconcile would skip whatever changed in between. Or omit `since` to replay the whole log. After a `reset`, do the same: the reset's `cursor` is the head captured before you reconcile.
- Each response has `cursor` (send it back as `since`) and `hasMore` (another page is ready: call again at once). Save the cursor only after handling the page, so a crash re-reads it; handlers must be idempotent (events can repeat after a crash, never be skipped).
- `reset: true` (the cursor is malformed, from another store, ahead of the log, older than the retained log, or the local log was rewritten): no events are returned and `cursor` is the head. Reconcile from `list_tasks`, then continue from that cursor.
- Filters (`tags`, `epic`) choose what is returned; the cursor still advances past what they skip.
- There is no push: poll (e.g. every 15–60 s, or on a wake-up). An empty page returns the same cursor.

A bash client, against Brainz Cloud with an API key:

```sh
ORIGIN=https://brainz.brownmatter.ai
AUTH="Authorization: Bearer $BRAINZ_KEY"               # a bz_ key for the vault
VAULT=$(curl -fsS -H "$AUTH" "$ORIGIN/api/keys/self" | jq -r .vaultId)
CUR_FILE=~/.cache/myrunner/brainz.cursor

# first start: capture the head FIRST, then reconcile, then consume from the captured cursor
[ -s "$CUR_FILE" ] || curl -fsS -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/task-events?since=now" | jq -r .cursor > "$CUR_FILE"
curl -fsS -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/tasks?taskStatus=taken" | jq '.tasks[] | {id, tags, lane}'

# one poll: handle each event, then store the cursor
page=$(curl -fsS -G -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/task-events" \
  --data-urlencode "since=$(cat "$CUR_FILE")" --data-urlencode "limit=200")
if [ "$(jq -r '.reset // false' <<<"$page")" = true ]; then
  jq -r .cursor <<<"$page" > "$CUR_FILE"   # the head, captured before reconciling
  echo "reset: reconcile from the task list, then keep polling"
fi
jq -c '.events[]' <<<"$page" | while read -r ev; do
  case "$(jq -r .kind <<<"$ev")" in
    scope_added) [ "$(jq -r .scope <<<"$ev")" = tag:ready ] && echo "launch $(jq -r .task <<<"$ev")" ;;
    decision)    echo "decision $(jq -r '.change + " " + .concept' <<<"$ev") on $(jq -r .task <<<"$ev")" ;;
  esac
done
jq -r .cursor <<<"$page" > "$CUR_FILE"    # hasMore=true ⇒ poll again now

# lane state and heartbeat
curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/json' \
  "$ORIGIN/api/vaults/$VAULT/tasks/$TASK/lane" \
  -d '{"state":"running","lane":{"branch":"task-feed","runner":"herdr","machine":"box","head":"ad422aa"}}'
curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/json' \
  "$ORIGIN/api/vaults/$VAULT/tasks/$TASK/lane" -d '{"state":"review","lane":{"review":{"verdict":"approve","sha":"ad422aa"}}}'
curl -fsS -X DELETE -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/tasks/$TASK/lane"   # after complete_task
```

Locally: `brainz task-events --since "$(cat "$CUR_FILE")" --json --vault <dir>` returns the same shape (lane writes go through the MCP tools of `brainz mcp`).

## Task event feed

One log, two readers: the feed is burndown's task history ("Task history (events)" below) plus three **feed-only kinds** burndown never replays. Every write path that records the burndown diff also records them, in the same append (lifecycle events first). Shapes: contracts `taskFeedEventSchema` / `taskFeedResultSchema`; engine `task-feed.ts` (pure).

| kind | fields | when |
|---|---|---|
| `created`, `taken` (`by`), `released`, `done` (`by`), `reopened`, `deleted` | | lifecycle (see burndown) |
| `scope_added` / `scope_removed` | `scope`: a container id (epic, feature, iteration, … via `part_of`/`realizes`) or `tag:<tag>` | tag, epic, iteration and other membership changes |
| `estimated` | `points` (null = cleared) | |
| `edited` | `fields`: any of `title`, `body`, `type`, `status`, `product`, `codeAreas`, `startDate`, `endDate`, `relations` (non-membership edges, wiki-links included) | a task's other fields changed (complete_task's Outcome is a `body` edit) |
| `decision` | `concept` (the decision/constraint id), `change`: `created` / `edited` (+ `fields`, which can also name `tags`: a decision has no lifecycle, so a tag flip such as `pending` → `approved` is an edit) / `linked` / `unlinked` / `deleted` | a `decision` or `constraint` linked to the task (an edge either way, typed or wiki-link) was written; one event per linked task. Linking from the task's side gives `linked` / `unlinked` too |
| `lane` | `lane`: the new lane, or `null` when cleared | `set_lane` / `clear_lane` changed it |

Every event has `at` (ISO) and `task`. Events are returned in **append order** (the order they were recorded), which is the cursor order; `at` normally rises with it. Synthesized pre-log events that burndown persists (`backfilled: true`) never appear in the feed.

- **Input.** MCP `task_events {since?, limit?, tags?, epic?}`; REST `GET /api/vaults/:vaultId/task-events?since=&limit=&tags=a,b&epic=` (session or bearer, viewers allowed); CLI `brainz task-events [--since --limit --tags --epic] [--json]`. `limit` 1–500, default 100. `since` omitted = from the oldest retained event; `since: "now"` = the head, no events.
- **Output.** `{events, cursor, hasMore, reset?}`. At most 5,000 log entries are scanned per call, so a filtered read over a long gap returns early with `hasMore: true`.
- **Cursor** (opaque; clients only store and return it): `tf1.do.<seq>` in the cloud (the `task_event.seq` after the last row read) and `tf1.log.<offset>.<check>` locally (the byte offset after the last complete line read, plus a hash of that line; offset 0 carries no check). Monotonic within one store. **Reset** when it doesn't decode or isn't its store's exact shape (`tf1.do.1.extra` is not a cursor), names the other store, points past the head, points before the oldest retained row (cloud), or, locally, no longer ends a line whose hash matches (the log was rewritten under it, e.g. a git checkout). A torn last line (a write in progress) is not read until it is complete. Only a missing local log reads as empty; any other read error is an error, never an empty log (which would reset a valid cursor and replay everything). A local line whose `decision` event lacks a `concept` or names an undeclared `change` is skipped like any malformed line (the cursor still advances past it).
- **Retention.** Both stores keep the whole log today (burndown needs it); the reset rule covers a future prune.
- **Filters** (AND-ed). `tags`: the task carries one of them now, or the event adds/removes one (`scope: "tag:<t>"`). `epic` (any container id): the task is in its burndown closure now, or the event moves it in or out. An unknown `epic` is an error (MCP `isError`, REST 404, CLI exit 1). A deleted task's events match only through a scope event.
- **Annotations.** `task_events`: readOnly ✓, destructive —, openWorld —. It is not in `PUBLIC_VAULT_READ_TOOL_NAMES` (like `list_tasks`).

## brainz-orchestrate plugin (`integrations/claude-code/brainz-orchestrate`)

A Claude Code plugin that turns one Claude session into an **orchestrator**. It keeps the work pile as Brainz tasks, launches each task as a separate `claude` worker process in its own git worktree, throttles heavy steps, relays workers' questions, and reviews and lands their branches. It is one adapter of the "Orchestration protocol" above. The engine is the Brainz task lifecycle (`list_tasks` / `take_task` / `complete_task` / `create_task` / `upsert_concept` / `get_concept`), reached over whatever Brainz MCP connection the user already has. The plugin itself adds no MCP tool; all local work goes through one zero-dependency script. The directory-listed `/mcp` surface is untouched. Today it encodes state with tags only (below); moving it onto `set_lane` / `task_events` is a follow-up.

### Layout

```
.claude-plugin/marketplace.json     # repo-root marketplace "brainz" listing the plugin
integrations/claude-code/brainz-orchestrate/
  .claude-plugin/plugin.json        # plugin manifest (name "brainz-orchestrate")
  skills/orchestrate/SKILL.md       # /orchestrate: the orchestrator loop
  skills/orchestrate/worker-brief.md  # worker contract template ({{TASK}} {{PATH}} {{BRANCH}} {{BASE}} {{REPO}} {{ORCH}} {{EXTRA}})
  scripts/brainz-orch.mjs           # Node >= 20, no dependencies; the only executable
  test/*.test.mjs                   # node:test, run by the root `npm test`
  README.md
```

### Workers and the multiplexer

Each worker is a separate `claude` process (command and args from config `worker`, the rendered brief as the last argument) running in its worktree `<repo>-<branch>`, a sibling of the main checkout, so a user can jump into any worker. **tmux is the multiplexer**, and it is detected, never required:
- inside tmux (`$TMUX` set): one window per job, named after the branch, in the current session;
- tmux installed but not inside it: one window per job in a detached session `brainz-<repo>` (`tmux attach -t brainz-<repo>`);
- no tmux (or `--no-launch`): `job start` prints `cd <worktree> && claude … "$(cat <brief>)"` for the user to run, and `watch` can't see that worker; the orchestrator relies on the user and on Brainz task state for it.

### `brainz-orch` commands

State lives in `<git-common-dir>/brainz-orchestrate/` (never tracked, shared by every worktree): `config.json`, `jobs.json` (branch → task, worktree path, base, brief, tmux pane, startedAt), `briefs/<branch>.md`, `watch.json`. The heavy-slot locks live in `~/.cache/brainz-orchestrate/heavy` (machine-wide). `--json` gives machine output. Exit 0 = ok, 1 = a failure it reports, 2 = bad usage.

| command | does |
|---|---|
| `config set <file\|->` / `config show` | Caches the `orchestrate-config` concept (its markdown, or raw JSON) after validating it: unknown keys and bad types are rejected. `show` prints the effective config with defaults filled in. |
| `job start <task-id> [--branch b] [--base ref] [--no-launch]` | `git fetch`, then reuses the worktree already checked out on `<branch>` or runs `git worktree add [-b <branch>] <repo>-<branch> <base>`. Runs `setup` in a new worktree, renders the brief, launches the worker (see above) and records the job. The branch defaults to the task id cut to 40 chars; the base defaults to `origin/<mainBranch>`. Refuses when `concurrency` other jobs are open. A job whose pane is still alive is reused, not relaunched. |
| `job list` | Open jobs with `ahead` (commits over base), `dirty`, `paneAlive`, `lastActivity` (the newest of startedAt, the HEAD commit time and changed files' mtimes) and `stale` (no activity for `leaseMinutes`). |
| `watch [--once] [--interval s] [--idle s]` | Polls every tmux job pane (default every 15s) and exits, printing the events, as soon as one pane is `ready`/`stuck` (its last lines end with the contract line and the pane is unchanged over one poll), `idle` (unchanged for `idleSeconds` with no contract line, usually an AskUserQuestion menu or a permission prompt) or `gone` (the pane no longer exists). Each pane state is reported once (`watch.json`), so re-running after a wake-up is safe. It replaces herdr's `mwatch`. |
| `peek <branch> [--lines n]` | Prints the worker pane's recent output. |
| `send <branch> <text…>` / `send <branch> --keys <key…>` | Types a reply and presses Enter, or sends raw tmux keys (a menu choice). Clears the pane's watch state so its next stop is reported. |
| `heavy -- <cmd…>` | Runs `<cmd>` in one of `heavySlots` machine-wide slots: atomic `mkdir` lock dirs with the holder's pid, and a dead holder's slot is reclaimed. It is pinned with `taskset -c <heavyCpus>` when that is configured and `taskset` exists. It waits for a slot by polling and exits with the command's code. `BRAINZ_ORCH_HEAVY_SLOTS` / `BRAINZ_ORCH_HEAVY_CPUS` override the config per machine. |
| `land <branch> [--mode push\|pr]` | In the job's worktree: refuses if it is dirty; fetches; rebases onto `origin/<main>` (a conflict aborts the rebase and fails); runs every `gates` command through `heavy`; re-checks that `origin/<main>` is still an ancestor. Then **pr** (the default) pushes the branch (`--force-with-lease`, the worker's own branch only) and runs `gh pr create --fill`, or reuses the open PR. **push** fast-forwards `origin/<main>` (`git push origin HEAD:<main>`, never forced). It stops at the first failure and pushes nothing. Without `gh` the branch is pushed and the PR is left to the user. |
| `done <branch> [--force]` | Kills the job's pane, removes the worktree, deletes the branch and drops the job. Without `--force` it refuses unless the worktree is clean and its HEAD is on `origin/<main>` or equals `origin/<branch>`. |
| `brief <task-id> [--branch b]` | Prints the rendered worker brief without creating anything. |

### Worker contract (JOB READY / STUCK)

The brief (`worker-brief.md`, plus the config's `workerExtra`) tells a worker to:
1. Call `take_task` with the task id and `takenBy: orch:<branch>`, read the briefing, and call `get_context` if needed.
2. Work only inside its worktree. Never edit, stash, reset or check out anything in the main checkout or another worktree. Never push or merge.
3. Run tests, typecheck, lint, builds, local stacks and `git commit` through `node <script> heavy -- …` (the absolute path is rendered into the brief).
4. Follow the repo's agent rules and commit on its branch with hooks running (never `--no-verify`).
5. Never call `complete_task`; the orchestrator does that after landing.
6. Finish with a short report (what changed, commits, gates run, what was tried live, risks) and **exactly one final line, without backticks**: `JOB READY <task-id>` or `JOB STUCK <task-id>: <why>`. A decision only the user can make is either an AskUserQuestion (`watch` sees the pane go `idle`) or a `JOB STUCK` whose reason is the question. The orchestrator relays it and types the answer back with `send`.

`watch` matches the contract line only in the pane's last 15 non-blank lines, and skips lines that contain a backtick or `<why>`, so the echoed brief never counts as a finish.

### Task state (tags)

The plugin writes the protocol's states with the lifecycle tools and `upsert_concept` (title and body unchanged), without the `lane` field yet:

| state | encoding |
|---|---|
| queued | `taskStatus: open`, tag `ready` (or `needs-<person>` while blocked on a decision) |
| running | `taskStatus: taken`, `takenBy: orch:<branch>` (set by the worker's `take_task`) |
| awaiting review | tag `job-review` (orchestrator, on `ready`) |
| stuck | tag `job-stuck` (on `stuck`; removed when the worker resumes) |
| PR open | tag `job-pr`, plus a `## Pull request` section with the URL appended to the body |
| landed | `complete_task` with the commit hash or PR URL and what was and wasn't verified (PR mode: once merged); all `job-*` tags removed |

**Lease.** A task is leased while its `orch:` job exists on this machine and shows activity. `job list` marks a job `stale` after `leaseMinutes` without commits or file changes. The orchestrator then peeks the worker and either nudges it or releases the task (`upsert_concept` with `taskStatus: open`, tag `released`) and runs `done --force` after the user confirms. A task `taken` by an `orch:` label with no job record here belongs to another orchestrator and is left alone.

### Per-repo config (the `orchestrate-config` vault concept)

The repo's config is the vault concept **`orchestrate-config`** (type `pattern`), so every orchestrator and teammate uses the same rules. Its prose becomes `workerExtra` (appended to every brief), and its first fenced `json` block holds the settings. All keys are optional:

| key | default | |
|---|---|---|
| `setup` | `[]` | shell commands run in a new worktree before the worker starts |
| `gates` | `[]` | shell commands `land` runs through `heavy` after the rebase |
| `concurrency` | `3` | open jobs at once |
| `heavySlots` / `heavyCpus` | `2` / unset | heavy-step semaphore and optional `taskset` CPU list |
| `landing` | `"pr"` | `"pr"` or `"push"` (the brainz repo itself uses `"push"`) |
| `mainBranch` | origin's default branch, else `main` | landing target |
| `leaseMinutes` | `60` | inactivity before a job is `stale` |
| `idleSeconds` | `120` | how long a pane must be unchanged before `watch` reports it as `idle` |
| `worker` | `{"command":"claude","args":[]}` | worker process; the brief is appended as the last argument |
| `workerExtra` | the concept's prose | extra worker rules |

At start-up the orchestrator reads the concept with `get_concept` and caches it with `config set -`. If the concept is absent, defaults apply and the skill offers to create it.

### Orchestrator loop (`/orchestrate`)

1. Start-up: cache the config; `list_tasks` (open and taken); `job list` to adopt jobs from an earlier session; start `watch` in the background.
2. New work becomes a task (`create_task` with a body, `codeAreas` and tags).
3. Launch `ready` tasks with `job start`, up to `concurrency`, and never two that edit the same files.
4. On a `watch` event, `peek` the worker. `idle`/`stuck`: relay the question to the user, answer only from what the user said, `send` the answer. `ready`: tag `job-review`, then review (`git log`/`diff origin/<main>...HEAD`, uncommitted leftovers, the gates the worker ran), `land`, and on failure `send` the worker what to fix. `gone`: relaunch or release.
5. After landing: push mode runs `complete_task` and then `done`. PR mode tags `job-pr`, runs `done`, and runs `complete_task` once the PR is merged.
6. Never land unreviewed work, never `--no-verify`, never force-push the main branch; never stash, reset or check out in the main checkout.

## Burndown — iterations, milestones, task history and metrics

James (2026-11-01) asked for "a proper burndown mechanism … all of the above — ideally as flexible concepts that relate to the graph". Everything here is graph-native: containers are concepts, membership is an edge, history is a log of what happened to tasks, and the metrics are pure engine functions (Workers-safe) that both backends call.

### Model

- **Two new built-in concept types** (13 in all): `iteration` (a time-box: sprint, cycle, week) and `milestone` (a scoped deliverable with a target date). Two types rather than one `milestone` with optional dates because they answer different questions: an iteration is a fixed-length cadence box whose velocity is compared with its siblings, a milestone is a goal that iterations roll up into and that realizes features/epics. Keeping them apart lets velocity "per iteration" pick the right children without guessing, and lets the graph style them differently. Both are ordinary concepts: any relation, body, tags.
- **Dates and estimates** — new optional `ConceptMeta`/`UpsertInput` fields, meaningful on any concept, threaded through engine parse/serialize, core SQLite columns, contracts, the VaultDO, REST and MCP `upsert_concept`:
  - `startDate?: string` / `endDate?: string` (frontmatter `start_date` / `end_date`) — calendar days, normalized to `YYYY-MM-DD` (a YAML date or an ISO timestamp is cut to its UTC day; anything else is dropped). An iteration has both; a milestone usually only `endDate` (its target date).
  - `estimate?: number` (frontmatter `estimate`) — story points on a task; a finite number ≥ 0, else dropped.
- **Membership is edges.** A task is in a container when it has a `part_of` or `realizes` edge to it (typed relation or the container's id in `relations`). Containers nest the same way: an iteration is `part_of` a milestone, a milestone `realizes` a feature, a feature is `part_of` a domain.
- **Any concept can be a burndown scope** — a domain, feature/epic, milestone, iteration — plus `tag:<tag>` for a tag. A scope's **closure** is the scope plus every concept with a `part_of`/`realizes` edge into the closure, followed transitively (cycle-safe, at most 6 hops). Its tasks are the `task`-type members of the closure. No scope = every task in the vault.

### Task history (events)

A transition is a `TaskEvent`: `{at: ISO, task: id, kind, by?, scope?, points?}` with `kind` one of `created`, `taken` (`by` = takenBy label), `released` (taken → open), `done` (`by` = the holder, if any), `reopened` (done → open/taken), `scope_added` / `scope_removed` (`scope` = a concept id or `tag:<tag>`), `estimated` (`points`, null when cleared), `deleted`.

- **One diff, two stores.** `taskSnapshot(meta, edges)` captures a task's status, holder, claim time (`takenAt`), estimate and memberships (direct `part_of`/`realizes` targets + `tag:` entries); `diffTaskEvents(prev, next, at)` turns two snapshots (either may be null) into events. A reclaim is a fresh `taken`, whether the holder changes or the same label (the default "an agent" included) re-takes a stale claim, which shows as a new `takenAt`; `open → done` is just `done`; `done → taken` is `reopened` then `taken`; a concept that stops being a task, or is deleted, gets `deleted`. Every write path snapshots before and after and appends the diff: core's `Vault.upsertConcept` / `link` / `deleteConcept`, and the VaultDO's upsert, link, membership swap, delete, take, complete and reopen. Whenever the diff is non-empty, the store first appends `missingTaskHistory(meta, edges, log)` for the task as it was before the write (what backfill would rebuild from its fields), because the write overwrites or deletes the fields backfill reads (status, claim, memberships, estimate): reopening a task completed before the log would otherwise erase that completion, removing it from a sprint its past membership, deleting it its whole past contribution. Once the log agrees with the fields this appends nothing. Both stores only ever append (the local log is read by any number of processes while its one writer appends). The synthesized pre-log events carry `backfilled: true`, so their replay order comes from the data, not from where they were stored (see "Ordering"). Events carry no body text. The same log also holds the feed-only kinds `edited`, `decision` and `lane` (see "Task event feed"), appended after the lifecycle events of the same write; `Vault.taskEvents()`, the VaultDO's `taskEvents()`, backfill and every metric read only the lifecycle kinds above.
- **Local store:** an append-only JSON-lines log at `<vault>/history/task-events.jsonl` (one event per line; a torn or malformed line is skipped on read). It is vault content, NOT derived state (unlike `.brainz/`): commit it with the vault. Edits made outside Brainz's write API (hand edits, `git pull`, dream file writes) are not diffed; backfill covers what their frontmatter shows, and a task note with no `createdAt` is dated by its file's birth time. Core API: `Vault.taskEvents(): TaskEvent[]` (lifecycle kinds), `Vault.taskFeed(opts)` (the feed), `Vault.setLane(id, patch, state?)` / `Vault.clearLane(id)` and `Vault.burndown(opts, now?)`. The CLI's `brainz add` gains `--start`, `--end`, `--estimate` and `--part-of`.
- **Ordering.** Events sort by time; equal timestamps keep their recorded order (separate writes in one millisecond — remove then re-add a scope, release then retake — replay as written, never regrouped by kind). Backfill emits a task's synthesized events before its log and its reconciliation after it. The synthesized events (`created`, initial `scope_added` / `estimated`, a pre-log `taken`) are marked `backfilled: true`, and the sort honours the mark: among its task's events at the same instant a backfilled event replays right after the latest `created` there (the re-creation it belongs to), else before all of them; other tasks' events keep their places. So a store can append them after events logged earlier at that instant. Without the mark, a task created already done with an older claim would replay the claim (dated at creation) after the logged `done`, and the next edit would invent a second completion. A `created` that follows a `deleted` starts a fresh lifecycle: replay resets status, holder, claim, estimate and memberships, and lead time is measured from that re-creation, so an id deleted and created again carries nothing of its predecessor (whose recorded completion still counts once); backfill treats only the events after the latest re-creation as the current note's log and places its synthesized events right after it. A first `created` resets nothing, so an event that sorts before it (clock skew) still counts.
- **Backfill (read time, idempotent):** `backfillTaskEvents(tasks, edges, events, fallbackAt)` adds, for each current task, whatever its frontmatter proves but the log lacks: `created` at `createdAt` (else the earliest of its events/takenAt/doneAt, else `fallbackAt`, the window start), a `scope_added` at creation for each current membership the log has never mentioned, an `estimated` at creation for an estimate the log never recorded, and a `taken` at `takenAt` (by `takenBy`) for a taken or done task whose claim the log never saw (claimed before history was recorded, finished after). It then replays the task and reconciles with the frontmatter: a status, holder, claim time (a `takenAt` newer than the replayed claim), membership or estimate the replay disagrees with gets a closing event (`taken` at `takenAt`, `done` at `doneAt`, `released`/`reopened`, `scope_added`/`scope_removed`, `estimated`), stamped no earlier than the task's last event (`updatedAt` when that is later). A task the log knows that no longer exists gets `deleted` at its last event. So a vault that predates this has a history at once, hand edits still show up, and nothing is written twice. Backfilled events are computed per read and never stored.

### Metrics (`computeBurndown`, `@brainz/engine`)

`computeBurndown({concepts, edges, events, now, scope?, from?, to?, bucket?, unit?, staleAfterHours?, metrics?})` replays the backfilled events — status and membership at any instant come from the events alone — and returns `BurndownResult` (the contracts `burndownResultSchema`). `now` is passed in; the engine never reads the clock.

- **Window.** `from` defaults to the scope's `startDate`, else 8 weeks before `now`; `to` defaults to the later of the scope's `endDate` and `now`. `bucket` `day` (default when the window is ≤ 120 days) or `week`. `unit` `tasks` (default) or `points` (an unestimated task counts 0 and is counted in `unestimated`).
- **series** — one point per bucket end (end of UTC day / week, capped at `now`): `scope` (tasks in scope then), `done`, `open` (= scope − done), `taken`; buckets after `now` carry nulls for the actuals. **ideal** — when the scope has both dates: the remaining amount at `startDate` falling linearly to 0 at the end of `endDate`; when the scope was still empty at its start (work planned in after day one) it starts instead at the first moment the scope has work (that instant is added to the series). Null outside that span or when the scope has no dates.
- **scopeChanges** — every membership start/end of a task inside the window: `{at, task, title, change: "added" | "removed", points}` (creation into the scope is an addition, deletion a removal).
- **velocity** — done amount per period. Per iteration when the closure holds dated iterations (each iteration's `startDate..endDate`, ordered by start, counting only tasks in that iteration's own closure, never its siblings' work done in the same dates), else per ISO week (Monday 00:00 UTC) across the window. Plus `average` over the completed periods.
- **projection** — remaining now ÷ weekly throughput, from the last 6 seven-day windows ending at `now` (fewer when the scope is younger; at least one). `likely` uses the mean, `optimistic` mean + stdev, `pessimistic` mean − stdev; a rate ≤ 0 gives null (with `reason`). Nothing remaining ⇒ all three are the last done time of a task while it was in the scope (a completion after it left, finished elsewhere, doesn't count). With an `endDate`, `onTrack` = likely ≤ end of `endDate`, also when nothing remains: a scope finished after its end date is not on track. Null without an `endDate`, with no tasks, or when likely is null with work remaining.
- **cycle** — for tasks finished inside the window: lead time (created → done) and cycle time (last `taken` before done → done), in hours, as `{count, median, p85, mean}` overall and per agent label (the `by` of the `done` event, else "unassigned").
- **agents** — per label: tasks held now, done in window, median lead/cycle, stale count.
- **stale** — tasks in scope held now whose claim is older than `staleAfterHours` (default 24): `{id, title, takenBy, takenAt, ageHours}`, oldest first.
- `metrics` picks which of `series`, `scopeChanges`, `velocity`, `projection`, `cycle`, `agents`, `stale` to include (default all). Unknown scope id ⇒ error, not an empty result.

### Surfaces

- **MCP `burndown`** (`MCP_TOOLS`, so both stdio and cloud vault connections; like `list_tasks` it is not in the public/viewer read allow-list `PUBLIC_VAULT_READ_TOOL_NAMES`): input `{scope?, from?, to?, bucket?, unit?, staleAfterHours?, metrics?}`, output `burndownResultSchema`. Annotations readOnly ✓, destructive —, openWorld — (pure read of this vault's tasks and history). Its description states what it returns, with no advice on when to call it (directory policy).
- **CLI** `brainz burndown [scope] [--from --to --bucket day|week --unit tasks|points --stale-hours N --metrics a,b] [--json]`: human output is a summary (scope, remaining, done, velocity average, projection, stale list, per-agent table); `--json` prints the `burndownResultSchema` object.
- An orchestrator reads `burndown` with a milestone/iteration scope to report progress, and `stale`/`agents` to spot stuck workers.

## Epics

Per the decision `decision-epic-type-and-feature-tree-tab` (James, 2026-11-15).

- **New built-in concept type `epic`** (14 in all, after burndown's `iteration` and `milestone`): an overarching body of work, such as a project, a feature group or an orchestration lane. It is a type of its own rather than a reused `feature` so the board and tree views can find epics without guessing. An epic is an ordinary concept: any relation, body, tags; usually `part_of` a domain.
- **Membership is edges**, as for burndown containers: features and tasks are `part_of` (or `realize`) an epic. A task under a feature that is `part_of` an epic belongs to that epic too: an epic's members are its burndown **closure**, so an epic is a burndown scope with no epic-specific code.
- **A task's nearest epic** is the epic reachable in the fewest `part_of`/`realizes` hops out from the task (the same edges and 6-hop cap as the closure, walked outward; at each hop `part_of` targets come before `realizes`, then edge order). Views that put each task under ONE epic (the cloud board's epic lanes) use it; it is engine `nearestContainer(id, edges, isContainer)`. Removing a task from its epic ("No epic") drops its direct epic links and is refused while the walk still reaches an epic through another path (a feature it realizes), naming that epic, so "no epic" never silently means "another epic".
- **`create_task` gains `epic?: string`**: the epic id becomes another `part_of` target, after `domain` (`{part_of: [domain, epic]}`). Both MCP servers.
- Everywhere the built-in types are listed gains `epic`: engine `ConceptType` and the note parser, contracts `CONCEPT_TYPES` / `BUILTIN_CONCEPT_TYPES` (`"#fb7185"` rose, weight 80: the feature tier, so it reveals with the features it groups and adds no new zoom tier), the CLI `--type` list, the `packages/web` viewer and both graph palettes, the `upsert_concept` / `search_concepts` type lists. `CONTRACTS_VERSION` 25.
- The onboard and sync playbooks teach agents to create epics and attach tasks to them with `create_task`'s `epic`.
