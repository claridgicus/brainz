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

- Node >= 26 (the current LTS: root `.nvmrc`, every package's `engines`, CI), TypeScript ~6.0, ESM throughout (`"type": "module"`).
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
---

Body is markdown. Inline [[jwt-tokens]] wiki-links create edges of
relation "references". [[jwt-tokens|display text]] also supported.
```

Frontmatter is YAML only: the opening line is `---` (`---yaml` and `---yml` also work). Any other language after the dashes (`---js`, `---json`, …) is never evaluated. The note counts as having bad frontmatter: it isn't indexed (a note that was indexed leaves the index), `brainz validate` reports it as an error, and no write replaces its file: creating a concept whose file it holds is refused.

Edge types: `references` (inline links) plus any key under `relations:` (conventional: `depends_on`, `part_of`, `constrains`, `supersedes`, `related_to`). Edges are directed; traversal may follow both directions.

### Git-backed vaults

Phase 3 of the git-native data model (vault spec `spec-git-native-datamodel`, sections 4–7 and 9, local half). A vault is **git-backed** when its root has its own `.git` and `brainz.config.json` says `"store": "git"`; `brainz migrate` (or `brainz init --git`) makes one. Every other vault is a **folder vault** and behaves as before (writes go straight to the files, task history in `history/task-events.jsonl`). Opt-in: nothing turns a folder vault into a git one by itself.

```
my-vault/
  .git/                   # the store: refs/heads/<branch> is the source of truth
  brainz.config.json      # committed; "store": "git"
  .gitignore              # .brainz/ and .dreams/
  concepts/…              # notes imported as they were (no re-layout)
  <type>/<id>.md          # new notes; tasks under task/<YYYY-MM>/<id>.md (engine nodePath)
  .brainz/index.db        # derived: the index, keyed by the commit it reflects
  .brainz/index-*.db      # derived: the same, for any other branch a process opened on
  .brainz/meta.db         # side metadata, never committed (below)
```

- **The vault's branch** is recorded by `brainz migrate` in `brainz.config.json` (`"branch"`; the branch HEAD named then). Writes go to it only while HEAD names it: on a detached HEAD (a rebase, a bisect, a tag checked out) or another branch, every write is refused with *"HEAD is detached: check out <branch> …"* / *"HEAD is on <x>, but this vault writes <branch> …"*, and reads keep working from the recorded branch. Brainz never creates or moves another branch, and a missing branch ref never clears the index. Likewise while a git operation is in progress in the working tree (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge/` or `rebase-apply/`: a conflicted merge or pull, a cherry-pick, a revert, a rebase, `git am`), writes are refused (*"a git merge is in progress: finish or abort it, then retry; reads still work"*) and neither the hand-edit import nor the working-tree sync runs, so git's work in progress (conflict markers included) never reaches a commit.
- **Every write is one commit** on the vault's branch, written with plumbing: blobs, trees and the commit as loose objects in `.git/objects`, then the ref moves by **compare-and-swap through `refs/heads/<b>.lock`** (create it exclusively, check the ref still holds the head the write planned against, write, fsync, rename; the same protocol as `git update-ref <new> <old>`, reflog included). Upsert, delete, link, `create_task` (and its duplicate merge), `take_task`, `complete_task`, `set_lane`/`clear_lane`, settings changes and dreams all go through this one pipeline: plan against the head, commit, CAS, and **re-plan against the new head when another writer won**. So the MCP stdio server, the CLI, the web app and a human's `git commit` can write at once with no daemon and no lost write, and a check (a task still open, a near-duplicate absent) is always made against the head the write lands on. A crash mid-write leaves only unreachable objects. Messages carry the trailers of "Git object model" (`Brainz-Actor`, `Brainz-Op`, `Brainz-Node`). A held lock is never broken, however old (git itself holds `index.lock` while a commit's editor is open): a writer waits up to 10 s, then fails naming the lock file; a lock left by a crash is deleted by hand, as with git. Only brainz's own `.brainz/worktree.lock` is broken, when the process it names is gone. When git holds `.git/index` locked, the files are still written and the paths are staged by a later sync.
- **The orphan invariant holds across processes** ("Orphan guard"): upsert, delete (with `reparentTo`'s links in the same commit), `create_task` and a dream's deletes check it inside the commit's plan, against the head the commit lands on, so two processes can't each pass the check and together leave an orphan.
- **`take_task` is atomic across processes.** The claim's status check and its write are one commit: of two processes racing for a task, the loser re-plans, sees it taken and is refused (`already taken (by <who>)`). A `taken` claim whose heartbeat (`max(takenAt, lane heartbeat)`) is past the 30-minute claim TTL is reclaimable, as in the cloud. Folder vaults keep the old check-then-write.
- **The index follows the branch.** `.brainz/index.db` records `indexed_commit`. A reader that sees the ref elsewhere brings the index forward one first-parent commit at a time (a tree diff that skips unchanged subtrees, so the cost is the changed nodes), each in one SQLite transaction that first checks no other process got there first. History the index can't connect to (a rewritten branch) rebuilds it from the root commit. A git vault opens by its real path, so a symlink and the real path share the same rows. The index records the vault root it was built for: a vault moved, copied (`cp -r` with its `.brainz/`) or cloned elsewhere rebuilds its index from history on open. The stdio MCP server refreshes before every tool call; `watch()` polls the ref.
- **One index per branch.** A process keeps the branch it opened on (the recorded branch, else the one HEAD names), so processes on one vault can be on different branches, e.g. when a branch's committed config names itself. Each reads its own branch only, feed and cursors included: another branch's writes show once they are merged into it. `.brainz/index.db` belongs to the first branch that opens it (recorded in the file); any other branch gets its own `.brainz/index-<slug>-<hash>.db`, so no process clears another's index. All of them are safe to delete. `.brainz/meta.db` is shared: it describes tasks and the one working tree, not a branch.
- **Derived history.** Each applied commit's changed nodes give the task history and the feed (below) by the same diff rules the cloud applies per write (lifecycle, feed-only kinds, decision fan-out), stored in the index (`git_commit`, `git_event`). Deleting `.brainz/` rebuilds them from history, identically, so feed cursors stay valid. What is derived depends only on the commits, never on the files' own times, so a fresh clone gets the same feed and burndown. Event times are commit times (seconds). The index records which derivation rules built its history (`history_rules`); one built by older rules is rebuilt on open.
- **Side metadata** (`.brainz/meta.db`, gitignored, loss acceptable): last access and decision acknowledgements, a lane's host-private fields (`machine`, `worktree`, `terminal`) and its heartbeat (`lane.updatedAt`), and which commit the working tree was last synced to.
- **The working tree** is kept in step: after each commit the changed files are written (a note the branch dropped is removed, whoever dropped it, so a delete stays a delete; another file the branch dropped is removed only while git tracks it, so a file untracked with `git rm --cached` is kept) and their `.git/index` entries updated (so `git status` stays clean and a human's `git commit -a` never reverts brainz's writes), unless HEAD names another branch. A file **with a hand edit pending** (the config included) is left as it is, but its index entry still moves to the branch's blob: git shows the edit as an ordinary unstaged change, and a plain `git commit` of other files never reverts a brainz write. (Committing that file itself with git, by `git add` or `git commit -a`, commits it as it stands, as git always does.) **Content the user staged** is never dropped by a brainz write: the write is 3-way merged into the staged version (a note by `mergeNode`, the config setting by setting), so the user's commit carries both; where the two changed the same setting, frontmatter field or lines, the staged version wins there and brainz says so on stderr; a staged version that can't be parsed stays exactly as staged, with a message; a staged removal stays staged. **When brainz commits a hand edit**, the index entry follows the committed file: where the staged version and the file both changed the same setting, field (a list counts whole) or lines, the file wins, so a plain `git commit` never puts an older staged value back; a staged change that doesn't overlap the file's stays staged; a staged version that can't be parsed gives way to the file, with a message, and so does a staged removal of a note whose file was edited. A file or index entry at a version the branch held since the last sync (a human's own `git commit`) is behind, not edited, and is brought up to date. A note git ignores (`.gitignore` files at any depth, `.git/info/exclude`, `core.excludesFile`; asked of `git check-ignore`, so the git binary is needed for it) is never committed, neither by `brainz migrate` nor as a hand edit, so it never reaches the index or search either. A note **edited by hand** is committed by `reindex` (every `Vault.open`, `brainz reindex`) and by `watch()`: each node file that differs from the commit the working tree was synced to becomes one commit (actor `BRAINZ_ACTOR`, else `local`), planned against the head; if the head changed that note meanwhile it 3-way merges (engine `mergeNode`: base = the synced commit, ours = head, theirs = the file), and on overlapping body edits the hand edit wins.
- **Settings are the committed config.** Every process on a git vault uses the `brainz.config.json` committed at its branch's head, not the file in the working tree, and loads it whenever it brings itself up to the branch: the stdio MCP server before every tool call, `watch()` (`brainz web`) on its poll, every write before it plans. So a settings change made by one process (dreaming, task guard, workflow, type schemas, embedding provider) holds in the others from their next call, with no restart; a changed embedding provider is used for new queries and for notes written from then on (stored vectors are not recomputed). A commit whose config is missing or not a JSON object leaves the last good settings in use. A **hand edit** to the file takes effect by being committed, by the same step as a note's (`reindex` and `watch()`, under the same HEAD and git-operation checks). If the head's config changed since the version the edit was based on, the two 3-way merge setting by setting (`dreaming` and `taskGuard` field by field, `typeSchemas` type by type, any other key whole), and where both changed one setting the hand edit wins. A file that is deleted, not a JSON object, or no longer says `"store": "git"` is never committed: brainz says so on stderr, leaves the file as it is, and running processes keep the committed settings. (A process that starts reads the file's `store` and `branch` to find the vault's git store, so fix or `git restore` it first: a mangled file does not open, and one without `"store": "git"` opens as a folder vault.) An edit left over from a brainz that did not commit them has no recorded base: once per vault, it is merged from the committed version it differs least from.
- **`baseCommit`** (optimistic concurrency, contracts 40). `get_concept` and `upsert_concept` return `rev`, the commit the read or write reflects. `upsert_concept {…, baseCommit: <rev>}` 3-way merges the edit onto the note as it is now when it changed since `rev` (per-field frontmatter, set merges, diff3 body: see "Node merge"), and when both changed the same body lines it writes nothing and answers `isError`: `Error: …` then the `{conflict: "merge", nodes: [{id, base, ours, theirs}]}` JSON (contracts `mergeConflictSchema`). An unknown `baseCommit` is an error. A folder vault refuses `baseCommit`; so does the cloud until it stores vaults in git.
- **Dreams** commit their ops as one `dream` commit planned against the head: when the head moved since the dream's snapshot, the snapshot is retaken and the plan re-made (deterministically, no second LLM call) before it commits. `dream revert` is one `revert` commit whose conflict check (each file still exactly as the dream wrote it) runs against the head it commits on. Dream diaries stay in `.dreams/` (not committed yet).
- **`brainz migrate`**: `git init` (no git binary needed) unless the vault root already is a repository; then `history/task-events.jsonl` replays as an orphan chain of history commits, one per task and instant (author = the event's `by`, date = its `at`), each rewriting only that task's lifecycle frontmatter and carrying its events verbatim in the message (trailer `Brainz-History: legacy`); then one **import commit** (trailer `Brainz-Import: legacy`) with every note as-is, the config with `"store": "git"` and the `.gitignore`. Its first parent is the history chain, its second the repository's previous head, if any (with no task log there is no chain, and the previous head is its first parent). The repository's commits before the import are backfill: burndown counts the events they make, the feed never shows them. The JSONL is removed, `.git/index` written and the vault reopened. Burndown reads the replayed events, and a task that predates the log gets its history rebuilt from its fields (hidden from the feed, like the cloud's reconciled rows). A task note without `createdAt` is dated by its file's birth time at the migration, which the import commit's message carries (one `{"at", "task", "kind": "created", "backfilled": true}` line per task); without such a line (an import made before they were recorded) it is dated by the import commit. Idempotent (`already`); a run interrupted after its import commit (a crash, or git holding `index.lock`) is finished by running it again. Task events the folder vault logged in between are not replayed (the notes they changed are committed as hand edits); their lines are kept verbatim in an untracked `history/task-events.unmigrated.jsonl`. Stop other brainz processes on the vault (MCP servers, `brainz web`) before migrating: one that still has it open as a folder vault keeps writing files directly. An existing repository is refused before anything changes when HEAD is detached, a merge is unfinished, or its `.git/index` can't be rewritten faithfully (index version 4, a split index, sparse directories). Like git, brainz counts a directory as a repository only when its `.git` (a directory, or a gitfile pointing to one) has a HEAD naming a ref or commit plus `objects/` and `refs/`, and stops at `GIT_CEILING_DIRECTORIES`: a stray `.git` (empty, or holding only `info/`, `hooks/` and `description`) neither makes the vault root a repository nor encloses it (migrate completes a vault root's own). A damaged `.git` (anything else that is not a whole repository, e.g. `objects/` or `refs/` without a valid HEAD, a lone HEAD or config, or a gitfile naming a missing git dir), in the vault root or above it, is refused with its path and nothing changes: brainz never walks past it or initialises over it, and a `"store": "git"` vault whose `.git` is damaged does not open. A vault inside another repository needs `--standalone` (its own nested repository); `--embedded` (committing into the enclosing repository) is phase 8 and is refused.

A note may also carry typed values under a `fields:` map (see "Typed concept schemas"): structured data kept apart from the body.

## `@brainz/core` public API (exact contract — other packages import this)

```ts
// ---- types ----
export type ConceptType = "concept" | "feature" | "decision" | "constraint" | "pattern" | "glossary";
export type ConceptStatus = "active" | "draft" | "deprecated";

export interface ConceptMeta {
  id: string; title: string; type: ConceptType; status: ConceptStatus;
  product?: string; tags: string[]; filePath: string;      // absolute path
  createdAt?: string; updatedAt?: string;                  // ISO dates from frontmatter if present
  lastAccessedAt?: string; lastAccessedBy?: string;        // side metadata, never in the note (see Last accessed)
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
  listConcepts(filter?: { product?: string; type?: ConceptType; tag?: string; notAccessedSince?: string }): ConceptMeta[];
  recordAccess(ids: Iterable<string>, by?: string, now?: Date): void;  // see Last accessed
  assembleContext(opts: ContextOptions): Promise<ContextBundle>;
  upsertConcept(input: UpsertInput & { baseCommit?: string }): Promise<Concept>;   // writes/updates the .md file (a commit in a git-backed vault), reindexes it; a stale baseCommit merges or throws MergeConflictError
  link(from: string, to: string, relation?: string): Promise<void>; // default "related_to"; edits frontmatter of `from`
  takeTask(args: { id?: string; takenBy?: string }): Promise<{ task: Concept; priorMark?: string }>;  // atomic in a git-backed vault
  completeTask(id: string, outcome: string): Promise<Concept>;
  setLane(args: { id: string; lane?: TaskLanePatch; state?: LaneState | null }): Promise<Concept>;   // git-backed vaults only
  clearLane(id: string): Promise<Concept>;                                                       // git-backed vaults only
  taskFeed(opts: TaskFeedOptions): Promise<TaskFeedResult>;                                      // git-backed vaults only
  refresh(): Promise<void>;                    // git-backed: bring the index up to the branch head
  readonly isGit: boolean; readonly rev: string | null; readonly branch: string | null;
  stats(): VaultStats;
  close(): void;
}
export function migrateVault(dir: string, opts?: { standalone?: boolean; embedded?: boolean }): Promise<MigrateResult>;  // brainz migrate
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
| `search_concepts` | `{query, mode?, product?, tags?, type?, limit?, notAccessedSince?}` | hits: id, title, type, score, snippet |
| `get_concept` | `{id, accessedBy?}` | full markdown + meta + direct neighbors list (records an access, see Last accessed); a task also gets `decisions` / `decisionsTotal` / `decisionsSince` (+ `decisionsAckedAt`), see Decision flow |
| `get_related` | `{id, depth?, limit?, relations?}` | related nodes w/ distance & path relations |
| `get_context` | `{query?, ids?, product?, depth?, tokenBudget?, accessedBy?}` | **the flagship**: assembled markdown bundle for injection into a coding agent's prompt; a task in `ids` adds a Decisions section (Decision flow) |
| `upsert_concept` | `{id?, title, body, type?, product?, tags?, relations?, fields?}` | saved concept meta (+ `fields`); a decision/constraint linked to nothing adds `warning` + `suggestedScopes`; a write its type's schema refuses is an `isError` with `fieldErrors` (see Typed concept schemas) |
| `ack_decisions` | `{taskId, by?}` | `{task, ackedAt, acked}`: marks the task's inherited decisions read (Decision flow) |
| `ask_decision` | `{question, title?, details?, options?, recommended?, allowFreeText?, key?, askedBy?, repo?, lane?, blocks?, governs?, context?, urgency?}` | `{decision, existing, autoLinked?}` at once, without waiting for an answer (see Decision requests; all four are cloud-only for now) |
| `get_decision` | `{id}` | `{decision, body}` |
| `list_decisions` | `{state?, since?, askedBy?, lane?, limit?}` | `{total, decisions}`: pending oldest first, then answered newest first |
| `answer_decision` | `{id, option? \| text?, note?, by?}` | `{decision}`; a refusal is `isError` with `{error, code, decision?}` |
| `link_concepts` | `{from, to, relation?}` | ok |
| `list_concepts` | `{product?, type?, tag?, notAccessedSince?}` | metas |
| `burndown` | `{scope?, from?, to?, bucket?, unit?, staleAfterHours?, metrics?}` | BurndownResult (see Burndown) |
| `task_events` | `{since?, limit?, tags?, epic?}` | `{events, cursor, hasMore, reset?}` (see Task event feed). Cloud vaults and git-backed local vaults; on a folder vault the stdio server answers `isError` "task_events needs a git-backed vault: run `brainz migrate` …" |
| `set_lane` | `{id, lane?, state?}` | `{task}` (see Orchestration protocol). Cloud and git-backed local vaults, as above |
| `transition_task` | `{id, to, note?, by?}` | `{task, from, to}`; a refused move is `isError` with `{error, from, to, allowed}` (see Task workflows) |
| `clear_lane` | `{id}` | `{task}`. Cloud and git-backed local vaults, as above |
| `vault_stats` | `{}` | VaultStats |

Tool descriptions must tell an orchestrator **when** to call them (e.g. get_context: "Call before delegating a coding task; inject result into the subagent prompt."). All responses are JSON text content; get_context returns the markdown directly.

### MCP tool annotations

Every tool in every registry (`MCP_TOOLS`, `PUBLIC_MCP_TOOLS`, `CLOUD_MCP_TOOLS` in `@brainz/contracts`) declares a `title` and an explicit, complete `annotations` set — `readOnlyHint`, `destructiveHint`, `openWorldHint`, all true/false, none omitted (`toolAnnotationsSchema`). The stdio server and both cloud `/mcp` surfaces register them verbatim as MCP `ToolAnnotations` (plus `title`), so `tools/list` carries them. Meanings: **readOnly** = never changes vault/account state; **destructive** = may delete or overwrite existing data (false = additive writes or task-state transitions only); **openWorld** = reaches outside Brainz (sends email, calls an external LLM). These are the justifications submitted to the Anthropic/OpenAI directories; a change to a handler's side effects must update its row here and in `registry-integrity.test.ts`.

| tool | readOnly | destructive | openWorld | why |
|---|---|---|---|---|
| `search_concepts`, `get_concept`, `get_related`, `get_context`, `list_concepts`, `vault_stats`, `list_tasks`, `burndown`, `task_events`, `get_decision`, `list_decisions` | ✓ | — | — | pure reads of this vault's index (and, for `burndown` / `task_events`, its task history) |
| `session_hook` | ✓ | — | — | returns a playbook text; the caller applies any edits itself |
| `upsert_concept` | — | ✓ | — | overwrites an existing note's title/body/fields when the id exists |
| `delete_concept` | — | ✓ | — | permanently removes a concept and its outgoing edges |
| `dream` | — | ✓ | ✓ | `run` merges/tombstones duplicates (`revert` restores preimages); REM calls an LLM provider (Workers AI or the account's BYOK key) |
| `link_concepts` | — | — | — | adds an edge to frontmatter |
| `create_task` | — | — | — | creates a new task concept; never overwrites (an existing id is refused). `duplicateOf` only appends an "Also reported" section and merges tags/codeAreas/relations into the named task (and `reopen` reopens it if done) |
| `take_task`, `complete_task` | — | — | — | task lifecycle transitions; `complete_task` appends an Outcome section |
| `set_lane`, `clear_lane` | — | — | — | write one task's lane field and its `job-*` tags; title, body and lifecycle untouched |
| `transition_task` | — | — | — | moves one task to another workflow state (and its bucket's lifecycle fields); title and body untouched |
| `ack_decisions` | — | — | — | records one task's decision acknowledgement (side metadata, never the note) |
| `ask_decision` | — | — | — | creates a pending decision concept; a repeated ask writes nothing |
| `answer_decision` | — | — | — | moves one pending request to answered, once; it never changes an answer already given |
| `onboard`, `sync` | — | — | — | `start`/`status` read; `complete` stamps onboarding/sync time and writes or appends the vault's own onboarding-summary note |
| `signup` | — | — | ✓ | provisions a new workspace; with `email` it sends a claim email |
| `sign_in` | — | — | ✓ | emails a magic sign-in link |
| `claim` (cloud) | — | — | ✓ | emails a claim-approval link |

## `@brainz/cli` — `brainz` binary (commander)

```
brainz init [dir] [--git [--standalone]]  # scaffold vault + config + sample note; --git also puts it on git (--standalone inside another repository, like migrate)
brainz add <title> [--type --product --tags --body|--stdin]
brainz search <query> [--mode --product --limit]
brainz show <id>
brainz related <id> [--depth]
brainz link <from> <to> [--relation]
brainz context (--query <q> | --ids a,b) [--budget N]
brainz reindex | validate              # validate: broken links, dup ids, bad frontmatter → exit 1 on errors
brainz burndown [scope] [--from --to --bucket --unit --stale-hours --metrics]  # task burndown/velocity/projection (see Burndown)
brainz task-events [--since <cursor>|now --limit --tags a,b --epic <id>]  # the task event feed (git-backed vaults; a folder vault exits 1 "… needs a git-backed vault: run `brainz migrate` …")
brainz migrate [--standalone]          # put a folder vault on git (see "Git-backed vaults"); --embedded is refused (not supported yet)
brainz create-task <title> [--body|--stdin --domain --epic --realizes --governed-by --tags --code-areas --duplicate-of [--reopen] --force --state]  # create_task guard; a refusal exits 1
brainz transition <id> <to> [--note --by]  # move a task to another workflow state (see Task workflows)
brainz decision ask|list|get|answer       # not supported on local vaults yet: exits 1 saying so (see Decision requests)
brainz workflow [--set <file.json> | --reset]  # show / replace / reset the vault's task workflow
brainz mcp [--vault dir]               # run MCP stdio server
brainz web [--vault dir --port 4680]   # run graph-view web app
brainz login [--server <url> --name <name>]  # sign this machine in to Brainz Cloud; prints a code, never opens a browser
brainz logout                          # revoke the token and delete ~/.config/brainz/credentials
brainz vault create <slug> [--name]    # create a cloud vault
brainz key create --vault <slug> --out <file> [--name]  # cloud vault key into a new 0600 file (here --vault is a cloud slug or id)
brainz service-key create --prefix <p> --out <file> [--name --scopes a,b]  # service key into a new 0600 file
```

The last five talk to Brainz Cloud and touch no local vault: SPEC-CLOUD.md "Terminal device login".

Global `--vault <dir>` (default cwd). Human-readable output; `--json` flag for machine output. Each `--json` shape is a schema in `@brainz/contracts` (`packages/contracts/src/cli.ts`): `init` prints `cliInitJsonSchema` (`{dir, created, skipped}` plus `git: {branch, commit}` with `--git`), `migrate` prints `cliMigrateJsonSchema` (`{status: "migrated"|"already", dir, branch, commit, historyCommits, events, concepts, edges}`) and `task-events` prints `cliTaskEventsJsonSchema` (the `task_events` output). `transition` prints `cliTransitionJsonSchema` (`{task, from, to}`, the `transition_task` output) and `workflow` prints `cliWorkflowJsonSchema` (`{workflow, isDefault}`).

## `@brainz/web` — graph view

- Small HTTP server (node http or express) on `--port` (default 4680): serves static frontend + JSON API: `GET /api/graph` (nodes+edges), `GET /api/concept/:id` (incl. body), `GET /api/search?q=`, `GET /api/stats`.
- Frontend: single page, **no framework needed** (or lightweight): force-directed graph via `d3-force` rendered to SVG/canvas. Color by `type`, size by degree. Click node → side panel with rendered markdown (use `marked`), list of edges, button to focus neighborhood. Search box filters/highlights. Dark theme.
- Bundle with esbuild to `dist/public`; no CDN dependencies at runtime.

## Conventions

- Never throw raw exceptions across the MCP boundary — return `isError` content.
- All ids are slugs: lowercase alnum + dashes; `slugify()` lives in core.
- Wiki-links to unknown ids are allowed (they're "pending" concepts); `validate` reports them as warnings, not errors.

## Known limitations

- **The task event feed and lanes need a git-backed vault locally.** Git-backed local vaults ("Git-backed vaults" above) have both. On a **folder vault**, `task_events`, `set_lane` and `clear_lane` on the stdio server return `isError` *"<tool> needs a git-backed vault: run `brainz migrate` to put this vault on git (see SPEC.md "Git-backed vaults")"*, and `brainz task-events` exits 1 with the same text. A folder vault's writes are also not safe across processes (MCP stdio, CLI and web write files with no lock, and two `take_task` calls can both claim one task): migrate it.
- **Decision requests are cloud-only.** On a local vault, folder or git-backed, the four decision request tools and `brainz decision` write nothing and refuse (see "Decision requests").
- **The git-native data model is in progress** (`decision-git-native-datamodel`, `decision-git-in-the-do-lifecycle-on-main`, James, 2026-12-13). Local vaults can be on git now (phase 3). The cloud store is still the VaultDO's SQLite (phase 4), only one branch is written (no `branch` parameter, lane branches or merges yet: phase 5), and dreams are commits on the branch, not `dream/<id>` branches (phase 6). Design: the Brainz spec `spec-git-native-datamodel`; build: epic `epic-git-native-datamodel`.
- **Planned: provenance reads and propose/approve** (on the git data model; approved by James, `decision-proposals-defaults`, 2026-12-17). Each field's writer, source, trust and approver are read from commit trailers; a `read_facts` data mode returns fields as JSON with provenance; untrusted text is wrapped in a `<brainz-data trust="untrusted">` envelope in prose reads. Drastic writes (deletes, key-field overwrites, bulk edits, per a per-vault policy that is on by default and owners can turn off) become `proposal/<id>` branches that an approver merges (which also makes their text trusted) or rejects. Nothing of this exists yet. Design: the Brainz spec `spec-provenance-and-proposals`; build: epic `epic-platform-store`.
- **Dream and revert concurrency.** Cloud sweep steps never overlap each other (SPEC-CLOUD.md "Scheduling (cloud)", sweep lease); what is left is a dream against other writers. A dream plans from a snapshot. In the cloud a dream write merges only the fields it changed onto the row as it is now (`mergeDreamConcept`), so a lane, claim or tag written meanwhile is kept; but a link redirect replaces the whole body (an Outcome appended meanwhile can be lost), a planned promotion or edit doesn't re-check that the concept still exists or is still eligible, a dream that fails half-way has no revert record yet, and revert checks conflicts before it protects the restore. That is the task `dream-concurrency-dream-merge-redirect-promote-and-revert-never-erase-concurrent-writes` (cloud first).

## Orchestration protocol (runner-agnostic)

Per the decision `decision-graph-run-orchestration` (James, 2026-11-20): **the graph is the orchestrator's state.** An orchestrator ("runner") keeps lane state on the Brainz task, reads it back at the start of every loop, and reacts to the task event feed rather than to its own memory, so compaction, a crash or a second runner loses nothing. Brainz defines the protocol and imposes no runner: herdr's `m*` toolkit is the first adapter and the `brainz-orchestrate` plugin (below) is another. Everything here is reachable over MCP (`task_events`, `set_lane`, `clear_lane` plus the task tools) and over REST with an API key, so a bash client with `curl` and `jq` can implement it. **Cloud vaults and git-backed local vaults** (see "Known limitations"): the herdr orchestrators run on cloud vaults. On a git-backed local vault a lane's `machine`, `worktree`, `terminal` and heartbeat (`updatedAt`) live in `.brainz/meta.db`, never in a commit, so a heartbeat-only `set_lane` makes no commit and no feed event.

### Task state

| state | encoding | written by |
|---|---|---|
| queued | `taskStatus: open`, tag `ready` (`needs-<person>` while blocked on a decision) | anyone (`create_task`, board, `upsert_concept`) |
| running | `taskStatus: taken`, `takenBy: <runner>:<branch>`, tag `job-running`, `lane` set | worker `take_task`; runner `set_lane {state: "running"}` |
| awaiting review | tag `job-review` | runner `set_lane {state: "review"}` when the worker reports ready |
| stuck | tag `job-stuck` (removed when the worker resumes) | runner `set_lane {state: "stuck"}` |
| PR open | tag `job-pr`, `lane.review` / `lane.gate` as known | runner `set_lane {state: "pr"}` |
| landed | `taskStatus: done` via `complete_task` whose outcome names the commit (or PR URL) and what was verified; lane and `job-*` tags removed | runner `complete_task`, then `clear_lane` |
| released | `taskStatus: open` (no `takenBy`/`takenAt`), tag `released`, lane cleared | runner `upsert_concept {taskStatus: "open"}` (clears the claim) + `clear_lane` |

`job-running`, `job-review`, `job-stuck` and `job-pr` are mutually exclusive: `set_lane` with `state` removes the other three. They are ordinary tags, so they show in `list_tasks`, filter the feed (`tags=job-stuck`) and are scope events in the history.

### Lane fields

A task's `lane` is a structured field (VaultDO column `lane_json`; `lane` on every concept and task wire shape, contracts `taskLaneSchema`). All values are strings; unknown keys are dropped.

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
- **`clear_lane {id}`** / **`DELETE …/tasks/:id/lane`**: removes the lane and all four `job-*` tags. Returns `{task}`. **On a task that is still `taken` the last heartbeat stays** (`lane` reads `{updatedAt}`, engine `clearedLane`): clearing a lane neither ends nor renews the holder's lease. The feed event is still `lane: null`. A bare heartbeat belongs to the claim, so it reads as no lane once the task is not `taken` (`laneAsRead`), whichever order a runner clears and completes or releases in, and it never counts for a later claim (the cloud drops it when the claim ends; a git-backed local vault keeps in `lane_meta` which claim it was made for, since `meta.db` serves every branch).
- `upsert_concept` never touches `lane` (it keeps the stored one), so an agent editing a task body can't drop a lane.
- **No lost writes.** A lane write merges into the lane as stored at the moment of the write, never into a copy read earlier, so two runners (or a heartbeat and a review) patching different fields both land, and an edit to the same task is never undone.
  - *Cloud.* `set_lane` / `clear_lane` are one synchronous update of the row (lane, tags, history) in the VaultDO. Every upsert awaits its content hash *before* reading the stored row, so nothing lands between its read and its write (a claim taken meanwhile stays taken). `complete_task` hashes, then re-reads and commits only if the whole row is unchanged and still a `task` (else retries, then 409).
  - The row and its history are written in one synchronous section of the VaultDO, so they commit together: no lane or task change lands without its event. Embeddings are stored only if the concept's hash is still the one embedded.
  - A dream write merges onto the row as it is now (engine `mergeDreamConcept`): only fields the dream changed take the dream's value, so a lane, claim, tag or edit written after the dream's snapshot is kept; the lane and burndown fields always stay the row's.
- Annotations: both readOnly —, destructive —, openWorld — (task-state writes on one task).

### Lease and stale rules

- A claim's **heartbeat** is the later of `takenAt` and `lane.updatedAt` (engine `claimHeartbeat`). The cloud's claim TTL (30 min: `staleClaim` on `list_tasks`, reclaimable by `take_task`) is measured from it (a claim with neither is stale: engine `isClaimStale` = `!isClaimFresh`), so **a runner keeps its lease by calling `set_lane` at least every 30 minutes** while a worker is alive (any call, e.g. `set_lane {id, lane: {head}}` from its watch loop).
- A runner owns the tasks whose `lane.runner` and `lane.machine` are its own. It never edits another runner's lane. A task `taken` with a fresh heartbeat and someone else's lane is left alone.
- **Stale** = heartbeat older than the runner's lease (`leaseMinutes`, default 60; never less than the 30-minute claim TTL). The owning runner then checks its worker (peek): alive ⇒ heartbeat; gone ⇒ relaunch, or release the task (`released` row above) once the user agrees. A different runner may release someone else's stale task only after the user agrees.
- **Reclaiming keeps the workflow state.** A reclaim changes no bucket, so a ticket parked in a later `taken` state (`needs_merchant`) stays in it, with no `transition` event; only the holder and `takenAt` change. A `taken` task is reclaimable on the same 30-minute rule whatever state it is in and whoever holds it, and a move inside the `taken` bucket is not a heartbeat.
- **take_task retries.** `take_task {requestId}` makes the claim safe to retry when its answer is lost: the store remembers for a day after the claim which task each `requestId` claimed (side table `task_claim_request`, per authenticated caller in the cloud; `brainz migrate` carries it over), and a repeat returns that task with a rebuilt briefing (`decisionsSince` from the same mark), claiming nothing and recording nothing. If that claim has gone stale but nobody took it, the repeat renews it, still with the first claim's mark. If it has ended (completed, released or passed on, even if the same holder and time are written back later), or the repeat names another `id`, the call is refused; it never claims a second task. Locally the record is reserved before the claim is written, so a call that died in between, and two calls with one id at once, end on the same task; when the record can't tell whether the claim was stored, the task history does, so a task released meanwhile is not taken again. In the cloud and in a folder vault the write that ends a claim closes its record. In a git vault the record names the claim's commit (made unique by a random `Brainz-Claim` trailer): the claim stands while the branch has that commit and no later one took, released, completed, reopened or deleted the task, and a retry whose branch moved while it was being answered is judged again. Without a `requestId`, each call is a new claim, because one caller may hold many (an orchestrator claiming for several lanes). Engine `checkClaimRetry`. `CONTRACTS_VERSION` 49.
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
- Start by capturing the head (`since: "now"`, no events) **before** the first reconcile, then reconcile, then consume from that cursor. The head is the last committed event: the VaultDO writes a change and its events in one synchronous section, so a head can't move past a change that hasn't landed. A head taken after the reconcile would skip whatever changed in between. Or omit `since` to replay the whole log. After a `reset`, do the same: the reset's `cursor` is the head captured before you reconcile.
- Each response has `cursor` (send it back as `since`) and `hasMore` (another page is ready: call again at once). Save the cursor only after handling the page, so a crash re-reads it; handlers must be idempotent (events can repeat after a crash, never be skipped).
- `reset: true` (the cursor is malformed, from another store, ahead of the log, older than the retained log, or the local log was rewritten): no events are returned and `cursor` is the head. Reconcile from `list_tasks`, then continue from that cursor.
- Filters (`tags`, `epic`) choose what is returned; the cursor still advances past what they skip.
- There is no push: poll (e.g. every 15–60 s, or on a wake-up). An empty page returns the same cursor.

A bash client, against Brainz Cloud with an API key:

```sh
set -euo pipefail
ORIGIN=https://brainz.brownmatter.ai
AUTH="Authorization: Bearer $BRAINZ_KEY"               # a bz_ key for the vault
VAULT=$(curl -fsS -H "$AUTH" "$ORIGIN/api/keys/self" | jq -r .vaultId)
CUR_FILE=~/.cache/myrunner/brainz.cursor
mkdir -p "$(dirname "$CUR_FILE")"

# GET a feed page; print it only if the request succeeded and it is a feed page
feed() {
  local out code
  out=$(curl -sS -G -H "$AUTH" -w '\n%{http_code}' "$ORIGIN/api/vaults/$VAULT/task-events" "$@") || return 1
  code=${out##*$'\n'}; out=${out%$'\n'*}
  [ "$code" = 200 ] || return 1
  jq -e '(.cursor | type == "string") and (.events | type == "array")' >/dev/null <<<"$out" || return 1
  printf '%s' "$out"
}
# replace the saved cursor atomically, never truncating it
save_cursor() { printf '%s\n' "$1" > "$CUR_FILE.tmp" && mv "$CUR_FILE.tmp" "$CUR_FILE"; }
# rebuild the runner's view from the graph: the open (ready) pile and the running lanes
reconcile() {
  curl -fsS -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/tasks?taskStatus=open" | jq -c '.tasks[] | select(.tags | index("ready")) | {id, tags}'
  curl -fsS -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/tasks?taskStatus=taken" | jq -c '.tasks[] | {id, takenBy, tags, lane}'
}
# set -e ignores a failed $(…) inside case, [ ], an argument or < <(…), so every
# jq read is its own assignment, which does fail the script (or `|| return 1`).
handle() {   # one event; any failure aborts the poll before the cursor moves
  local kind task scope change
  kind=$(jq -r .kind <<<"$1") || return 1
  task=$(jq -r .task <<<"$1") || return 1
  case "$kind" in
    scope_added) scope=$(jq -r .scope <<<"$1") || return 1
                 if [ "$scope" = tag:ready ]; then echo "launch $task"; fi ;;
    decision)    change=$(jq -r '.change + " " + .concept' <<<"$1") || return 1
                 echo "decision $change on $task" ;;
  esac
}

# first start: capture the head FIRST, then reconcile, then consume from the captured cursor
if [ ! -s "$CUR_FILE" ]; then
  head=$(feed --data-urlencode "since=now")      # set -e: no head, no start (retry later)
  reconcile
  cursor=$(jq -r .cursor <<<"$head")
  save_cursor "$cursor"
fi

# one poll: fetch and check, handle every event, and only then store the new cursor
since=$(cat "$CUR_FILE")
page=$(feed --data-urlencode "since=$since" --data-urlencode "limit=200")
reset=$(jq -r '.reset // false' <<<"$page")
cursor=$(jq -r .cursor <<<"$page")
if [ "$reset" = true ]; then
  reconcile                                     # the reset's cursor is the head; rebuild, then go on from it
else
  events=$(jq -c '.events[]' <<<"$page")
  while IFS= read -r ev; do
    [ -n "$ev" ] || continue                    # no events: one empty line
    handle "$ev"
  done <<<"$events"
fi
save_cursor "$cursor"                           # hasMore=true ⇒ poll again now

# lane state and heartbeat
curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/json' \
  "$ORIGIN/api/vaults/$VAULT/tasks/$TASK/lane" \
  -d '{"state":"running","lane":{"branch":"task-feed","runner":"herdr","machine":"box","head":"ad422aa"}}'
curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/json' \
  "$ORIGIN/api/vaults/$VAULT/tasks/$TASK/lane" -d '{"state":"review","lane":{"review":{"verdict":"approve","sha":"ad422aa"}}}'
curl -fsS -X DELETE -H "$AUTH" "$ORIGIN/api/vaults/$VAULT/tasks/$TASK/lane"   # after complete_task
```

Folder vaults don't have the feed or lanes (see "Known limitations"); git-backed local vaults do, over MCP stdio and `brainz task-events`.

## Task event feed

**Cloud vaults and git-backed local vaults** (see "Known limitations"). On a git-backed local vault the log is derived from the branch's commits (see "Git-backed vaults"); the rest of this section holds for both. One log, two readers: the feed is burndown's task history in the VaultDO's `task_event` table ("Task history (events)" below) plus five **feed-only kinds** burndown never replays. Every VaultDO write path that records the burndown diff also records them, in the same synchronous section (lifecycle events first). Shapes: contracts `taskFeedEventSchema` / `taskFeedResultSchema`; engine `task-feed.ts` (pure).

| kind | fields | when |
|---|---|---|
| `created`, `taken` (`by`), `released`, `done` (`by`), `reopened`, `deleted` | | lifecycle (see burndown) |
| `scope_added` / `scope_removed` | `scope`: a container id (epic, feature, iteration, … via `part_of`/`realizes`) or `tag:<tag>` | tag, epic, iteration and other membership changes |
| `estimated` | `points` (null = cleared) | |
| `edited` | `fields`: any of `title`, `body`, `type`, `status`, `product`, `codeAreas`, `startDate`, `endDate`, `relations` (non-membership edges, wiki-links included), `refs` | a task's other fields changed (complete_task's Outcome is a `body` edit) |
| `decision` | `concept` (the decision/constraint id), `change`: `created` / `edited` (+ `fields`, which can also name `tags`: a decision has no lifecycle, so a tag flip such as `pending` → `approved` is an edit) / `linked` / `unlinked` / `deleted`; `via` (fan-out only): the scope it reached the task through | a `decision` or `constraint` linked to the task (an edge either way, typed or wiki-link) was written; one event per linked task. Linking from the task's side gives `linked` / `unlinked` too. A decision linked to a feature, epic, domain or other scope reaches every open or taken task inside it the same way, with `via` (see Decision flow) |
| `lane` | `lane`: the new lane, or `null` when cleared | `set_lane` / `clear_lane` changed it |
| `transition` | `from`, `to` (workflow states), `by?` (advisory label), `note?`, `actor?` (cloud: the authenticated caller, `user:<id>` / `key:<id>`) | the task's effective workflow state changed (transition_task, or a take/complete/reopen/upsert that moved it; see Task workflows) |
| `decision_answered` | `concept` (the request's id), `option` (the chosen option's id) or `text`, `note?`, `by` (advisory label), `askedBy`, `actor` | cloud vaults only: a decision request was answered: one event per task it blocks, or one whose `task` is the request's own id when it blocks none (see Decision requests) |

Every event has `at` (ISO) and `task`. Events are returned in **append order** (the order they were recorded), which is the cursor order; `at` normally rises with it. Synthesized pre-log events that burndown persists (`backfilled: true`) never appear in the feed.

- **Input.** MCP `task_events {since?, limit?, tags?, epic?}`; REST `GET /api/vaults/:vaultId/task-events?since=&limit=&tags=a,b&epic=` (session or bearer, viewers allowed); `brainz task-events --since --limit --tags --epic [--json]` on a git-backed local vault. (On a folder vault, `task_events` and `brainz task-events` answer "… needs a git-backed vault".) `limit` 1–500, default 100. `since` omitted = from the oldest retained event; `since: "now"` = the head, no events. On a git-backed local vault, history replayed by `brainz migrate` (the `Brainz-History` commits), the events of the repository's own commits before the import commit, and task history rebuilt from a note's fields are hidden from `task_events` (like `backfilled` events): burndown counts them, the feed never returns them, so a read from the start begins with what happened after the migration.
- **Output.** `{events, cursor, hasMore, reset?}`. At most 5,000 log entries are scanned per call, so a filtered read over a long gap returns early with `hasMore: true`.
- **Poll cost.** Bounded by the page, not the log: the head and oldest rows are two `seq` (rowid) lookups, and the graph is read only when `tags` or `epic` is given. An idle unfiltered poll at the head reads two index entries.
- **Cursor** (opaque; clients only store and return it): cloud `tf1.do.<seq>` (the `task_event.seq` after the last row read). Monotonic. **Reset** when it doesn't decode or isn't exactly that shape (`tf1.do.1.extra` is not a cursor), points past the head, or points before the oldest retained row. A git-backed local vault's cursor is `tf2.<commit>[.<n>]`: the first-parent commit whose events were read and how many of them (`tf2.<commit>` = all, `tf2.root` = before the first commit; engine `encodeGitFeedCursor`). It resets when it doesn't decode (a `tf1.` cursor included) or names a commit not on the branch's first-parent history; events within a commit are in a fixed order, so a cursor survives an index rebuild. From the first commit that holds a note whose frontmatter can't be read (not YAML, or broken), `<n>` counts from 1,000,000: a cursor from a version that still read such notes re-reads its commit from the start instead of skipping an event.
- **Retention.** The VaultDO keeps the whole log today (burndown needs it); the reset rule covers a future prune.
- **Filters** (AND-ed). `tags`: the task carries one of them now, or the event adds/removes one (`scope: "tag:<t>"`). `epic` (any container id): the task is in its burndown closure now, or the event moves it in or out: its `scope` is in the closure now, or was inside it when recorded (each container `scope_added` / `scope_removed` row stores the scope's ancestors then, `within`, internal to the store and never on the wire), so removing a task from feature F and then F from the epic still shows the removal. An unknown `epic` is an error (MCP `isError`, REST 404). A deleted task's events match only through a scope event.
- **Annotations.** `task_events`: readOnly ✓, destructive —, openWorld —. It is not in `PUBLIC_VAULT_READ_TOOL_NAMES` (like `list_tasks`).

## Decision flow

Decisions follow tasks through the graph (Brainz decision `decision-graph-run-orchestration`, point 3): when a task is taken or read, the decisions and constraints governing it **and its ancestors** come with it, and a decision recorded later reaches every open or taken task it affects, flagged as new. Single source: engine `decisions.ts` (pure); shapes: contracts `decisions.ts`.

- **Inherited decisions.** A task inherits every `decision` / `constraint` concept linked to the task itself or to an **ancestor**: any concept reached up its `part_of` / `realizes` edges (feature → epic → domain), breadth-first, cycle-safe, at most 6 hops, never walking through a decision. "Linked" is any edge in either direction (typed relation or wiki-link). Each entry (`InheritedDecision`) carries `id, title, type, status, from` (the task or ancestor it came through, nearest wins), `relation`, `depth` (0 = the task), `at` (the decision's last write: `updatedAt`, else `createdAt`; locally the note's file mtime) and, when it supersedes others, `supersedes`. Ordered newest first (undated last), then nearest, then id; capped at 30 (`decisionsTotal` counts all). The whole list is marked before the cap, and the cap keeps every new decision (`capDecisions`): an old decision linked late is never cut, and when more than 30 are new the list grows to hold them all, so `ack_decisions` never marks read one that was not listed.
- **Supersede.** `A supersedes B` (or `B superseded_by A`), both decisions/constraints, folds B under its newest successor: the successor is listed instead (on B's path when it isn't linked to the scope itself) with B in `supersedes`. A supersede cycle keeps both.
- **New since.** A task's **mark** is the later of its `takenAt` (while `taken`) and its last acknowledgement; done tasks and never-taken, never-acked tasks have none. A decision is **new** (`new: true`, listed in `decisionsSince`) when its `at` is after the mark, or (cloud) a `decision` feed event delivered it, or a decision it folds, to the task after the mark (unlinked/deleted events don't count). Locally there is no feed, so a link added from the scope's side alone is not flagged.
- **take_task** returns `decisions`, `decisionsTotal` and `decisionsSince` and prepends a `## Decisions (inherited)` section to `context.markdown` (one line per decision: title, id, type, day, where it came from, **NEW**, folded predecessors). `decisionsSince` is measured from the mark **before** this claim (a reclaimed stale claim, or a re-take after an ack); a first take has none.
- **Token budget.** Decisions sections count against the briefing's budget (`fitDecisionsSections`): together they take at most half of it (an equal share per task), dropping old decisions before new ones and saying "…and N more" (and how many of those are new); the briefing is assembled in what is left. `truncated` is true when either part was cut, and `approxTokens` covers both. take_task's budget is 4000.
- **get_concept** on a task adds the same fields plus `decisionsAckedAt`; **get_context** prepends a Decisions section for each task passed in `ids` (at most 3; headed `Decisions for <title> (<id>)` when more than one). **list_tasks** adds `decisionCount` and `newDecisionCount` per task when non-zero.
- **ack_decisions `{taskId, by?}`** records `{at: now, by}` for the task (one row per task, latest wins) and returns `{task, ackedAt, acked}` (the ids that were new). Unknown id or non-task ⇒ error. Acks are side metadata (table `decision_ack`, like `concept_access`): never in the note. Locally they live in the derived `.brainz/` index; deleting it only re-flags decisions as new. Deleting the task drops its ack.
- **Fan-out (cloud).** Every write that records the task diff also compares the written concept's **scope links**: `scope>decision` pairs for edges (either way) between an existing decision/constraint and an existing scope (any type but task, decision or constraint). Each pair added ⇒ `decision` `created` (new decision) / `linked`; removed ⇒ `deleted` / `unlinked`; kept while the decision's fields changed ⇒ `edited` (+ `fields`). The event goes to every open or taken task in the scope's burndown closure, with **`via: <scope>`**, once per task and decision per write, skipping a task that already got the direct-link event. This is the hook other runners subscribe to through the feed.
- **Moves (cloud and git vaults).** A write that gives a concept a new `part_of` / `realizes` edge (an upsert, a link, a membership swap, a dream) compares what every open or taken task below it, itself included, inherits before and after (engine `inheritedByMoveEvents`): each decision a task inherits now and did not before ⇒ one `decision` `linked` event with `via` the ancestor it comes through, skipping a pair this write already reported. So a task (or its feature) joining an epic mid-flight gets the epic's existing decisions, flagged new in the cloud. A task the write creates gets none (`take_task` lists them), and a decision that stops applying makes no event.
- **Write-path nudges.** `upsert_concept` writing a decision/constraint that has no edge to any existing concept adds `warning` and `suggestedScopes` (up to 3 features, epics, stories, domains or tasks from a search on its title and body head). `complete_task` whose outcome matches `decided` / `chose` (`DECISION_OUTCOME_RE`) adds a `warning` and the task's nearest ancestors as `suggestedScopes`. Wording describes, doesn't steer (directory policy).
- **Teaching.** The session primer (`sessionInstructions`) and the neutral `serverInstructions` describe inherited decisions, `decisionsSince` and `ack_decisions`; so do the `take_task`, `get_concept`, `get_context`, `upsert_concept`, `complete_task`, `list_tasks` and `task_events` descriptions.

## Decision requests

An agent files a question for a person and carries on; the answer turns the question into an ordinary decision that decision flow delivers (Brainz decision `decision-decision-inbox-shape`). Single source: engine `decision-request.ts` (pure); shapes: contracts `decision-requests.ts`.

**Cloud vaults only for now.** On a local vault, folder or git-backed, `ask_decision`, `get_decision`, `list_decisions` and `answer_decision` on the stdio server return `isError` *"<tool> is not supported on local vaults yet: decision requests need a cloud vault (see SPEC.md "Decision requests")"*, and `brainz decision …` exits 1 with the same text. Nothing is read or written. A local vault that holds a copy of a request treats it as an ordinary decision note. The rest of this section is about cloud vaults.

- **Storage.** A request is a `decision` concept with the reserved typed field `fields.decisionRequest`: `kind` (always `brainz:decision-request`, the marker that makes it a request), `question`, `options` `[{id, label, detail?}]`, `recommended?`, `allowFreeText` (default true), `key?`, `askedBy`, `askedAt`, `repo?`, `lane?`, `blocks` (task ids), `context` `[{label, url}]` (http(s) only), `urgency` (`low` / `normal` / `high`) and, once answered, `answer` `{option | text, note?, by, at}`. It is **pending** while it has no `answer`. The body is a readable copy: question, `details`, options, links and an `## Answer` section.
- **ask_decision** writes it with status `draft` and `governs` edges to every id in `blocks` (must be tasks) and `governs`, and returns at once. Unknown ids are refused. The orphan guard applies as to any new concept. The id is `decision-<title slug>-<random suffix>` (16 hex characters, e.g. `decision-split-the-bill-9f1c04ab72de5038`), new for every request, including the same question asked again after its request was deleted. An answer names its request by id alone, so an old answer can never reach a later request.
- **Idempotent.** The same `askedBy` with the same `key` (or, without a key, the same question ignoring case and spacing) returns the existing request with `existing: true` and writes nothing, answered or not. The lookup and the insert are one step, so two asks at once file one request, and two answers at once record one.
- **Pending requests decide nothing.** Decision flow skips them: not inherited, not counted, no `decision` events, and `supersedes` on one has no effect until it is answered.
- **answer_decision** takes one of the option ids, or `text` when free text is allowed. It records `answer`, sets status `active`, fills the `## Answer` section and appends the answer to the title (`Split it? → Two lanes`), because briefings list a decision by its title. The text and note go into the body as markdown, except that a code fence they leave open is escaped there (`answer` keeps them as given), so an answer never swallows the rest of the note or its links. From then on decision flow treats it as a decision just created. A request is answered once: the same answer again changes nothing, a different one is refused (`already_answered`, with the standing decision). To change an answer, record a decision that `supersedes` it.
- **Event.** The answering write records `decision_answered` before the `decision` events. `tags` and `epic` filters go by the event's `task`, so a request that blocks no task is seen by an unfiltered read.
- **Reserved field.** Only these two tools write a request into a decision's `fields.decisionRequest`. Any other write keeps it; one that changes it, brings the `kind` marker to any other concept, or gives the request another type is refused with a `fieldErrors` entry (keyword `reserved`). Only the marker makes a request: a field of that name without it, whatever its shape, is the vault's own and its decision an ordinary one.
- **Schema.** The request is not checked against the `decision` type's schema, and asking and answering are lifecycle writes: a schema that requires other fields never stops a question or its answer. The decision then counts as a schema violation until someone fills them in, and its next upsert has to.
- **Dreaming** never merges a decision request away or into another concept: its asker holds the id.
- **Refusals** (`decisionRefusalSchema`): `{error, code, decision?, suggestions?}`. `invalid` (REST 400), `not_found` (404), `already_answered` (409, with the standing decision), `unlinked` (409: the orphan guard found nothing to link it to, with its suggestions), `conflict` (409: other writes kept getting in the way; read it and try again). Arguments the input schema itself rejects are refused by the MCP SDK (`-32602`), as for every tool.
- `askedBy` and `by` are advisory labels that default to the connection's identity. The event's `actor` is the authenticated caller.

## brainz-orchestrate plugin (`integrations/claude-code/brainz-orchestrate`)

A Claude Code plugin that turns one Claude session into an **orchestrator**. It keeps the work pile as Brainz tasks, launches each task as a separate `claude` worker process in its own git worktree, throttles heavy steps, relays workers' questions, and reviews and lands their branches. It is one adapter of the "Orchestration protocol" above. The engine is the Brainz task lifecycle (`list_tasks` / `take_task` / `complete_task` / `create_task` / `upsert_concept` / `get_concept`), reached over whatever Brainz MCP connection the user already has. The plugin itself adds no MCP tool; all local work goes through one zero-dependency script. The directory-listed `/mcp` surface is untouched. It keeps lane state on the task with `set_lane` / `clear_lane` and follows the task event feed (`task_events`); on a local vault, which has neither yet, it falls back to the `job-*` tags (below).

### Layout

```
.claude-plugin/marketplace.json     # repo-root marketplace "brainz" listing the plugin
integrations/claude-code/brainz-orchestrate/
  .claude-plugin/plugin.json        # plugin manifest (name "brainz-orchestrate")
  skills/orchestrate/SKILL.md       # /orchestrate: the orchestrator loop
  skills/orchestrate/worker-brief.md  # worker contract template ({{TASK}} {{PATH}} {{BRANCH}} {{BASE}} {{REPO}} {{ORCH}} {{EXTRA}})
  scripts/brainz-orch.mjs           # Node >= 26 (the repo's .nvmrc, what CI tests), no dependencies; the only executable
  test/*.test.mjs                   # node:test, run by the root `npm test`
  README.md
```

### Workers and the multiplexer

Each worker is a separate `claude` process (command and args from config `worker`, the rendered brief as the last argument) running in its worktree `<repo>-<branch>`, a sibling of the main checkout, so a user can jump into any worker. **tmux is the multiplexer**, and it is detected, never required:
- inside tmux (`$TMUX` set): one window per job, named after the branch, in the current session;
- tmux installed but not inside it: one window per job in a detached session `brainz-<repo>` (`tmux attach -t brainz-<repo>`);
- no tmux (or `--no-launch`): `job start` prints `cd <worktree> && claude … "$(cat <brief>)"` for the user to run, and `watch` can't see that worker; the orchestrator relies on the user and on Brainz task state for it.

### `brainz-orch` commands

State lives in `<git-common-dir>/brainz-orchestrate/` (never tracked, shared by every worktree): `config.json`, `jobs.json` (branch → task, worktree path, base, brief, tmux pane, startedAt), `briefs/<branch>.md`, `watch.json`, `lanes.json` (branch → the time and HEAD of the job's last lane write, for the heartbeat) and `feed-cursor` (the `task_events` cursor). The heavy-slot locks live in `~/.cache/brainz-orchestrate/heavy` (machine-wide). `--json` gives machine output. Exit 0 = ok, 1 = a failure it reports, 2 = bad usage.

The script never calls Brainz. A command that changes a lane prints the MCP call for the orchestrator to make: `setLane` is the `set_lane` input `{id, state?, lane?}`, and a push landing adds `complete` `{id, commit}` and `clearLane` `{id}`. A lane it writes is `{branch, worktree, runner: "brainz-orchestrate", machine, terminal, head}`: `machine` is the hostname (`BRAINZ_ORCH_MACHINE` overrides it), `terminal` the tmux pane id (`null` for a manual worker).

| command | does |
|---|---|
| `config set <file\|->` / `config show` | Caches the `orchestrate-config` concept (its markdown, or raw JSON) after validating it: unknown keys and bad types are rejected. `show` prints the effective config with defaults filled in. |
| `job start <task-id> [--branch b] [--base ref] [--no-launch]` | `git fetch`, then reuses the worktree already checked out on `<branch>` or runs `git worktree add [-b <branch>] <repo>-<branch> <base>`. Runs `setup` in a new worktree, renders the brief, launches the worker (see above) and records the job. The branch defaults to the task id cut to 40 chars; the base defaults to `origin/<mainBranch>`. Refuses when `concurrency` other jobs are open. A job whose pane is still alive is reused, not relaunched. Prints `setLane` with `state: "running"` and the full lane. |
| `job adopt <task-id> --branch b [--pane %n]` | Re-records a job from its task's lane (after `jobs.json` was lost) for the worktree checked out on `<branch>`; the pane is kept only if it is alive. Creates and launches nothing. Refuses when no worktree is on the branch or the branch is another task's job. Prints `setLane` with the lane (no state change). |
| `job list` | Open jobs with `ahead` (commits over base), `dirty`, `paneAlive`, `lastActivity` (the newest of startedAt, the HEAD commit time and changed files' mtimes), `stale` (no activity for `leaseMinutes`) and `lane` (what this job's lane should be). |
| `watch [--once] [--interval s] [--idle s]` | Polls every tmux job pane (default every 15s) and exits, printing the events, as soon as one pane is `ready`/`stuck` (its last lines end with the contract line and the pane is unchanged over one poll), `idle` (unchanged for `idleSeconds` with no contract line, usually an AskUserQuestion menu or a permission prompt) or `gone` (the pane no longer exists), or a job's lane is due a `heartbeat`: its HEAD moved since the last lane write, or (live pane only) `heartbeatMinutes` passed. A manual worker is heartbeated only when its HEAD moves; a gone one never, so its lease lapses. `ready` carries `setLane {state: "review"}`, `stuck` `{state: "stuck"}`, `heartbeat` `{lane: {head}}`. Each pane state is reported once (`watch.json`), so re-running after a wake-up is safe. It replaces herdr's `mwatch`. |
| `peek <branch> [--lines n]` | Prints the worker pane's recent output. |
| `send <branch> <text…>` / `send <branch> --keys <key…>` | Types a reply and presses Enter, or sends raw tmux keys (a menu choice). Clears the pane's watch state so its next stop is reported. After a `stuck` or `ready` it prints `setLane {state: "running"}`. |
| `heavy -- <cmd…>` | Runs `<cmd>` in one of `heavySlots` machine-wide slots: atomic `mkdir` lock dirs with the holder's pid, and a dead holder's slot is reclaimed. It is pinned with `taskset -c <heavyCpus>` when that is configured and `taskset` exists. It waits for a slot by polling and exits with the command's code. `BRAINZ_ORCH_HEAVY_SLOTS` / `BRAINZ_ORCH_HEAVY_CPUS` override the config per machine. |
| `land <branch> [--mode push\|pr]` | In the job's worktree: refuses if it is dirty; fetches; rebases onto `origin/<main>` (a conflict aborts the rebase and fails); runs every `gates` command through `heavy`; re-checks that `origin/<main>` is still an ancestor. Then **pr** (the default) pushes the branch (`--force-with-lease`, the worker's own branch only) and runs `gh pr create --fill`, or reuses the open PR. **push** fast-forwards `origin/<main>` (`git push origin HEAD:<main>`, never forced). It stops at the first failure and pushes nothing. Without `gh` the branch is pushed and the PR is left to the user. Records the gate: a failing gate prints (under `--json`, on stdout, exit 1) `setLane {lane: {head, gate: {status: "fail", sha}}}`; a pass prints `gate: {status: "pass", sha}` and, for push, `setLane {lane: {head, gate}}`, `complete` and `clearLane`; for pr, `setLane {state: "pr", lane: {head, gate}}`. |
| `done <branch> [--force]` | Kills the job's pane, removes the worktree, deletes the branch and drops the job. Without `--force` it refuses unless the worktree is clean and its HEAD is on `origin/<main>` or equals `origin/<branch>`. |
| `brief <task-id> [--branch b]` | Prints the rendered worker brief without creating anything. |
| `whoami` | `{runner: "brainz-orchestrate", machine}`: the lanes this orchestrator owns. |
| `cursor` / `cursor set <c>` / `cursor clear` | Reads, stores (one printable line, replaced atomically: tmp + rename) or forgets the `task_events` cursor in `feed-cursor`. |

### Worker contract (JOB READY / STUCK)

The brief (`worker-brief.md`, plus the config's `workerExtra`) tells a worker to:
1. Call `take_task` with the task id and `takenBy: orch:<branch>`, read the briefing, and call `get_context` if needed.
2. Work only inside its worktree. Never edit, stash, reset or check out anything in the main checkout or another worktree. Never push or merge.
3. Run tests, typecheck, lint, builds, local stacks and `git commit` through `node <script> heavy -- …` (the absolute path is rendered into the brief).
4. Follow the repo's agent rules and commit on its branch with hooks running (never `--no-verify`).
5. Never call `complete_task`; the orchestrator does that after landing.
6. Finish with a short report (what changed, commits, gates run, what was tried live, risks) and **exactly one final line, without backticks**: `JOB READY <task-id>` or `JOB STUCK <task-id>: <why>`. A decision only the user can make is either an AskUserQuestion (`watch` sees the pane go `idle`) or a `JOB STUCK` whose reason is the question. The orchestrator relays it and types the answer back with `send`.

`watch` matches the contract line only in the pane's last 15 non-blank lines, and skips lines that contain a backtick or `<why>`, so the echoed brief never counts as a finish.

### Task state and lease

The plugin writes the protocol's states ("Orchestration protocol" → "Task state") with the lifecycle tools and `set_lane` / `clear_lane`:

| state | encoding |
|---|---|
| queued | `taskStatus: open`, tag `ready` (or `needs-<person>` while blocked on a decision) |
| running | `taskStatus: taken`, `takenBy: orch:<branch>` (the worker's `take_task`); `set_lane {state: "running", lane}` after `job start` (and after `send` answers a stuck or reviewed worker) |
| awaiting review | `set_lane {state: "review"}` on `ready`; the verdict as `lane.review {verdict, sha}` |
| stuck | `set_lane {state: "stuck"}` on `stuck` |
| PR open | `set_lane {state: "pr", lane: {head, gate}}`, plus a `## Pull request` section with the URL appended to the body |
| landed | `set_lane` with `lane.gate`, then `complete_task` with the commit hash or PR URL and what was and wasn't verified (PR mode: once merged), then `clear_lane` |
| released | `upsert_concept {taskStatus: "open"}` (clears the claim) with tag `released`, then `clear_lane` |

**Lease.** The plugin keeps a claim leased by heartbeating its lane: `watch` wakes the orchestrator with `heartbeat` (and the `set_lane` call) at least every `heartbeatMinutes` (default 25, at most 29: under the cloud's 30-minute claim TTL) while the worker's pane is alive, and whenever the worker's HEAD moves. A gone worker is never heartbeated, so its claim lapses. A PR lane (its job already `done`) is kept leased by the orchestrator's loop until the merge. Stale = the heartbeat (the later of `takenAt` and `lane.updatedAt`) is older than `leaseMinutes`; `job list` also marks a job `stale` after `leaseMinutes` without commits or file changes. The orchestrator then peeks the worker: alive ⇒ heartbeat or nudge it; dead ⇒ release the task and run `done --force` after the user confirms. Lanes whose `runner` is not `brainz-orchestrate` or whose `machine` is another host belong to another orchestrator and are left alone.

**Folder vaults** (local vaults not on git: no lanes or feed; `brainz migrate` puts one on git, after which it works as on cloud): `set_lane`, `clear_lane` and `task_events` answer `isError` ("… needs a git-backed vault: run `brainz migrate`"), and the orchestrator falls back to tags: `job-review`, `job-stuck` and `job-pr` written with `upsert_concept` (title and body unchanged), `complete_task` with the `job-*` tags removed, and the lease from `job list` activity alone.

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
| `heartbeatMinutes` | `25` | how often `watch` asks for a `set_lane` heartbeat on a live worker's lane (1–29, under the 30-minute claim TTL) |
| `worker` | `{"command":"claude","args":[]}` | worker process; the brief is appended as the last argument |
| `workerExtra` | the concept's prose | extra worker rules |

At start-up the orchestrator reads the concept with `get_concept` and caches it with `config set -`. If the concept is absent, defaults apply and the skill offers to create it.

### Orchestrator loop (`/orchestrate`)

1. Start-up: cache the config; `whoami`. On the first start (`cursor` empty) capture the feed head (`task_events {since: "now"}`) and store it with `cursor set` **before** the first reconcile. Start `watch` in the background.
2. **Every loop starts with a reconcile from the graph**: `list_tasks` (`taken` and `open`), rebuilding the lane table from `takenBy`, the `job-*` tags and `lane`. It adopts its own lanes (`lane.runner == "brainz-orchestrate"` and `lane.machine ==` its machine): a lane with a worktree but no local job ⇒ `job adopt`; with no worktree ⇒ the worker is gone (relaunch or release); a local HEAD ahead of `lane.head` ⇒ `set_lane`. Its `job-pr` lanes are checked against the PR (merged ⇒ `complete_task`, `clear_lane`).
3. Then it reads `task_events` from the stored cursor (pages while `hasMore`; `cursor set` only after a page is handled; `reset` ⇒ reconcile and continue from the returned cursor) and reacts: a new `ready` task, a `needs-*` tag removed, a `decision` on a running task (relayed to its worker with `send`), another writer's change to one of its lanes, a release or reopen.
4. New work becomes a task (`create_task` with a body, `codeAreas` and tags).
5. Launch `ready` tasks with `job start` (then `set_lane` running), up to `concurrency`, and never two that edit the same files.
6. On a `watch` event, make its `set_lane` call first, then act. `heartbeat`: nothing more. `idle`/`stuck`: `peek`, relay the question to the user, answer only from what the user said, `send` the answer. `ready`: review (`git log`/`diff origin/<main>...HEAD`, uncommitted leftovers, the gates the worker ran), record `lane.review`, `land`, and on failure record the gate and `send` the worker what to fix. `gone`: relaunch or release.
7. After landing: push mode records the gate, runs `complete_task`, `clear_lane` and then `done`. PR mode sets `state: "pr"` with the gate, runs `done`, and runs `complete_task` and `clear_lane` once the PR is merged.
8. State reaches the task before the orchestrator acts on it locally. Never land unreviewed work, never `--no-verify`, never force-push the main branch; never stash, reset or check out in the main checkout.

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

- **One diff, two stores.** `taskSnapshot(meta, edges)` captures a task's status, holder, claim time (`takenAt`), estimate and memberships (direct `part_of`/`realizes` targets + `tag:` entries); `diffTaskEvents(prev, next, at)` turns two snapshots (either may be null) into events. A reclaim is a fresh `taken`, whether the holder changes or the same label (the default "an agent" included) re-takes a stale claim, which shows as a new `takenAt`; `open → done` is just `done`; `done → taken` is `reopened` then `taken`; a concept that stops being a task, or is deleted, gets `deleted`. Every write path snapshots before and after and appends the diff: core's `Vault.upsertConcept` / `link` / `deleteConcept`, and the VaultDO's upsert, link, membership swap, delete, take, complete and reopen. Whenever the diff is non-empty, the store first appends `missingTaskHistory(meta, edges, log)` for the task as it was before the write (what backfill would rebuild from its fields), because the write overwrites or deletes the fields backfill reads (status, claim, memberships, estimate): reopening a task completed before the log would otherwise erase that completion, removing it from a sprint its past membership, deleting it its whole past contribution. Once the log agrees with the fields this appends nothing. Both stores only ever append (the local log has several unlocked writers: the MCP server, the CLI, the web server). The synthesized pre-log events carry `backfilled: true`, so their replay order comes from the data, not from where they were stored (see "Ordering"). Events carry no body text. In the cloud the same `task_event` table also holds the feed-only kinds `edited`, `decision`, `lane` and `transition` (see "Task event feed"), written after the lifecycle events of the same write; the VaultDO's `taskEvents()`, backfill and every metric read only the lifecycle kinds above.
- **Local store:** an append-only JSON-lines log at `<vault>/history/task-events.jsonl` (one event per line; a torn or malformed line is skipped on read). It is vault content, NOT derived state (unlike `.brainz/`): commit it with the vault. Edits made outside Brainz's write API (hand edits, `git pull`, dream file writes) are not diffed; backfill covers what their frontmatter shows, and a task note with no `createdAt` is dated by its file's birth time (in a git-backed vault, by its commits: "Derived history"). Core API: `Vault.taskEvents(): TaskEvent[]` and `Vault.burndown(opts, now?)`. The CLI's `brainz add` gains `--start`, `--end`, `--estimate` and `--part-of`.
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

## create_task guard

Per `decision-graph-run-orchestration` (point 2, James, 2026-11-20): duplicates are refused with candidates. `create_task` used to upsert by the slugified title, so re-filing a same-titled task silently replaced its body, tags and relations and reset it to `open`, losing a done task's outcome.

- **Single source.** Engine `runCreateTask(request, host, {settings})` (`packages/engine/src/task-guard.ts`) makes every decision. A host supplies reads for the checks (`get`, the vault's hybrid `search` with an optional `type`, an optional embedding `cosine`), an optional `serialize` queue, and two commits that carry the guarantees: `commitCreate(base, fields, {unique})` and `commitMerge(id, plan)`. Core `Vault.createTask` (stdio MCP server, `brainz create-task`) and the cloud VaultDO `createTask` (remote MCP, REST `POST …/tasks`) are the two hosts. The result is `{ok: true, resolution, task, reopened?, relatedTo?}`, `{ok: false, conflict}` or `{ok: false, invalid, status}`.
- **Conflicting flags** are refused (`invalid`, 400), never ignored: `reopen: true` without `duplicateOf` (it would do nothing), and `duplicateOf` with `force: true` (merge or separate task: the caller must pick one). `false` values are not conflicts.
- **Order.** (1) `duplicateOf` set → merge (no other check runs). (2) The derived id exists (any type) → refuse `exists`. (3) Similar tasks → refuse `similar`. (4) No relation at all → auto-link one clear suggestion or refuse `unlinked` ("Orphan guard" below). (5) Write. `force: true` skips the refusals in (2) and (3); it never lifts (4).
- **`exists`**: `{conflict: "exists", error, existing: {id, title, type, taskStatus?}}`. The error names the id and the resolution (`duplicateOf` for a task; another title or `force` otherwise). Nothing is written.
- **`similar`**: the query is the title plus the first 400 characters of the body, run through the vault's hybrid search twice: the top 20 **tasks** (the type filter applies inside the search, before the window is cut, so in a large vault other notes that share the words can't crowd a duplicate task out), then the top 20 hits of any type (for the feature/story context). Each hit of type `task`, `feature` or `story` that isn't one of the new task's own link targets is rescored: **lexical** = 0.6 × token Dice of the titles + 0.4 × token Dice of title plus body head (1 for identical title slugs; stopwords and common task verbs such as "add", "fix", "update" ignored), and **semantic** = cosine of the query embedding against the stored vector, when embeddings are available. A hit is similar when lexical ≥ `lexicalThreshold` or semantic ≥ `semanticThreshold`. Similar **tasks** (any status, best 5) are `candidates` and cause the refusal. Similar features and stories are returned as `context` and never refuse on their own. Shape: `{conflict: "similar", error, candidates: [{id, title, type, taskStatus, score, basis}], context: […]}`, where `score` is the larger of the two measures and `basis` is the one that crossed (`lexical` | `semantic`).
- **`duplicateOf: <id>`** (must be a task, else 404/400): appends `## Also reported (YYYY-MM-DD)` with the reported title in bold and the new body to the existing body, unions tags, codeAreas and each relation list (the new task's domain/epic/realizes/governedBy), keeps title and status, and returns that task (`resolution: "merged"`). With `reopen: true` a **done** task is reopened (taken/done fields cleared, `reopened: true`); any other status is kept.
- **`force: true`**: creates the task anyway, under the first free id of `<slug>`, `<slug>-2`, `<slug>-3`, … and adds `related_to` edges to the existing concept and the similar candidates (`resolution: "forced"`, `relatedTo`). Without a conflict it is a plain create.
- **Concurrency: checks are advisory, commits decide.** The checks above read, then await (search, embeddings, hashing), so another writer can act in between. The commits therefore re-read and write with no window:
  - `commitCreate` is insert-only. Without `force`, an id taken at commit time returns the same structured `exists` refusal (never a bare error). With `force`, the suffix is picked in the same atomic step, so overlapping forced creates land under distinct ids. Cloud: hash first, then one synchronous section re-checks the row and runs a plain `INSERT` (no `ON CONFLICT DO UPDATE`). Local: the note is written with an exclusive create (`wx`), so it never truncates a file, and it refuses when an indexed concept already has the id or a file already has the name (e.g. `concepts/billing.md` with frontmatter `id: payments` blocks creating "Billing"; `force` moves on to `billing-2.md`).
  - `commitMerge` applies `planDuplicateReport` (the append, the unions and the reopen decision) to the CURRENT stored revision. Cloud: it reads, hashes, then in one synchronous section re-reads and writes only if the row is unchanged (else retries). Local: it reads the note file (not the index), writes only if the file is unchanged since that read (else retries), and serializes merges of one task within the process. So two overlapping merges keep both "Also reported" sections, and a manual edit to the file survives.
  - `reopen` is part of that same commit and applies only when the current status is `done`: a task another worker took meanwhile stays taken.
  - **Near-duplicates sent at once.** A unique id can't catch two near-duplicates with different slugs ("Invoice retry drops events" and "… on replay"), so each host runs a create's checks and commit through a per-vault FIFO queue (`TaskGuardHost.serialize`, engine `createSerialQueue`): the second create searches only after the first is stored (and embedded) and is refused `similar`, exactly as when sent in turn. Merges (`duplicateOf`) don't queue. The cost is latency: creates of one vault wait behind each other's search and embed. Cloud: the VaultDO is its vault's only writer, so this covers every create. Local: it covers one process; two processes writing one vault can still both create (dreaming's merge pass is the backstop).
- **Titles.** The slug is derived only on the create path, so `duplicateOf` accepts a title with no ASCII slug. Ids and titles in the one-line `error` are JSON-quoted, so a title with a line break can't split the `Error: …` line from the conflict JSON (the JSON keeps the raw title).
- **Settings (per vault).** `{similarity: true, lexicalThreshold: 0.7, semanticThreshold: 0.9}` by default; thresholds clamp to 0.3–1 and 0.5–1. Local: `brainz.config.json` `taskGuard`. Cloud: VaultDO meta `task_guard`, `GET/PATCH /api/vaults/:id/task-guard`. `similarity: false` turns the similarity check off; the exists check is always on.
- **Wire.** Contracts v29: `createTaskInputSchema` gains `duplicateOf?`, `reopen?`, `force?`; `createTaskOutputSchema` carries `resolution` (+ `reopened?`, `relatedTo?`); `createTaskConflictSchema` is the refusal. Over MCP a refusal is an `isError` result whose text is `Error: <error>` followed by the conflict as JSON; an invalid request is a plain `isError`. Nothing is thrown across the boundary. CLI `--json` prints `cliCreateTaskJsonSchema` on success and the conflict (exit 1) on a refusal.
- **Teaching.** The session primer (`sessionInstructions`, so `session_hook` and the stdio server's instructions) and the onboard and sync playbooks say: look first (`search_concepts` / `list_tasks`); on a refusal, resolve with `duplicateOf` or `force`. The `create_task` description is shared with the directory-listed surface, so it only describes the behaviour (never overwrites, refuses with candidates, what `duplicateOf` and `force` do) and does not steer ("Describe, don't steer", SPEC-CLOUD.md).

## Orphan guard

Per `decision-no-orphan-nodes` (James, 2026-12-16): orphan nodes are disallowed, so the orphan list only ever shrinks.

- **Orphan.** A concept with no edge to or from another **existing** concept: typed relations and body wiki-links both count, in either direction; a link to a pending id or to itself does not. Done tasks count like any concept (an edge to one keeps its neighbour linked; a done task with no edge is an orphan). **Exempt:** only the onboarding summary (`product-onboarding-summary`, vault bookkeeping): it is never judged an orphan itself, but an edit of it may not drop the last edge of a concept it links to. Engine `findOrphans` / `findOrphansFromEdges` (`packages/engine/src/orphans.ts`) is the single source.
- **The invariant: no write may increase the number of orphans.** One engine check, `checkOrphanWrite(view, write)`, judges every write; both stores call it (core `Vault`, cloud VaultDO) with a synchronous view of their edges (`exists`, `edgesOf`, `conceptCount`), the cloud inside the same synchronous section as the write. The local store runs its upserts, deletes, links, task creates and task merges one at a time per vault (a write chain), so two concurrent writes can't each pass the check and together leave an orphan.
  - **Create** (any type, `upsert_concept` of a new id, `create_task`, REST create): the concept must relate to, wiki-link, or already be linked from an existing concept, else `{conflict: "unlinked", error, suggestions}`. `create_task` checks again in its commit (cloud: inside the insert's synchronous section; local: right before the exclusive file write), so a link target deleted meanwhile refuses the create (the same `unlinked` refusal, with fresh suggestions) instead of leaving a new orphan. A relation value written as a single string in a note's frontmatter (`part_of: auth`) counts like a one-item list, as parseNote reads it (engine `normalizeRelations`). One clear suggestion is linked for it instead (`autoLinked: {id, relation}`). Exception: the first concept of an empty vault.
  - **Edit** (`upsert_concept`, the board's membership change): may not take the last edge from the concept itself or from a former target that only it linked to → `{conflict: "orphans", error, orphaned: [ids]}`, naming them. An existing orphan may still be edited (so it can be fixed); while it stays unlinked the result carries a `warning` and `suggestedLinks`.
  - **Delete** (`delete_concept`, REST DELETE): may not leave a neighbour with no edge → `orphans`, naming them, unless `reparentTo: <id>` names an existing concept that stays linked; each such neighbour is then linked `related_to` it in the same write (`reparented: [ids]` in the result; REST `?reparentTo=`). A `reparentTo` that names no other existing concept, or one that would itself be left unlinked, is a 400. A delete that leaves the vault with at most one concept is always allowed (the empty-vault exemption in reverse).
  - **`link_concepts`** only adds edges. **Dreaming** checks its plan (below). Files edited by hand in a local vault are reindexed as they are (the files are the source of truth) and a dream **revert** restores the preimages; both can bring an orphan back, and the counts show it.
  - **Escape:** `allowOrphan`, admin / migration only and logged: the local CLI's `brainz add --allow-orphan` / `create-task --allow-orphan` (never on MCP or REST). `create_task`'s `force` resolves duplicates only and no longer creates an unlinked task.
  - **Wire:** a refusal is an MCP `isError` whose text is the error line then the conflict as JSON (`orphanConflictSchema` for upsert/delete, `createTaskConflictSchema` for create_task); REST answers 409 with that text as `error` (create_task: the conflict as the body); the CLI exits 1.
  - **Property tests** (engine): random create / upsert / unlink / delete sequences, and random dream merges, never raise the orphan count.
- **Link suggestions.** Engine `rankLinkSuggestions(subject, candidates)` scores a candidate in 0..1: lexical = 0.7 × the share of the candidate's title tokens found in the subject's title and first 600 body characters + 0.3 × token Dice of both titles plus body heads (stopwords and generic words ignored); a subject that names the candidate's multi-word id, or wiki-links it, scores 1. When embeddings exist the score is the larger of that and the embedding cosine. Suggestions below 0.15 are dropped, at most 5 are returned, best first. The relation follows the target's type: `part_of` a domain or epic, `realizes` a feature or story (tasks), `governed_by` a spec (tasks), `related_to` anything else. A task may only be linked to a domain, epic, feature, story or spec; any other concept to anything but a task.
- **Auto-link.** `pickAutoLink` takes the top suggestion only when it scores ≥ `autoLinkThreshold` (0.75) **and** leads the runner-up by ≥ `autoLinkMargin` (0.15). Both are task-guard settings (`autoLinkThreshold` 0.5–1, `autoLinkMargin` 0–0.5).
- **`create_task` requires a link** (step 4 of the guard). A task that links to no existing concept (its `domain`, `epic`, `realizes`, `governedBy` and body wiki-links all name pending ids or are absent) gets suggestions from the vault's hybrid search (top 50 hits, non-task concepts, rescored as above, cosine when available). One clear match is linked for it and the result carries `autoLinked: {id, relation}`. Otherwise it is refused: `{conflict: "unlinked", error, suggestions: [{id, title, type, score, relation}]}` (MCP `isError` + JSON, REST 409, CLI exit 1). Only `allowOrphan` (CLI `--allow-orphan`) creates it unlinked (`unlinked: true`, logged). A forced create that is `related_to` existing or similar tasks is linked through them. `duplicateOf` merges are never checked. Contracts v37.
- **`upsert_concept` suggestions.** The suggestions for a refused or auto-linked create, and the `suggestedLinks` warning on an existing orphan that is still unlinked, come from keyword search only (never the embedding budget). Decisions and constraints keep their own nudge (`suggestedScopes`, "Decision flow").
- **Counts.** `vault_stats` (local and cloud) and `brainz reindex --json` report `orphans` (exact) and `orphanIds` (sorted, at most 200). `brainz validate` reports them too (`orphans`, `orphanIds` in `--json`, an `orphans` line and the count in the summary); they are neither errors nor warnings, so the exit code and the warning count don't change.
- **Dreaming obeys the invariant.** Links, attach links, promotions (`derived_from`) and contradiction tasks (`related_to`) only add edges. Each merge (which redirects references and deletes the dropped concept) is applied to a copy first; if it would leave any concept with no edge, it is undone and rejected (`rejected.orphans`), and the rest of the plan stands. Deep plans on a snapshot taken right before it (after REM's model call), so a concept written during the sweep is redirected too. The host then applies the plan's writes first and its deletes last, each delete re-checked against the live store in its own synchronous section; a delete that would still orphan something (written after the plan) is skipped and logged, keeping the merged survivor, and the diary says so (the merge's summary notes the concept was kept; `rejected.orphans` counts it). The local store applies the plan on its write chain, the same way; the plan applies only to the file revisions it read, all or nothing: if any file it writes or deletes changed since, nothing of it is written, so a half-applied merge can't orphan the merged-away concept. The diary then says `nothing-applied` (`rejected.changed`), the baseline (`lastDreamAt`) stays put so the next sweep plans again, and a propose-mode `apply` is refused with its proposals still pending. A revert restores its preimages without the check.
- **Dreaming: attach orphans.** Light plans `planOrphanAttach` over the snapshot (embedding cosine when vectors exist), with the dream's own gate (`thresholds.attach`, default 0.75; margin 0.15), for the orphans **changed since the last sweep** only (like the rest of light): an unchanged vault goes idle, a declined proposal is not re-proposed, a revert (which restores `updatedAt`) holds, and the older backlog is the backfill's job. Each such orphan with one clear match is staged as an attach proposal (`rem.proposals.attach`, never from the LLM), and the orphans with suggestions but no clear match are listed (`orphanSuggestions`, at most 20, 3 suggestions each). A sweep with attach proposals is not empty. Deep gates each one (`phases.attach`, the threshold, the target still exists, the orphan was not linked since, `caps.maxAttach` default 20) and writes the link on the orphan (change kind `attach`). Attach only fills the loss-rail allowance left after the merges and links before it, so an orphan backlog never trips the rail and rejects the whole plan. Orphans rejected `cap` (over the allowance or `caps.maxAttach`) are not re-staged by later sweeps (light stages only what changed): they are staged again when they are next edited, and `brainz orphans --attach` / `POST …/orphans/attach` links them meanwhile. Deep runs on attach proposals even when REM was skipped (no LLM needed); light-only mode turns the attach phase off for its sweeps (deep never runs there, so the same proposals would repeat). Propose mode holds them as numbered proposals like any change. The diary counts `deep.attached` and lists the unmatched orphans with their suggestions.
- **Backfill.** A link that fails mid-run, or whose target was deleted since the plan, is skipped (logged) and left out of `linked`. `brainz orphans` lists the orphans with suggestions (a preview); `brainz orphans --attach` links every clear match (the create_task auto-link settings) and `--attach --dry-run` previews that. It prints (or `--json`, `cliOrphansJsonSchema`) `{dryRun, orphans, linked: [{from, to, relation, score}], ambiguous: [{id, title, suggestions}], unmatched: [{id, title}]}`. Cloud: SPEC-CLOUD.md "Orphan guard (cloud)".
- **UI**: SPEC-CLOUD.md "Orphan guard (cloud)".

## Done tasks are hidden

Per `decision-hide-done-tasks-by-default` (James, 2026-12-16): completed tasks are not shown unless a filter explicitly asks for them.

- **`list_tasks`** with no `taskStatus` returns open and taken tasks; `includeDone: true` adds the done ones, `taskStatus: "done"` lists only them.
- **`search_concepts`, `list_concepts`, `get_context`** leave done tasks out unless `includeDone: true` (or, on `list_concepts`, `taskStatus: "done"`, a new filter that keeps only tasks in that state). `get_context` traverses through a done task but never includes it, and a done task named in `ids` is always included (it was asked for). Hosts take a `hideDone` option; the surfaces set it from `showsDone({includeDone, taskStatus})` (engine `tasks.ts`), so internal reads (the create_task similarity check, dreaming, the backfill) still see every task.
- **`get_concept`** by id returns a done task as before. Decisions linked to done tasks still flow ("Decision flow"). The burndown still counts done tasks (its metrics need history).
- **REST and CLI** mirror it: `GET …/tasks|search|concepts?includeDone=true`, POST `…/context` `{includeDone}`, `GET …/graph?includeDone=true`; `brainz search|context --include-done`. The local graph web app's `/api/graph` takes `?includeDone=true` too; its toolbar has "Show done" (refetches with it) and "Show orphans" (only `orphan: true` nodes, of any type), and its stats line counts orphans.
- **Graph payload.** Done tasks and every edge touching one are left out unless `includeDone`; orphan flags (`orphan: true`) are computed from the full graph first, so a concept linked only to a done task is not an orphan.
- **Done tasks are hidden but still count** for the orphan rules: an edge to a done task keeps its neighbour linked, and a done task with no edge is an orphan.
- Contracts v37.

## Task workflows

James, 2026-12-17 (epic `epic-platform-store`): a vault can define its own task states, so a tenant's tickets move through e.g. `new → triaged → in_progress → needs_merchant → done | rejected`, with each move recorded. Engine `packages/engine/src/workflow.ts` (pure) holds every rule; core `Vault` and the cloud VaultDO apply it.

- **Workflow config.** `{states: [{id, label?, bucket}], transitions?: {<from>: [<to>, …]}}` (contracts `taskWorkflowSchema`). States are listed in board-column order; ids are 1–48 chars of lowercase letters, digits, `_` or `-`, unique; labels ≤ 60 chars; at most 30 states. Each state maps to one **bucket**, a core lifecycle status `open | taken | done`, and every bucket needs at least one state. `transitions` lists the states each one may move to; without it any state may move to any other; a state the map doesn't name has no moves out. An empty map (`{}`) is refused (`fieldErrors` path `transitions`, keyword `minProperties`): it would block every move while reading like "no rules", so leave `transitions` out to allow every move or list each state with `[]` to allow none (a config stored before this rule reads as the latter). State ids are compared as own keys only, so an id like `constructor` is an ordinary state. Local: `brainz.config.json` `taskWorkflow` (`brainz workflow --set/--reset`). Cloud: VaultDO meta `task_workflow` (SPEC-CLOUD.md). An absent or invalid stored config is the **default**: `open`, `taken`, `done`, any move allowed, i.e. today's behaviour. A workflow *is* the default (`isDefault`, engine `isDefaultWorkflow`, which decides whether the board shows per-state columns) when it has exactly those three unlabelled states in that order and allows every move, compared by structure. Both hosts parse the stored config once per value, not once per task row. Writes of a config are validated (`WorkflowConfigError` with `fieldErrors`).
- **The bucket is what everything else reads.** `taskStatus` is always the bucket of the task's state, so take_task, complete_task, reopen, burndown, hide-done, the orchestration protocol and `staleClaim` work unchanged on any workflow.
- **A task's state.** Stored as frontmatter `state` (cloud column `workflow_state`). Every read (`state` on every task shape) returns the **effective** state: the stored one when the workflow has it and its bucket matches `taskStatus`, else the bucket's **first** state (engine `effectiveTaskState`). So a task from before workflows, or one whose stored state the current workflow lacks, still reads as a real state.
- **Writes.** `upsert_concept` / `create_task` accept `state` (validated: one of the vault's states); a `state` sets `taskStatus` to its bucket (a `taskStatus` in the same call must agree). A new task's state must be an `open` one (default: the first): `create_task`, and an `upsert_concept` that creates a task or retypes a concept to `task`, refuse any other state. Any write that changes the bucket without naming a state (take_task, complete_task, reopen, a raw `taskStatus` edit, a dream) clears the stored state, so the task reads as the new bucket's first state (a `take_task` that reclaims a stale claim stays in the bucket and keeps it): completing puts a ticket in the first done state (`done`, not `rejected`). An `upsert_concept` or a dream that moves an existing task to another bucket also drops the claim fields that no longer hold, by the same rule as `transition_task` (engine `staleClaimFields`): one into `open` (by `taskStatus` or `state`) clears `takenBy`, `takenAt` and `doneAt`, and one into `taken` clears `doneAt`. The bucket decides: a value for one of those fields in the same call is dropped, so a caller sending back the fields it read can't restore the old claim. Reverting a dream is not a move: it restores the task as it was, claim included. (No dream phase moves an existing task today; the rule covers any that does.) An upsert into `taken` or `done` sets no claim or `doneAt` by itself, and a write inside one bucket, a new task or a retyped concept keeps what it was given.
- **`transition_task {id, to, note?, by?}`** (MCP, REST, `brainz transition`): checks the move from the task's effective state against `transitions` (unknown state, same state or a move not listed ⇒ refused with `{error, from, to, allowed}`, nothing written). It stores the state and, when the bucket changes, the lifecycle fields: entering `taken` sets `takenBy` (= `by`) and `takenAt` and clears `doneAt`, entering `done` sets `doneAt` (the claim stays, naming who did it), entering `open` clears `takenBy`, `takenAt` and `doneAt`, like a reopen; moves inside one bucket keep all three. The history keeps who held it and when it was done. Locally the read, check and write run in the vault's write chain (like the cloud's single synchronous section), so two concurrent moves of one task can't both pass the check. `by` defaults to the connection's identity (stdio: the MCP client's name, else `"local"`; cloud: the key or user name). **`by` is advisory**: a label the caller chooses (an orchestrator sharing one key names its lanes). Where the host authenticates the caller (the cloud), the event also records **`actor`**, the authenticated caller as a stable id (`user:<id>` / `key:<id>`), set by the host and never taken from a request, whichever call moved the task (transition_task, take_task, complete_task, a reopen, an upsert, a `duplicateOf` report that reopens, a dream they revert or whose proposals they apply). A move no caller made (one a dream sweep makes itself, started by hand or by the schedule, or inbound support mail) has no `actor`. Returns `{task, from, to}`.
- **History.** Every change of a task's effective state, by any path, records a **`transition`** event `{at, task, kind: "transition", from, to, by?, note?, actor?}` after the lifecycle events of the same write (so entering `taken` also records `taken`). Never on creation (that is `created`). Cloud: a feed kind (Task event feed). **Replacing or resetting the workflow** is such a path: every task whose effective state it changes (its state was removed or put in another bucket) gets a `transition` with `note: "workflow changed"` and, in the cloud, the caller as `actor`, in the same transaction; the stored state is kept, so putting the old workflow back moves the task back, with its event. A git-backed local vault records none for a workflow change, because its events come from commits to tasks. Local: a line in `history/task-events.jsonl` (burndown and `taskEvents()` skip it; there is no local feed yet).
- **External refs.** Tasks carry `refs: [{kind: workitem | pr | preview | url, id?, url}]` (contracts `taskRefSchema`; frontmatter `refs`, cloud `refs_json`): at most 20, `url` http(s), `id` the external system's key. `upsert_concept` and `create_task` set them (null clears); their input schemas take refs loosely (contracts `taskRefInputSchema`) so a bad ref (unknown `kind`, non-http `url`, unknown key, more than 20) is refused by `validateTaskFields` with `fieldErrors` (`refs/0/kind`, `refs` `maxItems`, …), never as a schema error; a non-task never stores `state` or `refs` (refused with field errors). A refs change is an `edited` feed event with field `refs`.
- **Validation is one function**, engine `validateTaskFields({state, refs}, workflow) → fieldErrors [{path, keyword, message}]` (the typed-concept-schemas error shape; the per-vault enum is named `taskStates`, `workflowEnums`). It is called from upsert and create_task on both hosts; transition_task checks its own move. A refused write is `isError` / 400 with `{error, fieldErrors}`.
- **Filter.** `list_tasks {state?}` (REST `?state=`) keeps tasks whose effective state matches, in any bucket (a done-bucket state lists done tasks without `includeDone`); every `list_tasks` result carries the vault's `workflow`.
- **Orphan guard.** A task created with a `state` or `refs` still has to link to the graph ("Orphan guard"); `transition_task` changes no edges, so it never trips it.
- `CONTRACTS_VERSION` 38; 45 adds the `transition` event's `actor` and the loose write-side `taskRefInputSchema`; 47 the CLI `--json` shapes of `transition` and `workflow`.

## Typed concept schemas

James, 2026-12-17 (`epic-platform-store`): free markdown is risky when agents read it back as context, so a concept type can carry typed fields. In flight on `typed-schemas`.

- **Typed values.** A concept may carry `fields`: a JSON object of typed values, stored as the note's frontmatter `fields:` map (cloud: `concept.fields_json`) and returned on reads of one concept as `fields: {…}`, separate from the body (`get_concept`, `upsert_concept`, `create_task`, REST concept and task shapes, CLI `show --json`). Listings and search leave them out. A concept with none has no `fields` key. Hand-written unquoted YAML dates are read back as strings (`2026-01-02`, or the ISO time).
- **Writing.** `upsert_concept` (and REST `POST/PUT …/concepts`, CLI `add --fields '<json>'`) takes `fields?`: an object replaces the stored map, `null` clears it, absent keeps it. `create_task` (REST `POST …/tasks`, CLI `create-task --fields`) takes `fields?` for the new task; with `duplicateOf` it is refused (400): a merge keeps the existing task's fields. Lifecycle writes (`take_task`, `complete_task`, `transition_task`, `set_lane`, `link_concepts`, the onboarding/sync summary, system concepts, the support inbox's task bookkeeping, dreams, merges) keep the stored values and do not re-validate, on both hosts.
- **Schemas live on the type.** Any type, built-in or custom, may have a schema `{version, fields, body?}`; with none (the default for every built-in) any JSON object is stored as given. Local: `brainz.config.json` `typeSchemas.<type>` (built-in types only; local vaults have no custom types; the last version per type is kept in `typeSchemaVersions`, so a cleared schema's version is not reused; a settings commit in a git vault), set with `brainz type-schema <type> <file.json>` / `--clear`. Cloud: the type registry row (`concept_type.schema_json`, `schema_version`), set with `schema` on `POST /api/vaults/:id/types` and `PATCH …/types/:key` (`null` removes it). `version` is assigned by the server: 1 on the first schema, +1 on every change (removal included), and is returned on the type entry.
- **The schema subset** (engine `validateTypeSchema`, Workers-safe, no dependencies). `fields` is an object schema; supported keywords: `type` (`string`, `number`, `integer`, `boolean`, `array`, `object`, `null`, or a list), `enum`, `const`, `description`, `title`, `default`, `minLength`, `maxLength`, `pattern` (≤ 256 chars, unicode; see "Patterns" below), `format` (`date`, `date-time`, `uri`, `email`), `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `items`, `minItems`, `maxItems`, `uniqueItems`, `properties`, `required`, `additionalProperties` (boolean or a schema). Two Brainz keywords:
  - `x-enumFrom: "<name>"`: the value must be one of a named per-vault list, resolved at validation time from the host's validation context (`ctx.enums[name]`). Both hosts fill `taskStates` with the ids of the vault's task workflow states (engine `workflowEnums`, "Task workflows"), so `{type: "string", "x-enumFrom": "taskStates"}` accepts exactly those. A list the vault doesn't have is an error.
  - `x-brainz-key: true`: marks a key field. An annotation only (a boolean; anything else is refused): stored and returned with the schema, no effect on validation. The provenance design reads it (overwriting a key field becomes a proposal); that behaviour is not part of this section.
  Any other keyword, a bad bound, an uncompilable pattern, nesting deeper than 8 levels or a schema over 16 KB is refused with `fieldErrors` whose paths point into the schema (`fields.properties.state.enum`). Values are capped at 32 KB of JSON per concept; a write over the cap is refused before any value is checked.
- **Patterns** (engine `safe-pattern.ts`). A schema's `pattern` is untrusted (any vault editor writes it) and runs on every write inside the Worker / Durable Object, so it is never run with JavaScript's backtracking `RegExp` (a pattern like `(a+)+$` would take exponential time: ReDoS). Patterns compile to an NFA run as a Pike VM, in time linear in the value (at most `2 × states × (code points + 1)` steps, each a table lookup once a character has been seen), with the same answer as `new RegExp(pattern, "u").test(value)`. Linear is not free (a 1000-state program over a 32 KB value is ~65M steps, over half a second of CPU), so all the pattern checks of one write share a budget of 5,000,000 matcher steps (`MAX_PATTERN_STEPS`, about 50 ms): a check that runs out stops and fails closed with a `pattern` field error that says the value is too long to check and to shorten it or give the field a `maxLength`. A simple pattern spends a few steps per character, so only a large program over a long value reaches the budget. Supported: literals, `.`, escapes (`\d \w \s`, their negations, `\p{…}`, `\u…`, `\x…`, `\c…`), classes `[…]`, groups (capturing, `(?:…)`, named), `|`, anchors `^ $ \b \B`, and greedy or lazy `* + ? {n} {n,} {n,m}`. Refused when the schema is saved, with a `pattern` field error: backreferences (`\1`, `\k<name>`), lookarounds, a counted quantifier over 1000, and a pattern that compiles to more than 1000 states (the final match state included) or takes more than 20000 compile steps. The two cap refusals say to use `maxLength` for a length limit (`^.{1,5000}$` is `maxLength: 5000`). A stored pattern the matcher refuses (one saved before this check or cap) does not void its schema when it is read back (the rest of the schema stays in force); it fails every value of its field (fails closed), with an error that names the pattern as unsupported and says to edit the type's schema; the violations report lists such patterns under `schemaErrors` (below).
- **Body policy.** `body: {policy: "optional"}` (the default), `{policy: "capped", maxLength: n}` (the trimmed body is at most n characters) or `{policy: "forbidden"}` (the trimmed body must be empty; the content belongs in fields).
- **Validated on write.** `upsert_concept` checks the resulting concept (stored values merged with the input as above, the resulting type, the new body) against that type's schema; `create_task` checks the new task against the `task` schema before any guard check (engine `TaskGuardHost.checkFields`). A retype is checked against the new type. A refusal writes nothing and carries field-level errors: `{error, fieldErrors: [{path, keyword, message}], type, schemaVersion, schema}` (contracts `fieldsRefusalSchema`; `path` is `fields.<name>[i].<sub>` or `body`). Over MCP it is an `isError` result: `Error: <error>` followed by that object as JSON. REST answers 422 with it as the body. The CLI prints the error and exits 1 (`--json` prints the object).
- **Existing concepts are reported, not broken.** Setting or changing a schema never rewrites concepts. The type write answers with `violations: {type, schemaVersion, count, violations: [{id, title, errors}], schemaErrors?}` (first 200; `schemaErrors`, present only when non-empty, lists the stored schema's own problems: patterns the matcher refuses, with paths into the schema), also at `GET /api/vaults/:id/types/:key/violations` and `brainz type-schema <type>`; local `brainz validate` lists them (and each `schemaErrors` entry) as warnings. Violating concepts stay readable with their values; their next `upsert_concept` has to satisfy the schema.
- **Single source.** Engine `packages/engine/src/type-schema.ts`: `validateTypeSchema`, `normalizeTypeSchema`, `validateConceptFields`, `conceptWriteRefusal` / `assertConceptWrite` (throws `TypeSchemaError` carrying the refusal), `resolveFieldsInput`, `findSchemaViolations`; `parseNote` returns `fields`. Core `Vault` and the VaultDO apply them. Contracts v41 (`typeSchemaSchema`, `fieldErrorSchema`, `fieldsRefusalSchema`, `typeSchemaViolationsSchema`, `conceptTypeWriteResponseSchema`, `fields` on concept shapes and on the upsert and create_task inputs).

## Last accessed

James, 2026-12-13: every concept carries `lastAccessedAt` (ISO) and `lastAccessedBy` (a label), so agents and people can find knowledge nobody reads any more. It is **side metadata, not content**: per `decision-git-native-datamodel` a read must never become a commit, so it is never written to a note's body or frontmatter. Each host keeps it in its own `concept_access` table (`id` primary key, `at`, `by`: the latest access only).

- **Single source.** Engine `packages/engine/src/access.ts`: `ACCESS_TABLE_SQL`, the conditional `ACCESS_UPSERT_SQL` + `accessUpsertParams`, the in-memory `AccessThrottle`, `normalizeAccessor`, `parseNotAccessedSince`, `isNotAccessedSince`. Core `Vault.recordAccess(ids, by)` and VaultDO `recordAccess` apply them.
- **What counts as an access:** `get_concept` (and the REST concept GET, which is what the UI panel calls when it opens a concept); every concept a `get_context` briefing actually returns (seeds and expanded ids in `included`); `take_task`, for the claimed task and every concept its briefing returns. **Not** list, search, related, graph payload or stats reads, and nothing a write tool returns. Unknown ids are skipped.
- **The values a read returns are those from before it**: the access is recorded after the result is built, so `get_concept` shows who read the concept previously, not "just now by me".
- **Throttle.** One concept bumps at most once per 10 minutes (`ACCESS_THROTTLE_MS`) while the same accessor keeps reading it: the host's in-memory `AccessThrottle` remembers each concept's last recorded bump and skips a read only when that bump was by the same accessor inside the window (a different accessor always records, so the stored last reader is the real one), and the SQL only replaces an existing row when the accessor differs or the stored bump is at least 10 minutes old, so a second process (or a lost in-memory map) still can't storm writes.
- **Accessor label.** `take_task` records its `takenBy` (default `"an agent"`). `get_concept` and `get_context` take an optional `accessedBy`; without it the stdio server records the MCP client's name from `initialize`, else `"local"`. Labels are trimmed, whitespace-collapsed and cut to 120 characters. Cloud identities: SPEC-CLOUD.md "Last accessed (cloud)".
- **Surfaces.** The two fields are optional on every concept shape (contracts `conceptMetaSchema` and `toolConceptMetaSchema`, so `get_concept`, `list_concepts`, `list_tasks`, task tool results and REST concept/task shapes); absent means never accessed. Graph nodes carry `lastAccessedAt`.
- **`notAccessedSince`** on `list_concepts` and `search_concepts` (and REST `GET …/concepts` / `…/search`): keep only concepts not accessed since that point, never-accessed ones included. The value is an ISO day (`2026-11-01`, UTC midnight), an ISO 8601 date-time (`2026-11-01T08:30`, optional seconds, fraction, `Z` or `±hh:mm`), or a day count `<n>d` (`30d`); anything else is an error (`isError` / 400). Search applies it after ranking, to its usual over-fetched candidate set.
- **Lifecycle.** Deleting a concept deletes its access row. Locally the table lives in the derived `.brainz/` index, so deleting `.brainz/` forgets access history (it is not in the notes by design).
- **Dreaming** does not use it yet. It is a candidate signal (e.g. favour long-unread concepts for consolidation); any use must stay read-only on the access table.
- `CONTRACTS_VERSION` 32.

## Git object model

Phase 1 of the git-native data model (vault concept `spec-git-native-datamodel`, sections 1, 2A and 6): a Workers-safe git core in `@brainz/engine` (`packages/engine/src/git/`). Nothing stores vaults in git yet; the local and cloud stores adopt it in later phases.

- **Objects.** Blob, tree and commit encode and decode byte-identically to git; an object id is the SHA-1 of `<type> <size>\0<data>` (`hashObject`). SHA-1 is plain TypeScript and synchronous, so a writer can plan, hash and CAS a commit with no `await` in between. Trees sort entries git's way (a directory compares as `name/`; directory mode `40000`). Decoded commits keep extra headers (`gpgsig`, `encoding`, …) so they re-encode to the same bytes. Loose objects (`.git/objects/xx/…`) are the zlib of the framed object, through `CompressionStream("deflate")`.
- **Commit trailers.** Every Brainz write will be one commit whose message ends in a trailer paragraph: `Brainz-Actor: <who>`, `Brainz-Op: create|take|complete|lane|edit|delete|dream|merge|revert`, one `Brainz-Node: <id>` per touched node, `Brainz-Claim: <uuid>` on a `take_task` with a `requestId`, and `Brainz-Merge: <branch>` on merges (`brainzCommitMessage`, `readBrainzTrailers`; a commit without them is a human commit).
- **Seams.** `ObjectStore {get, put, has}` (content-addressed; `put` is idempotent) and `RefStore {read, cas(name, expectedOld | null, next | null), list}`. `cas` moves a ref only if it still points at `expectedOld` (null: only if it does not exist yet; `next` null deletes it); a stale `expectedOld` is refused with the current value and never applied. That one atomic step is what serializes writers. `MemoryObjectStore` / `MemoryRefStore` implement them for tests.
- **Node layout.** One markdown file per node; identity is the frontmatter `id`, never the path. New writes go to `<type>/<id>.md`, tasks to `task/<YYYY-MM>/<id>.md` by the UTC month of `createdAt` (`task/<id>.md` without one) (`nodePath`). Readers accept a node at any path: `findNodePath` finds the first `<id>.md` breadth-first, so legacy `concepts/**` trees keep working.
- **Trees by path.** `updateTree(root, changes)` rewrites only the directories on changed paths (every other subtree keeps its sha) and drops directories left empty; `buildTree` builds from scratch. `diffTrees(a, b)` lists added, deleted and modified files sorted by path and never reads a subtree whose sha is the same on both sides, so it costs O(changed nodes). `walkFirstParent(start, {until, limit})` walks history newest first like `git log --first-parent`.
- **Canonical serializer.** `canonicalNote(frontmatter, body)` (and `serializeNodeDoc({frontmatter, body})`) gives the same node the same bytes, and so the same blob sha, wherever it is written: the keys `id, title, type, status, product, tags, code_areas, task_status, taken_by, taken_at, done_at, start_date, end_date, estimate, createdAt, updatedAt, relations, lane` in that order, then any other keys alphabetically; nested map keys sorted; Dates as ISO strings (`start_date`/`end_date` as `YYYY-MM-DD`); `undefined` dropped; LF line endings; one blank line between the frontmatter and the body; the body's leading blank lines dropped and exactly one trailing newline. Canonicalizing a parsed canonical note gives the same bytes.
- **`serializeNote` fix.** A body that itself starts with `---` is written as body; it used to be re-read as a second frontmatter block and lost.

## Node merge

The 3-way merge the git-native data model (`spec-git-native-datamodel` section 3, "Conflict policy") uses to merge one branch into another. It ships first as pure engine code with no caller: the lane-branch merges (`complete_task` with `merge`, `merge_branch`, `resolve_merge`) and dreams-as-branches wire it in later phases of `epic-git-native-datamodel`. Engine `packages/engine/src/git/merge.ts` (Workers-safe, no git objects or fs: it takes parsed nodes, `{frontmatter, body}`).

- **`mergeNode(base, ours, theirs, opts?)`**: `null` means the node is absent on that side.
  - **Frontmatter, per field.** A field only one side changed takes that side. A field both sides changed to different values goes to the **later write**: `opts.oursTime` / `opts.theirsTime` (e.g. commit times), else each side's frontmatter `updatedAt`; on a tie or no time, a fixed order of the two values decides, so the result doesn't depend on which side is "ours". A plain map (e.g. `lane`) merges per sub-field the same way, so a lane write and a concurrent edit both survive. Values compare by content (a YAML date equals the same instant).
  - **Sets.** `tags`, `code_areas` and each `relations` key are 3-way set merges: an item survives when both sides keep it or either side adds it, so adds and removes from both sides survive. Base items keep their order and additions follow, sorted. An emptied set or `relations` key is dropped.
  - **Body: diff3 line merge.** Lines are split on `\n`. Hunks one side changed take that side, identical changes on both sides are taken once, and disjoint hunks auto-merge (an Outcome appended on one side and a link redirected on the other). A hunk both sides changed differently is a conflict: the node is not merged and the result is `{status: "conflict", conflict: {id, base, ours, theirs}, frontmatter}`, the three bodies plus the frontmatter merged as far as it goes, so a resolver only picks the body. A stored node never contains conflict markers.
  - **Existence.** Deleted on one side and unchanged on the other: deleted. Deleted on one side and **modified** on the other: the delete loses, and the node survives with the tag `merge-conflict` (`MERGE_CONFLICT_TAG`, reported as `flagged`). Added on one side: kept. Added on both with different bodies: a conflict with `base: null`.
- **`mergeTrees(base, ours, theirs, opts?)`** merges node trees keyed by **id**, never by path (`Map<id, {path, frontmatter, body}>`), so a rename (a path change) on one side merges with an edit on the other; a path both sides moved differently goes to the later write. It returns the cleanly merged tree, the `flagged` ids, and `conflict`: `null`, or `{conflict: "merge", nodes: [{id, base, ours, theirs}]}` listing every conflicted node.
- **`opts.prefer`** (`"ours"` or `"theirs"`): that side wins every field and run of lines both changed, so there is no conflict; the rest merges as above. With `opts.wholeLists`, a list both changed goes whole to it instead of merging item by item.
- **Properties** (seeded property tests): on disjoint changes the merge is commutative in ours/theirs and keeps both sides' changes; `mergeNode(b, x, x)`, `mergeNode(b, x, b)` and `mergeNode(b, b, x)` return `x`; merging the result again with either side changes nothing.
- **Wire shape.** Contracts `packages/contracts/src/git-merge.ts` (`mergeConflictSchema`, drift-guarded against the engine type) is not exported from `@brainz/contracts` yet; it goes public with the merge tools.
