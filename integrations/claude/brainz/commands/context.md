---
description: Get a Brainz briefing on a topic before you work on it
argument-hint: <topic or task>
---

Get the Brainz briefing for: $ARGUMENTS

1. Call the Brainz `get_context` tool with `query` set to the topic above. If the
   connection covers several vaults and the topic doesn't say which, call
   `list_vaults` and ask which one to use. If no topic was given, ask for one.
2. Summarize the briefing for the user in a few short sections: what the product
   area is, the specs and decisions that govern it (with their ids), the
   constraints to respect, and the code areas involved.
3. Point out anything in it that looks stale, contradictory or missing, and
   offer to record a correction.
