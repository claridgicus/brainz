# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Developers running AI coding-agent fleets**: an orchestrator agent delegates to coding subagents and needs product knowledge (features, decisions, constraints, patterns) briefed into each subagent's prompt.
- **The humans who curate that knowledge**: they read and edit the graph, move work on the board, and watch progress on the burndown and feature tree. They use the app daily, often beside an editor and a terminal.
- **Prospective users** arriving at brownmatter.ai, deciding whether to start free.

## Product Purpose

Brainz is a product-knowledge graph for agent orchestration. Concepts are markdown notes wired into a typed graph; agents query it over MCP (`get_context` returns a token-budgeted markdown briefing), take and complete tasks from it, and write back what they learn. Success: subagents get exactly the product knowledge they need while the orchestrator's context stays clean, and humans can see and steer the work.

## Positioning

A knowledge graph whose primary consumer is an orchestrator agent, with humans as welcome guests. Free hosted at brainz.brownmatter.ai (one Cloudflare Worker, one Durable Object per vault) or local-first from a folder of markdown via the open source CLI. MCP-native: remote `/mcp` and a stdio server.

## Operating Context

- App (`apps/cloud`): dashboard of vaults, graph workspace (`/v/[slug]`, must hold ~60fps at 2k concepts and stay usable at 5k), task board (status / epic / lane grouping), burndown, feature tree, vault settings (keys, members, types, dreaming), auth pages, OAuth consent, public share pages, transactional email.
- Marketing (`apps/marketing`): brownmatter.ai landing page, docs, legal pages, embedded demo screencasts recorded by `demos`.
- Agents operate the same data through MCP and REST; the UI must never invent wire shapes (`@brainz/contracts`).

## Capabilities and Constraints

- 14 built-in concept types plus per-vault custom types with user-chosen colours; pending (broken-link) concepts render dashed.
- Tasks have open / taken / done lifecycle, `takenBy` lane labels, tags such as `needs-*` (blocked) and `job-*` (lane state).
- No external CDN assets in the app; fonts are self-hosted.
- UI e2e and demo recordings rely on existing `data-testid`s and route structure.

## Brand Commitments

- Brainz is the product; Brownmatter is the company. Brainz keeps its name and the zombie half-eaten brain mark; Brownmatter keeps the 💩 mark. Emails fall back to 🧠 for the product mark.
- The brand joke (a silly mark) is played straight against a polished UI.
- factory.com is a style reference only: never its logo, wordmark, copy, imagery or fonts.

## Evidence on Hand

- `examples/demo-vault`: real demo content (Lead Scoring, Contact Import, GDPR Data Residency, ...).
- `apps/marketing/static/demos/*`: recorded product screencasts.
- No customer logos, testimonials or benchmarks exist; do not fabricate any.

## Product Principles

1. Agents first, humans welcome: every surface must also be legible as data an agent produced.
2. Show the graph working, not claims about it.
3. Free and open by default; never imply paid tiers that do not exist.
4. Daily-use calm: working screens favour scanability over spectacle.

## Accessibility & Inclusion

WCAG 2.1 AA contrast in both light and dark themes, including graph node colours and task state colours; keyboard-operable controls with visible focus; `prefers-reduced-motion` respected.
