# Brainz in the Claude directory: plugin bundle packet

Prepared 2026-12-14 for **James to submit** from his paid Claude account. Nothing here is
submitted automatically.

The directory has two kinds of listing, and Brainz needs both
([publish](https://claude.com/docs/directory/publish)):

| Listing | What | State |
|---|---|---|
| **MCP connector** `brainz` | `https://brainz.brownmatter.ai/mcp` | **Published** 2026-10-30 through the developer portal. Packet and history: [`../anthropic.md`](../anthropic.md). Nothing to resubmit. |
| **Plugin bundle** `brainz` | The folder [`integrations/claude/brainz`](../../../integrations/claude/brainz) in `claridgicus/brainz` | **Not submitted.** This packet. |

The plugin bundles the same connector URL, so someone with both sees one set of tools, and
adds two skills and three commands. Once both are listed from the same organization, pair them
(see "After it's published").

Sources, fetched 2026-12-14: [submit a plugin](https://claude.com/docs/plugins/submit) ·
[pre-submission checklist](https://claude.com/docs/plugins/pre-submission-checklist) ·
[plugin structure](https://claude.com/docs/plugins/build) ·
[platform support](https://claude.com/docs/plugins/platform-support).

## The old Console form

The earlier Claude Console form for plugins is no longer supported. Brainz never used it: the
connector went through the developer portal at claude.ai/directory/manage, which is the
current one. To be sure, open <https://platform.claude.com/plugins/submissions>. If it lists
anything for `claridgicus/brainz` (for example an old `brainz-orchestrate` attempt), select
**Withdraw**, or if there is no Withdraw button, email `directory@anthropic.com` to have it
moved. Otherwise the portal can refuse **Submit for review** with "Already submitted by
another organization".

## Before you open the portal

| # | Item | How to check |
|---|---|---|
| 1 | PR #10 (`feat/cowork`) is merged, so the plugin is on `main` | `integrations/claude/brainz/.claude-plugin/plugin.json` on github.com |
| 2 | The repo is public | It is (`claridgicus/brainz`). The listing can't go live from a private repo. |
| 3 | Your GitHub account is connected on claude.ai, in the organization you submit from, and can push to `claridgicus/brainz` | The portal checks it at **Submit**; it offers **Connect GitHub** if not |
| 4 | Local validation passes | `claude plugin validate ./integrations/claude/brainz` prints `✔ Validation passed` and "These checks found nothing to report" |
| 5 | Submit from the same organization that owns the `brainz` connector listing | Needed to pair them later. The first organization to submit a repo folder holds that listing. |

## Step 1: Source

Portal: <https://claude.ai/directory/manage> → **Submit new** → **Plugin bundle**.

| Field | Value |
|---|---|
| Repository | `claridgicus/brainz` |
| Plugin path | `integrations/claude/brainz` |
| Branch or tag | leave empty (follows `main`, the default branch) |

Select **Validate**. Expected: no **Blocking** findings. The folder holds only Markdown, JSON,
the MIT `LICENSE` and one 512 px PNG icon, with no `bin/`, hooks, scripts, launchers or
credentials. If anything is flagged, fix it on a branch, land it, then **Re-validate**.

## Step 2: Listing details

The portal reads these from the repo; to change one, edit the file, land it and validate again.

| Field | Source | Value |
|---|---|---|
| Name (permanent) | `plugin.json` `name` | `brainz` |
| Display name | `displayName` | `Brainz` |
| Short description | `description` | "Your product's specs, decisions and tasks in Claude. Connects the Brainz knowledge graph (brainz.brownmatter.ai) and teaches Claude to pull a briefing before it works, record what it decides, and work a shared task pile with your team and other agents." |
| Description | `README.md` | The plugin README: what it bundles, install, use, data |
| Publisher | `author` | Brownmatter, https://brownmatter.ai |
| Icon | `icon` → `.claude-plugin/icon.png` | The Brainz zombie-brain mark on its dark tile, 512×512 PNG (same as `../assets/brainz-tile-512.png`). The portal takes it once, at the first save or submit; changing the file later doesn't change the listing icon. |
| Privacy policy | `privacyPolicyUrl` | https://brownmatter.ai/privacy |
| Terms | `termsOfServiceUrl` | https://brownmatter.ai/terms |
| Homepage / docs | `homepage` | https://brownmatter.ai/docs#cowork |
| License | `license` + `LICENSE` | MIT |
| Version | `version` | `1.0.0` |

## Step 3: Data handling

| Question | Answer |
|---|---|
| Does the plugin read or store personal data? | The plugin itself stores nothing and runs no code. Through its declared connector it reads and writes the user's own Brainz vault content (product concepts and tasks they or their team wrote), and Brainz knows the user's account email. |
| Does it send data to services other than its declared connectors? | **No** from the plugin: its only endpoint is the declared connector `https://brainz.brownmatter.ai/mcp`. **Behind the connector**, Brainz sends vault text to an LLM provider: dreaming (the nightly consolidation sweep, on by default, off per vault in its settings or with `dream {action:"configure", enabled:false}`) sends excerpts of vault concepts, never conversation content, to Cloudflare Workers AI or, if the vault owner added their own key, to that Anthropic or OpenAI-compatible provider. A vault's owners and editors can pin it to Workers AI (`llm.provider: "workers-ai"`), and then that vault's text goes to Workers AI even though the owner has a key. Concept text is also embedded on Workers AI for search, whether or not dreaming is on. The plugin README's Data section says the same, and https://brownmatter.ai/privacy lists these processors. |
| How long is data kept? | The plugin keeps nothing. Vault content stays in the user's Brainz vault until they delete it or the vault (see https://brownmatter.ai/privacy). |
| Intended for people under 18? | **No.** |

## Step 4: Compliance

- Contact email: `support@brownmatter.ai` (monitored; James asked for it everywhere). The
  connector listing's contact is still james@plutocracy.io, see `../anthropic-contact-change-email.md`.
- Select all four acknowledgements (Directory Terms and Policy). Confirm each with James.

## Step 5: Review and submit

- **How new versions reach the directory:** keep **GitHub push webhook** (the default) and
  select **Set up push updates** afterwards (needs admin on the repo). The directory also checks
  `main` on a schedule.
- **Auto-publish passing versions:** on. Anthropic still decides whether a reviewer publishes
  each version.
- Select **Submit for review**. A person reviews a new listing. Track it on the plugin's page
  (**Versions** tab).

## Reviewer access

The plugin form has no reviewer-credentials field. If a reviewer asks for an account, use the
connector's reviewer account (password sign-in, no email step), from
`~/.config/brainz-reviewers/anthropic.json` on James's machine, never committed. Its "Brainz
demo" vault is seeded by `../seed-reviewer-vault.mjs`. Prompts that exercise the plugin
against that vault:

1. `/brainz:context lead scoring`: a briefing on the lead-scoring area, with its specs and decisions.
2. `/brainz:tasks open`: the open tasks, with up to three suggestions.
3. "Take the task about lead score explanations": `take_task` via the `brainz-tasks` skill.
4. `/brainz:decide we'll use PostHog for product analytics because it can self-host in the EU`:
   searches first, drafts a decision, saves only after approval.
5. "Brief me on showing reps why a lead's score changed before we change it" (no command): the
   `brainz` skill calls `get_context`.

Reset the vault afterwards with `node docs/submissions/seed-reviewer-vault.mjs` (see the
anthropic packet's "Reviewer vault upkeep").

## Screenshots

The plugin listing reads its text and icon from the repo and has no screenshot field.
Screenshots from James's account stay out of the repo.

## Live run on claude.ai, 2026-12-14 (James's account, PR #10's `feat/cowork` branch, before it landed on `main` as dedbf0b)

- **Upload plugin** (zip of the folder): accepted. The plugin page lists the `brainz` connector
  (brainz.brownmatter.ai, "Not connected"), both skills and the three commands. The uploaded
  copy shows a generic plug icon, not `icon.png`; the directory takes the icon at submission.
- **Connect:** the plugin's **Connect** opens "Add custom connector" (name `brainz`, the
  `.mcp.json` URL), then an **Authentication** step that **preselects "No sign-in" (Detected)**,
  because `/mcp` answers anonymous `initialize` and `tools/list` (lazy auth). Picking **Sign in
  now** → **Add** went to `/oauth/authorize` with
  `client_id=https://claude.ai/oauth/mcp-oauth-client-metadata` (CIMD),
  `redirect_uri=https://claude.ai/api/mcp/auth_callback`, `scope=vault offline_access`, then the
  "Connect claude.ai to Brainz" consent; **Allow access** returned to Claude with the connector
  **Connected**. The README, the skill and brownmatter.ai/docs tell users to pick **Sign in
  now**. Whether "No sign-in" still gets the inline Connect card on the lazy-auth 401 is
  untested. Since 2026-12-22 `/mcp` answers anonymous `initialize` with the 401 challenge instead
  (task `claude-connector-dialog-detects-no-sign-in-for-brainz-mcp`); re-check what the dialog
  detects once that is live.
- **Commands in chat:** `/brainz:context directory submissions` was recognised as a command
  (`/context` chip). The turn did not run: the account had reached its usage limit (resets
  2026-12-19), so the `get_context` call through Claude is still to do.
- **Add marketplace** → **Add from a repository** → `claridgicus/brainz` → **Sync** works and
  lists the marketplace's plugins. A `#branch` suffix is ignored (it synced `main`), so the
  `brainz` entry appears only once PR #10 is on `main`. Re-check then: add Brainz from the
  marketplace, connect, and run `/brainz:context` and a plain "brief me on …" prompt.
- Left in James's account: the marketplace `claridgicus/brainz` (syncs `main`), the connected
  `brainz` custom connector (vault "Brainz" only), and a chat "Directory submissions context".
  The uploaded test plugin was deleted.
- Cowork itself runs in the desktop app (macOS/Windows); this run used claude.ai on Linux, which
  loads the same plugin from the account.

## After it's published

- **Pair** the plugin with the `brainz` connector listing from the portal (both must belong to
  the same organization).
- **Release:** merge changes to `integrations/claude/brainz/` on `main` and raise
  `plugin.json` `version`. The directory scans each new commit and publishes it by the
  auto-publish setting. A version that fails stays unpublished; the last good one keeps serving.
- **Usage:** the plugin's **Usage** tab (installs, versions, skill and MCP runs, error rates).
- `brainz-orchestrate` is **not** submitted: it is Claude Code only (it starts `claude`
  workers in tmux and runs a Node script), so it stays in our own marketplace.
