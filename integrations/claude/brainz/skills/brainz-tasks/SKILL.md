---
name: brainz-tasks
description: >-
  Work the shared task pile in a Brainz vault: see what's open, claim a task
  and get its briefing, file follow-up work without duplicating it, and close a
  task with its outcome. Use when the user asks what to work on, what's open,
  taken or done in Brainz, wants to pick up or finish a Brainz task, or wants
  a bug, gap or follow-up filed in Brainz.
---

# Brainz tasks

Tasks are Brainz concepts of type `task` with a lifecycle: `open` → `taken`
(claimed by someone, with `takenBy`) → `done`. People and agents share one
pile, so claiming is how you avoid two of them doing the same work. Tasks can
be `part_of` a domain or an epic, `realize` features or stories, and be
`governed_by` specs. The board at https://brainz.brownmatter.ai shows the same
pile.

If the Brainz tools are missing or ask for sign-in, see the `brainz` skill
("Connecting").

## See what's there

`list_tasks {taskStatus?, domain?}` lists tasks. Show the user a short table
(id, title, status, who has it) rather than the raw result. For "what should I
work on", list the open tasks and suggest a few, with the reason (priority
tags, what they unblock).

## Claim a task

`take_task {id, takenBy}` claims it and returns its briefing: the task body
plus the specs and decisions it is governed by. Use a `takenBy` label that
names who is working on it (for example the user's name, or `claude`). Without
an `id` it claims the oldest open task, so pass the id unless the user asked
for "the next one". Claiming fails when someone else has the task; say who and
don't take it over.

Read the briefing before starting. Brainz records the claim, not the work, so
do the work in the user's tools as usual.

## Finish a task

1. Check the result against every spec the task is `governed_by`. Fix gaps or
   file them as tasks.
2. `complete_task {id, outcome}` with a short outcome: what changed, where,
   and anything left over.
3. Record what the work settled (decisions, changed specs) with
   `upsert_concept`, as the `brainz` skill describes.

Complete a task only when the user agrees it is done.

## File new work

1. Look first: `search_concepts` and `list_tasks` for the same thing.
2. `create_task {title, body, domain?, epic?, realizes?, governedBy?,
   codeAreas?, tags?}`. Write the body so someone without this conversation can
   act on it: what, why, where, and how to tell it's done.
3. `create_task` never overwrites. If it refuses with a list of existing or
   similar tasks, show them to the user. Add your report to one with
   `duplicateOf: <id>` (`reopen: true` reopens it if it's done), or pass
   `force: true` only for genuinely separate work.
