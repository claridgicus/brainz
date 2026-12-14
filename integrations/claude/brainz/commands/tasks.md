---
description: Show the Brainz task pile and pick up a task
argument-hint: "[open | taken | done | task id]"
---

Show the Brainz tasks for: $ARGUMENTS

- If the argument is a task id, call `get_concept` for it and summarize the task,
  its status and who has it, then offer to claim it with `take_task`.
- Otherwise call `list_tasks`, with `taskStatus` set to the argument when it is
  `open`, `taken` or `done` (default: `open`). Show a short table of id, title,
  status and who has it, then suggest up to three tasks to pick up next and say
  why.

Don't claim, complete or create a task unless the user asks.
