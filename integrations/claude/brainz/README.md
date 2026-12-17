# Brainz plugin for Claude

[Brainz](https://brainz.brownmatter.ai) keeps your product's knowledge (domains,
features, specs, decisions, constraints and tasks) as a linked graph that every
person and agent on the team reads from and writes to. This plugin brings it into
Claude: in Cowork, in chat on claude.ai and the desktop app, and in Claude Code.

It bundles:

- **The Brainz connector**, the hosted MCP server at
  `https://brainz.brownmatter.ai/mcp`. It's the same server as the Brainz listing
  in the Claude connector directory, so having both gives you one set of tools.
- **Two skills.** `brainz` teaches Claude to pull a briefing of the specs and
  decisions that govern an area before it plans or changes anything, to search
  before it creates, and to record decisions and changes back into the graph.
  `brainz-tasks` covers the shared task pile: what's open, claiming a task,
  filing follow-ups without duplicates, and completing work with its outcome.
- **Three commands** (in Cowork and Claude Code; chat applies them as skills):
  - `/brainz:context <topic>`: a briefing on a topic before you work on it.
  - `/brainz:tasks [open | taken | done | id]`: the task pile, with suggestions.
  - `/brainz:decide <decision>`: record a decision, linked to what it governs.

## Install

You need a free Brainz account with a vault: sign up at
<https://brainz.brownmatter.ai/signup>.

**Cowork and claude.ai:**

1. Open Customize → Plugins, choose **Add** → **Add marketplace** → **Add from
   a repository**, enter `claridgicus/brainz` and choose **Sync**. (Or zip this
   folder from a clone of the repository and use **Add** → **Upload plugin**.)
2. Add **Brainz** from that marketplace and open it.
3. Under **Connectors**, choose **Connect**, then **Continue**. Under
   **Authentication**, choose **Sign in now** (Claude may preselect "No
   sign-in", which leaves the tools failing), then **Add**.
4. Sign in to Brainz in the browser, tick the vaults Claude may use, and allow
   access.

**Claude Code:**

```
/plugin marketplace add claridgicus/brainz
/plugin install brainz@brainz
```

Then run `/mcp`, pick **brainz** and choose **Authenticate**.

Full steps: <https://brownmatter.ai/docs#cowork>.

## Use it

Ask about your product in plain words ("what do the specs say about billing
retries?", "brief me on the onboarding flow before we change it", "what tasks
are open?"), or use the commands above. With more than one vault connected,
Claude asks which one to use.

## Data

The plugin contains only instructions and the connector's URL: no code runs on
your computer and it holds no credentials. Claude sends tool calls (their
arguments, such as a search query or the text of a concept you save) to
brainz.brownmatter.ai over OAuth, and only for the vaults you ticked when you
connected. Brainz never receives your conversation. Read tools change nothing;
tools that overwrite or delete are marked destructive, so Claude asks first.

Brainz itself also sends vault text to an LLM provider. Dreaming, the nightly
sweep that tidies each vault (on by default, switched off per vault in its
settings or with the `dream` tool), sends excerpts of the vault's concepts,
never your conversation, to Cloudflare Workers AI (Brainz's host) or, if the
vault owner added their own key, to that Anthropic or OpenAI-compatible
provider. A vault's owners and editors can pin it to Workers AI in its
dreaming settings, and then that vault's text goes to Workers AI even though
the owner has a key. Concept text is also embedded on Workers AI for search,
whether or not dreaming is on. Privacy policy:
<https://brownmatter.ai/privacy>. Terms: <https://brownmatter.ai/terms>.
Support: support@brownmatter.ai.

## License

MIT, see [LICENSE](LICENSE).
