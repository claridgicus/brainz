---
description: Record a decision in Brainz, linked to what it governs
argument-hint: <the decision>
---

Record this decision in Brainz: $ARGUMENTS

1. If no decision was given, ask what was decided.
2. Call `search_concepts` for the topic. If a decision on it already exists,
   re-read it with `get_concept` and propose an update instead of a new one.
3. Draft the concept and show it to the user before saving:
   - `type: "decision"`, a title that states the choice
     ("Decision: billing runs on Stripe"), and a slug id.
   - A body with what was chosen, the alternatives considered, why, who decided
     and when.
   - The domain, feature or spec it belongs to or governs, found with
     `search_concepts`.
4. When the user approves, save it with `upsert_concept` and add the edges with
   `link_concepts`. Reply with the concept id.
