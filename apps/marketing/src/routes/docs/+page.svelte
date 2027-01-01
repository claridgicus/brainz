<script lang="ts">
	import Seo from "#lib/components/Seo.svelte";
	import { AGENT_MCP_URL, APP_URL, MCP_URL, SIGNUP_URL, SITE_URL, SKILL_URL } from "#lib/links.ts";

	let { data } = $props();

	const title = "Docs — Get started with Brainz";
	const description =
		"Wire Brainz into your agents in minutes: hosted remote MCP at brainz.brownmatter.ai or the local-first CLI over stdio. Every MCP tool, documented.";

	const remoteMcpSnippet = `{
  "mcpServers": {
    "brainz": {
      "type": "http",
      "url": "${MCP_URL}",
      "headers": { "Authorization": "Bearer bz_..." }
    }
  }
}`;

	const serviceCurl = `curl -X POST ${APP_URL}/api/service/vaults \\
  -H "Authorization: Bearer bzs_…" -H "content-type: application/json" \\
  -d '{"name": "Store 42", "slug": "acme-store-42", "metadata": {"storeId": "42"}}'

curl -X POST ${APP_URL}/api/service/vaults/<vaultId>/keys \\
  -H "Authorization: Bearer bzs_…" -H "content-type: application/json" \\
  -d '{"role": "editor", "label": "store-42-agent"}'`;

	const claudeMcpAdd = `claude mcp add --transport http brainz ${MCP_URL} \\
  --header "Authorization: Bearer bz_..."`;

	const claudeCodeOauth = `claude mcp add --transport http brainz ${MCP_URL}
# then, inside Claude Code:
/mcp    # pick brainz → Authenticate`;

	const claudePluginInstall = `/plugin marketplace add claridgicus/brainz
/plugin install brainz@brainz
/mcp    # pick brainz → Authenticate`;

	const agentSignupSnippet = `# 1. connect UNAUTHENTICATED to ${AGENT_MCP_URL} — no Authorization header
#    initialize → tools/list shows two public tools: signup and sign_in

# 2. provision a workspace — no email, no human action required
→ tools/call signup { "vaultName": "Acme brain" }

# 3. the result is everything the agent needs — and no URL of any kind
← {
    "apiKey":         "bz_…",              // works immediately — keep it secret
    "vaultSlug":      "acme-brain",
    "expiresAt":      "2026-07-18T…",      // workspace expires in 7 days unless claimed
    "claimEmailSent": false
  }

# 4. keep it: the claim tool (authenticated) emails YOUR HUMAN an approval link
→ tools/call claim { "email": "you@company.com" }
← { "status": "sent", "expiresAt": "…" }   // link goes to the inbox, never to the agent`;

	const localInit = `# scaffold a vault (config + concepts/ + a sample note)
npx brainz init my-vault

# add concepts and link them
npx brainz add "Billing Engine" --vault my-vault --type feature --body "Handles invoicing."
npx brainz add "Ledger" --vault my-vault --body "Double-entry ledger."
npx brainz link billing-engine ledger --relation depends_on --vault my-vault

# query it
npx brainz search "billing" --vault my-vault
npx brainz context --query "billing" --budget 800 --vault my-vault`;

	const localMcpSnippet = `{
  "mcpServers": {
    "brainz": {
      "command": "npx",
      "args": ["brainz", "mcp", "--vault", "/absolute/path/to/my-vault"]
    }
  }
}`;
</script>

<Seo
	{title}
	{description}
	path="/docs"
	type="article"
	schema={[
		{
			"@type": "TechArticle",
			headline: title,
			description,
			url: `${SITE_URL}/docs`,
			author: { "@id": `${SITE_URL}/#organization` },
		},
	]}
/>

<div class="container prose docs">
	<header class="docs-head">
		<h1>Getting started</h1>
		<p class="lede">
			Two ways to run the same brain: hosted at <code>brainz.brownmatter.ai</code> (free, remote MCP
			over HTTP) or local-first from a folder of markdown (open source CLI, MCP over stdio). Both
			expose the identical vault toolset, so your orchestrator doesn't care which one it's talking
			to.
		</p>
	</header>

	<h2 id="connect">Connect from Claude or ChatGPT</h2>
	<p>
		Claude and ChatGPT connect to Brainz with OAuth: you add one URL, sign in to Brainz in your
		browser and pick a vault. There's no API key to copy. You need a free
		<a href={SIGNUP_URL}>Brainz account</a> with at least one vault. The server URL is the same for
		everyone:
	</p>
	<pre><code>{MCP_URL}</code></pre>

	<h3 id="connect-claude">Connect from Claude</h3>
	<p>In claude.ai or Claude Desktop:</p>
	<ol>
		<li>
			Open <strong>Customize &rsaquo; Connectors</strong> and choose
			<strong>Add custom connector</strong>.
		</li>
		<li>
			Name it <code>Brainz</code>, paste <code>{MCP_URL}</code> as the URL, and click
			<strong>Continue</strong>. If Claude asks under <strong>Authentication</strong>, pick
			<strong>Sign in now</strong>, then click <strong>Add</strong>.
		</li>
		<li>
			Click <strong>Connect</strong>. Claude opens brainz.brownmatter.ai: sign in with a magic link
			or GitHub if you aren't signed in already.
		</li>
		<li>
			The consent screen names the client and what it is granted. Tick the vaults it may use (or
			<strong>All my vaults</strong>) and click <strong>Allow access</strong>. You're returned to Claude,
			connected.
		</li>
	</ol>
	<p>
		Brainz is also listed in the Claude connector directory: search for it under
		<strong>Customize &rsaquo; Connectors</strong> instead of adding the URL by hand. For skills and
		commands on top of the tools, install the plugin below.
	</p>
	<p>In Claude Code, add the server without a header and sign in from the <code>/mcp</code> menu:</p>
	<pre><code>{claudeCodeOauth}</code></pre>
	<p>
		Your browser opens the same sign-in and consent screen, and the token is stored by Claude Code.
		(Prefer a vault API key? See <a href="#hosted">Hosted</a> below.)
	</p>

	<h3 id="cowork">Use Brainz in Claude Cowork</h3>
	<p>
		The Brainz plugin bundles the connector with two skills and three commands, so Claude pulls a
		briefing before it works, records decisions back, and works your task pile. It works in Cowork,
		in chat on claude.ai and the desktop app, and in Claude Code. It contains only instructions and
		the server URL: nothing runs on your computer.
	</p>
	<ol>
		<li>
			In Claude, open <strong>Customize &rsaquo; Plugins</strong>, choose
			<strong>Add &rsaquo; Add marketplace &rsaquo; Add from a repository</strong>, enter
			<code>claridgicus/brainz</code> and click <strong>Sync</strong>.
		</li>
		<li>Add <strong>Brainz</strong> from that marketplace and open it.</li>
		<li>
			Under <strong>Connectors</strong>, choose <strong>Connect</strong>, then
			<strong>Continue</strong>. If Claude asks under <strong>Authentication</strong>, pick
			<strong>Sign in now</strong>, then click <strong>Add</strong>.
		</li>
		<li>
			Sign in to Brainz, tick the vaults Claude may use and click
			<strong>Allow access</strong>.
		</li>
		<li>
			Start a Cowork task and try <code>/brainz:context onboarding flow</code>,
			<code>/brainz:tasks</code> or <code>/brainz:decide</code>, or just ask about your product. In
			chat the commands aren't typed: Claude applies them when your request fits.
		</li>
	</ol>
	<p>
		No marketplace access? Zip the
		<a href="https://github.com/claridgicus/brainz/tree/main/integrations/claude/brainz"
			>plugin folder</a
		>
		from a clone of the repository and use <strong>Add &rsaquo; Upload plugin</strong> instead. On Team and Enterprise
		plans an Owner can make the plugin available to everyone. In Claude Code:
	</p>
	<pre><code>{claudePluginInstall}</code></pre>

	<h3 id="connect-chatgpt">Connect from ChatGPT</h3>
	<ol>
		<li>
			Open <strong>Settings &rsaquo; Apps &amp; Connectors</strong>. While Brainz isn't listed in
			the ChatGPT directory, turn on <strong>Developer mode</strong> under
			<strong>Advanced settings</strong> so you can add your own connector.
		</li>
		<li>
			Create a connector named <code>Brainz</code> with the URL <code>{MCP_URL}</code> and
			authentication set to <strong>OAuth</strong>.
		</li>
		<li>
			Click <strong>Connect</strong>, sign in to Brainz, tick the vaults ChatGPT may use on the
			consent screen and click <strong>Allow access</strong>.
		</li>
		<li>Start a new chat, turn Brainz on for it, and ask about your vault.</li>
	</ol>

	<h3 id="connect-scope">What a connection can do</h3>
	<ul>
		<li>
			<strong>One connection, the vaults you tick.</strong> The client reaches only the vaults you
			tick on the consent screen, or every vault you belong to if you choose
			<strong>All my vaults, including ones I create or join later</strong>. With more than one
			vault, every tool takes a <code>vault</code> argument (a slug or id) and
			<code>list_vaults</code> lists them. To change the set, connect again.
		</li>
		<li>
			<strong>It can create vaults for you.</strong> Ask for a new vault and the client calls
			<code>create_vault</code> (a name, optionally a slug). The vault is yours, and it joins this
			connection: a one-vault connection becomes a two-vault one, so its tools start taking a
			<code>vault</code> argument and <code>list_vaults</code> appears. Some clients pick up the
			new tool list only after you reconnect or start a new chat. An account can own up to 20
			vaults and create up to 10 an hour.
		</li>
		<li>
			<strong>Your role decides the tools, on every call.</strong> Owners and editors get
			every vault tool in <a href="#tools">the table below</a> except
			<code>session_hook</code>. Viewers get six read tools (<code>search_concepts</code>,
			<code>get_concept</code>, <code>get_related</code>, <code>get_context</code>,
			<code>list_concepts</code>, <code>vault_stats</code>), so a viewer's connection is
			read-only for that vault. Everyone also gets <code>create_vault</code>. If an owner changes your role or removes you from the vault,
			the connection follows straight away.
		</li>
		<li>
			<strong>Reads and writes are labelled.</strong> Read tools change nothing. Tools that can
			overwrite or delete are marked destructive, so the client asks before running them.
		</li>
		<li>
			<strong>Brainz sees tool calls, not your chat.</strong> It receives each tool call's arguments,
			never the conversation, and it can't read your repository or files.
		</li>
	</ul>

	<h3 id="disconnect">Disconnect</h3>
	<p>
		Remove the Brainz connector in Claude or ChatGPT (in Claude Code, <code>claude mcp remove
		brainz</code>). The client discards its tokens; access tokens expire within an hour and unused
		refresh tokens after 30 days. Removing a member from a vault cuts off every connection they
		made to it.
	</p>

	<h2 id="hosted">Hosted: remote MCP in two minutes</h2>
	<ol>
		<li><a href={SIGNUP_URL}>Sign up</a> — it's free — and create a vault.</li>
		<li>
			In the vault's settings, create an API key. Keys look like <code>bz_&hellip;</code>, are
			scoped to that one vault, and are shown exactly once — store it like a secret.
		</li>
		<li>Add the server to your MCP client. In a project's <code>.mcp.json</code>:</li>
	</ol>
	<pre><code>{remoteMcpSnippet}</code></pre>
	<p>Or with the Claude Code CLI:</p>
	<pre><code>{claudeMcpAdd}</code></pre>
	<p>
		That's the whole integration. Your orchestrator can now call <code>vault_stats</code> to orient
		itself, <code>search_concepts</code> to explore, and <code>get_context</code> to brief
		subagents. Clients that support MCP discovery can also find the server themselves via
		<code>/.well-known/mcp.json</code> (registry name <code>ai.brownmatter/brainz</code>).
	</p>

	<h3 id="agent-signup">Agent-driven signup: human in the loop, not in the way</h3>
	<p>
		An orchestrator doesn't need a pre-made account. Point it at <code>{AGENT_MCP_URL}</code>
		<em>without</em> an <code>Authorization</code> header and it gets a public MCP server exposing
		two tools — <code>signup</code> and <code>sign_in</code> (the vault tools stay behind
		authentication). The key it gets works on <code>{MCP_URL}</code> too. <code>{MCP_URL}</code>
		itself never hands out keys: there, clients such as Claude and ChatGPT sign in with OAuth
		(<a href="#connect">Connect from Claude or ChatGPT</a>).
	</p>
	<pre><code>{agentSignupSnippet}</code></pre>
	<p>
		The <code>apiKey</code> works immediately — the agent reconnects to the same endpoint with
		<code>Authorization: Bearer bz_…</code> and can start seeding the vault right away. The
		workspace is <strong>provisional</strong>: it expires in <strong>7 days</strong> unless a human
		claims it. To keep it, the agent calls the <code>claim</code> tool with its human's email — the
		approval link is <strong>emailed to the human and never returned to the agent</strong>, so an
		agent can never see, open, or leak it. Passing <code>email</code> to <code>signup</code> fires
		the same claim request in one call. Returning humans use the <code>sign_in</code> tool instead:
		a one-time magic sign-in link lands in their inbox — no password to choose, ever (Brainz is
		<strong>passwordless</strong>). Signups are rate-limited to 5 per hour per IP.
	</p>

	<h3 id="teams">Bring your team</h3>
	<p>
		A vault isn't a solo brain. From the vault's settings, owners invite teammates by email — each
		invite is a <strong>single-use link</strong> that expires in <strong>14 days</strong> — and
		assign a role: <code>owner</code> (everything, including keys, members, and invites),
		<code>editor</code> (read and write concepts and tasks), or <code>viewer</code> (read-only).
		Roles are enforced on every REST route and MCP call, so a colleague in the dashboard and an
		agent holding an API key play by the same rules. Humans and agents share one brain.
	</p>

	<h3 id="service-keys">Provision vaults from your backend</h3>
	<p>
		Running a platform with one vault per customer? Create a <strong>service key</strong>
		(<code>bzs_…</code>) under <a href="{APP_URL}/account">Account settings</a>.
		Pick its scopes (<code>vaults:create</code>, <code>keys:mint</code>,
		<code>vaults:read-meta</code>) and its vault prefix, such as <code>acme-store-*</code>. The prefix is
		required: it reserves those slugs for the key's vaults, so your own vaults can't use them and
		no two active keys may overlap. Your backend then provisions without anyone signing in:
	</p>
	<pre><code>{serviceCurl}</code></pre>
	<p>
		The second call returns a <code>bz_</code> key for that one vault, shown once. Hand it to the
		tenant's agent: a <code>viewer</code> key can only read, an <code>editor</code> key reads and
		writes, and neither can reach any other vault. The service key itself can <strong>never read
		vault content</strong>. It only lists, creates and archives vaults made with service keys
		(<code>GET /api/service/vaults</code>, <code>POST|DELETE …/archive</code>) and mints or revokes
		their keys. Your personal vaults are out of its reach. Every call is rate-limited and logged in
		the key's Activity view, and revoking the service key stops it at once. The vault keys it
		minted keep working unless you tick the box to revoke them too, and a replacement service key
		with the same prefix can revoke them later. To change a secret, <strong>rotate</strong> the key:
		you get a new secret and the previous one works for 24 more hours.
	</p>

	<h2 id="onboard">Onboard your product</h2>
	<p>
		A fresh vault is an empty brain. The <code>onboard</code> tool fixes that without you writing a
		single note: your orchestrator calls <code>onboard</code> with
		<code>&lbrace;"action": "start"&rbrace;</code> and receives a playbook — fan subagents out over
		the codebase, distill what they find into the product ontology, and write it back with
		<code>upsert_concept</code>.
	</p>
	<p>
		The ontology is fourteen concept types, and five of them carry the structure: <code>domain</code>
		(high-level product areas — the top of the graph), <code>feature</code> (concrete capabilities,
		<code>part_of</code> a domain), <code>story</code> (user stories, <code>realized_by</code> the
		features that deliver them), <code>spec</code> (the rules that <code>govern</code> features and
		stories), and <code>workflow</code> (multi-step journeys across features) — plus <code>task</code>
		(a unit of work not yet in the codebase, claimed off a real-time Kanban board via
		<code>take_task</code>), <code>iteration</code> and <code>milestone</code> (a sprint and a
		dated deliverable that tasks are <code>part_of</code>, which <code>burndown</code> reports on),
		<code>epic</code> (an overarching body of work that features and tasks are <code>part_of</code>;
		the board can group by epic)
		and the classics: <code>concept</code>, <code>decision</code>,
		<code>constraint</code>, <code>pattern</code>, <code>glossary</code>. Every concept can carry
		<code>code_areas</code> — rough paths or globs
		pointing at where that knowledge lives in the codebase — so a subagent briefed by
		<code>get_context</code> learns the rules <em>and</em> where to apply them.
	</p>
	<p>
		Onboarding is a loop, not a one-shot: the agent indexes an area of the codebase, calls
		<code>onboard</code> with <code>&lbrace;"action": "status", "areaList"&rbrace;</code> to see
		which areas are covered and which aren't, and keeps going until coverage is broad — expect
		hundreds of concepts on a real codebase, not dozens. <code>&lbrace;"action": "complete",
		"summary", "areaList"&rbrace;</code> is coverage-gated: it rejects if too many areas are still
		uncovered. Until it succeeds, <code>search_concepts</code> and <code>get_context</code>
		responses carry a one-line reminder — a nudge, never a wall. Local vaults get the same flow via
		<code>brainz onboard</code>.
	</p>

	<h2 id="local">Local-first: a vault is just a folder</h2>
	<p>
		The open-source CLI runs the same engine against a directory of markdown. Notes are plain files
		with YAML frontmatter; the search index is derived SQLite in <code>.brainz/</code> — gitignored,
		safe to delete, rebuilt from your files.
	</p>
	<pre><code>{localInit}</code></pre>
	<p>Serve the vault to your agents over stdio MCP:</p>
	<pre><code>{localMcpSnippet}</code></pre>
	<p>
		(Running the <code>brainz-mcp</code> binary directly? It can take the vault directory from the
		<code>BRAINZ_VAULT</code> environment variable instead of a flag.)
		Search is hybrid (full-text + embeddings, fused by reciprocal rank); if an embedding provider
		isn't configured or available, it degrades gracefully to keyword-only.
	</p>

	<h2 id="tools">The MCP tools</h2>
	<p>
		These names and descriptions are the exact text your orchestrator sees — read from the tool
		registry that both the hosted and local servers register from, so they never drift.
	</p>
	<div class="table-wrap">
		<table>
			<thead>
				<tr>
					<th>Tool</th>
					<th>Description</th>
				</tr>
			</thead>
			<tbody>
				{#each data.tools as tool (tool.name)}
					<tr>
						<td>
							<code>{tool.name}</code>
							<div class="tool-title">{tool.title}</div>
						</td>
						<td>{tool.description}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
	<p>
		One convention worth knowing: <code>get_context</code> responds with two text blocks — first the
		assembled markdown briefing (paste it straight into a subagent prompt), then a single-line JSON
		footer <code>&lbrace; included, truncated, approxTokens &rbrace;</code>. Every other tool
		responds with one JSON text block — except the playbooks (<code>onboard</code> and
		<code>sync</code> with <code>&lbrace;"action": "start"&rbrace;</code>, and
		<code>session_hook</code>), which come back as one markdown block.
	</p>

	<h2 id="next">Where to go next</h2>
	<ul>
		<li>
			<a href={SIGNUP_URL}>Create a free vault</a> and point an orchestrator at it — the fastest way
			to feel the <code>get_context</code> loop.
		</li>
		<li>
			Or just tell your agent to set itself up: point it at
			<a href={SKILL_URL} rel="noopener">{SKILL_URL}</a> — one pasted prompt and it walks itself
			through signup, key configuration, claiming the workspace for you, and onboarding.
		</li>
		<li>
			<a href="#onboard">Onboard your product</a>: point your orchestrator at the vault and have it
			call the <code>onboard</code> tool — it maps your codebase into domains, features, stories,
			specs, and workflows, each anchored to the code that implements it.
		</li>
		<li>
			Tell your orchestrator (e.g. in <code>CLAUDE.md</code>) to call <code>get_context</code>
			before delegating, and <code>upsert_concept</code> when it learns something worth keeping.
		</li>
	</ul>
</div>

<style>
	.docs {
		padding-top: 56px;
		padding-bottom: 80px;
	}
	.docs-head h1 {
		font-size: clamp(56px, 9vw, 112px);
	}
	.lede {
		color: var(--text-dim);
		font-size: 17px;
		max-width: 68ch;
	}
	ol,
	ul {
		padding-left: 1.4em;
	}
	.tool-title {
		color: var(--text-dim);
		font: 500 11px/1.3 var(--font-mono);
		font-stretch: 85%;
		margin-top: 4px;
		white-space: nowrap;
	}
	td {
		color: var(--text-dim);
	}
	td code {
		color: var(--text);
	}
</style>
