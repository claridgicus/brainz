---
name: brainz
description: >-
  Use a Brainz vault, the user's shared product-knowledge graph, through the
  Brainz connector. Use when the user mentions Brainz or a Brainz vault, asks
  what the specs, decisions or constraints say about part of their product,
  asks for context before planning, writing or changing something in a product
  they track in Brainz, or wants a decision, feature or finding recorded.
---

# Brainz

Brainz (https://brainz.brownmatter.ai) holds a product's knowledge as linked
markdown concepts: domains, features, stories, specs, workflows, decisions,
constraints, glossary entries, epics and tasks. Concepts are joined by typed
relations (`part_of`, `realizes`, `governed_by`, `depends_on` and more) and
anchored to the codebase through `codeAreas` paths. The tools come from the
plugin's **Brainz** connector.

## Connecting

The connector signs in with OAuth. If the Brainz tools are missing, or a call
fails with `Auth required` or a 401, the user hasn't connected it yet:

- **claude.ai or Cowork:** open Customize → Plugins → Brainz, and under
  **Connectors** choose **Connect**, then **Continue**. Under
  **Authentication** choose **Sign in now** (Claude may preselect "No sign-in",
  which leaves every tool failing), then **Add**. Brainz opens in the browser:
  sign in, tick the vaults Claude may use, and allow access.
- If the connector was added with "No sign-in", remove it under Customize →
  Connectors and connect again from the plugin page.
- **Claude Code:** run `/mcp`, pick **brainz** and choose **Authenticate**.

Never ask the user for an API key or token in chat, and never print one.

## Which vault

A connection covers the vaults the user ticked when connecting. When it covers
more than one, every tool takes a `vault` argument (a slug or id) and
`list_vaults` lists them with the user's role in each. Pick the vault the user
named. If the request doesn't make it clear, list the vaults and ask. A viewer
role means read tools only for that vault.

## Before planning, writing or changing anything

1. Call `get_context` with a `query` describing the work (or `ids` of concepts
   you already know). It returns a markdown briefing of the specs, decisions
   and constraints that govern the area, with their code areas. Read it before
   you plan, and follow what it says. If it conflicts with the user's request,
   say so and ask.
2. Use `search_concepts` when you don't know which concept ids exist,
   `get_concept` for one full note, and `get_related` to map what else a change
   touches.
3. When you hand work to a subagent, paste the briefing into its prompt.
4. If a result says the vault isn't onboarded, tell the user. Offer to run
   `onboard {action: "start"}`, which returns a playbook for indexing the
   product, but only when you can read the product's code.

## Recording what changed or was decided

A graph that lags the product misleads the next person or agent, so write back
when the work settles something:

- **Search first.** Call `search_concepts` for the topic before creating
  anything. Update the existing concept rather than adding a near-duplicate.
- **Before rewriting a concept, re-read it** with `get_concept`, keep its
  relations and frontmatter, and change only what is new.
- **Decisions:** `upsert_concept` with `type: "decision"`, a title that states
  the choice ("Decision: billing runs on Stripe"), and a body that says what
  was chosen, the alternatives, why, and who decided. Link it to what it
  governs with `link_concepts` (`governs`) or the `part_of` domain.
- **Features, specs and constraints:** `upsert_concept` with the matching
  `type`, and `codeAreas` pointing at where they live when you know.
- **Missing edges:** `link_concepts`.
- Ids are slugs (lowercase letters, digits and dashes).
- `delete_concept` and overwriting someone else's note are destructive. Confirm
  with the user first.

If a result carries a staleness notice, offer to run `sync`, which returns a
playbook for bringing the graph back in line with the code.

For the shared task pile (finding, claiming, filing and completing work), see
the `brainz-tasks` skill.

## Other tools

- `list_concepts {type?, tag?}` and `vault_stats {}`: what the vault holds.
- `create_vault {name}`: makes a new vault and adds it to this connection.
- `dream {action: "status" | "diary" | "revert" | "configure"}`: the vault's
  nightly consolidation. `revert` undoes one dream. Change the configuration
  only when the user asks.
