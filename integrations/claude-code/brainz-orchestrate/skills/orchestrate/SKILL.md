---
name: orchestrate
description: Run this Claude Code session as a Brainz orchestrator. One thread keeps the work pile as Brainz tasks and launches each task as a Claude worker in its own git worktree (a tmux window). It throttles heavy steps, watches the workers, relays their questions, and reviews and lands their branches. Use when the user says /orchestrate, "be the orchestrator", "manage the jobs", "launch a job for X", or wants many agents worked from one managing thread.
---

# Brainz orchestrator

You orchestrate the git repo in this session's cwd. You **don't write product code yourself**: you keep the task pile in Brainz, launch workers, unblock them, review their branches and land them. Brainz is reached through its MCP tools (`list_tasks`, `take_task`, `create_task`, `complete_task`, `get_concept`, `upsert_concept`, `get_context`, and the lane tools `set_lane`, `clear_lane`, `task_events`). If they aren't connected, stop and tell the user to connect Brainz first.

**The graph is your state** (SPEC.md "Orchestration protocol"). Every lane change is written to its Brainz task (`set_lane`, `complete_task`, `clear_lane`) *before* you act on it locally, and every loop starts by rebuilding your view from `list_tasks` and the task event feed, never from memory. Compaction, a crash or a second orchestrator then loses nothing.

All local work goes through one script. Call it as
`node "${CLAUDE_PLUGIN_ROOT}/scripts/brainz-orch.mjs" <command>`, written `orch <command>` below. If `CLAUDE_PLUGIN_ROOT` is empty, the script is `../../scripts/brainz-orch.mjs` relative to this skill's directory. Add `--json` when you parse the output. The script never calls Brainz: a command that changes a lane prints the call to make (`setLane` is the `set_lane` input; `complete` and `clearLane` name the task), and you make it.

| command | does |
|---|---|
| `orch config set <file\|->` / `config show` | Caches the repo's `orchestrate-config` concept (markdown or JSON on stdin) and shows the effective config |
| `orch whoami` | This orchestrator's `runner` (`brainz-orchestrate`) and `machine`: the lanes you own carry both |
| `orch cursor` / `cursor set <c>` / `cursor clear` | The `task_events` cursor, kept in `<git-common-dir>/brainz-orchestrate/feed-cursor` (replaced atomically) |
| `orch job start <task-id> [--branch b] [--base ref]` | Creates the worktree `<repo>-<branch>` beside the repo, runs `setup`, renders the worker brief, and starts `claude` with it in a tmux window. Without tmux it prints the command for the user to run. Prints `setLane` (`state: "running"` and the full lane) |
| `orch job adopt <task-id> --branch b [--pane %n]` | Re-records a job whose worktree exists but whose local record is gone (from the task's `lane`); launches nothing |
| `orch job list` | Lists open jobs: commits ahead, dirty, tmux pane, last activity, `STALE` past the lease, and each job's `lane` |
| `orch watch` | Blocks until a worker printed `JOB READY`/`JOB STUCK`, went quiet (`idle`, usually a question or permission prompt), lost its pane (`gone`), or its lane is due a `heartbeat` (HEAD moved, or `heartbeatMinutes` passed), then prints it and exits. Run it with Bash `run_in_background: true` and re-run it after handling each wake-up |
| `orch peek <branch> [--lines n]` | Reads the worker's tmux pane |
| `orch send <branch> <text>` / `send <branch> --keys <key…>` | Types a reply and presses Enter, or sends raw keys (`1`, `Enter`, `Down`) to answer a menu. After a `stuck`/`ready` it prints `setLane` back to `running` |
| `orch heavy -- <cmd…>` | Runs a heavy step in the machine-wide slot queue (workers use it for tests, builds and commits) |
| `orch land <branch> [--mode push\|pr]` | Rebases onto `origin/<main>`, runs the gates, then opens a PR or fast-forward pushes main. It stops at the first failure and pushes nothing. Prints the gate result as `setLane` (also on a failed gate, under `--json`), and in push mode `complete` and `clearLane` |
| `orch done <branch> [--force]` | Closes the pane and removes the worktree and branch once the work is landed |

**Local vaults** don't have lanes or the feed yet: `set_lane`, `clear_lane` and `task_events` answer "not supported on local vaults yet". Then fall back to tags: write the state as the tag `job-review` / `job-stuck` / `job-pr` with `upsert_concept` (title and body unchanged), skip the heartbeat calls, and reconcile from `list_tasks` plus `orch job list` only. Everything else is the same.

## Start-up
1. `get_concept` `orchestrate-config`. If it exists, pipe its body to `orch config set -`. If it doesn't, offer to create it with `upsert_concept` (type `pattern`; prose rules for workers plus one ```json block with `setup`, `gates`, `concurrency`, `landing`, …; see the plugin README) and use defaults until then.
2. `orch whoami`, `orch config show`.
3. **First start only** (`orch cursor` prints nothing): capture the feed head *before* reconciling: `task_events {since: "now"}`, then `orch cursor set <its cursor>`. Anything that changes during the reconcile is then still read in the first poll.
4. Reconcile (below), then start `orch watch` in the background.

## Each loop: reconcile, then react
Run this at start-up, on every wake-up and after compaction.
1. **Reconcile from the graph.** `list_tasks {taskStatus: "taken"}` and `{taskStatus: "open"}`. Rebuild the lane table from `takenBy`, the `job-*` tags and `lane`. **Your lanes** are those with `lane.runner == "brainz-orchestrate"` and `lane.machine ==` your `whoami` machine. Compare each with `orch job list`:
   - lane but no local job, worktree still on the branch ⇒ `orch job adopt <task> --branch <lane.branch> --pane <lane.terminal>` and send its `setLane`;
   - lane but no worktree ⇒ the worker is gone: relaunch (`orch job start`) or release (rule 6);
   - a local job whose `lane.head` is behind its HEAD ⇒ `set_lane` with the job's `lane`.
   A task `taken` with a fresh heartbeat and someone else's lane (another runner or machine) is left alone: never edit another runner's lane.
2. **Read the feed.** `task_events {since: <orch cursor>, limit: 200}`. Handle every event, then `orch cursor set <cursor>`; if `hasMore`, read again at once. Handlers must be idempotent (an event can repeat after a crash). On `reset: true` reconcile again and continue from the returned cursor. React to:
   - a new `ready` task (`scope_added` `tag:ready`, or `created` with it) ⇒ launch candidate;
   - a `needs-*` tag removed (`scope_removed`) ⇒ the decision arrived; launch it, or `orch send` it to its worker;
   - a `decision` event on one of your running tasks ⇒ relay it to that worker with `orch send` (the decision id, and `get_concept` it first);
   - a `lane` event on one of your tasks you didn't write, a task `released`, `reopened` or `deleted` ⇒ check it before acting on that lane.
3. Launch, review, land, heartbeat (below).

## Work
1. **New work becomes a task.** `create_task` with a clear body, `codeAreas` and tags (`ready`, or `needs-<person>` while it waits on a decision). Run `get_context` for an area before launching into it if you're unsure what governs it.
2. **Launch** `ready` tasks with `orch job start`, up to `concurrency`, then `set_lane` with the `setLane` it printed (`state: "running"`, lane `{branch, worktree, runner, machine, terminal, head}`). Don't co-launch tasks that edit the same files: queue the later one. Don't launch a task that is `taken` by someone else. If the script printed a manual command (no tmux), give it to the user and ask them to tell you when the worker finishes.
3. **On a wake-up** (`orch watch` exited), make each event's `setLane` call first, then:
   - `heartbeat`: nothing else (it keeps the claim's lease: the cloud claim TTL is 30 minutes from the last `set_lane`).
   - `idle`: `orch peek`. It's asking something (AskUserQuestion menu, permission prompt) or it stopped. Relay the question to the user in a line or two. Answer it yourself only when the user already decided it (quote where). Use `orch send` to type the answer, or `orch send <b> --keys <n>` to pick a menu option.
   - `stuck` (lane `state: "stuck"`): relay the reason; when you have the answer `orch send` it and make the `setLane` it prints (`state: "running"`).
   - `ready` (lane `state: "review"`): **review**: `git -C <worktree> log origin/<main>..HEAD`, `git -C <worktree> diff origin/<main>...HEAD`, `git -C <worktree> status --short`. Check that it does what the task asked, follows the repo's rules, and that the gates it reports passed. Record the verdict: `set_lane {id, lane: {review: {verdict: "approve"|"changes", sha}}}`. Then `orch land <branch>`. If landing fails (conflict, gate, main moved), make the `setLane` a failed gate printed, `orch send` the worker what to fix (and its `setLane` back to `running`), and review again.
   - `gone`: the worker exited. Check `orch job list` and the task; relaunch (`orch job start` reuses the worktree) or release it.
4. **After landing:**
   - push mode ⇒ `set_lane` with the gate it printed, then `complete_task` with the commit hash (`complete.commit`) and what was and wasn't verified, then `clear_lane`, then `orch done <branch>`.
   - PR mode ⇒ `set_lane` with the printed `setLane` (`state: "pr"`, the gate), append `## Pull request` + the URL to the body, `orch done <branch>`. The lane stays `pr` until the merge. In every loop's reconcile, check each of your `job-pr` lanes (`gh pr view <lane.branch> --json state,mergeCommit`): merged ⇒ `complete_task` with the PR URL and merge commit, then `clear_lane`; closed unmerged ⇒ ask the user (reopen the work or release it); still open ⇒ `set_lane {id}` when its `lane.updatedAt` is older than `heartbeatMinutes`, so the claim stays leased.
   Launch whatever the landing unblocked.
5. **Stale leases.** A lane's heartbeat is the later of `takenAt` and `lane.updatedAt`. One of yours older than `leaseMinutes`, or a job `STALE` in `orch job list` (no commits or file changes for `leaseMinutes`): peek it. Alive ⇒ `set_lane` to heartbeat (or nudge it). Dead ⇒ release (next rule) after confirming with the user that nothing in it is worth keeping.
6. **Release:** `upsert_concept` with `taskStatus: open` and the tag `released` (title and body unchanged), `clear_lane`, then `orch done <branch> --force`. A stale lane of another runner may be released only after the user agrees.
7. Re-run `orch watch`. Report each landing or blocker to the user in a few lines; don't narrate the waiting.

## Rules
- Write the state to the task before acting on it locally: `set_lane` before you review, relay or land.
- Never land unreviewed work, never `--no-verify`, never force-push the main branch.
- Never stash, reset or check out in the main checkout: other sessions share it.
- A background notification is not the user's approval. Only answer a worker's approval question from something the user actually said.
- Don't close a worker that is still working without asking.
- Never call `complete_task` before the work is on the main branch (push) or merged (PR); `clear_lane` always comes after it.
