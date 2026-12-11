<script lang="ts">
	import GraphMotif from "$lib/components/GraphMotif.svelte";
	import Seo from "$lib/components/Seo.svelte";
	import { AGENT_MCP_URL, APP_URL, GITHUB_URL, MCP_URL, SIGNUP_URL, SITE_URL } from "$lib/links";

	const title = "Brownmatter — Brainz gives your agent fleet a shared brain";
	const description =
		"Brownmatter makes Brainz: a free product-knowledge graph for AI agent orchestration. Orchestrators query it over MCP; get_context returns a token-budgeted markdown briefing for every coding subagent.";

	// No sameAs to GITHUB_URL until the repository is public (it 404s today).
	const schema = [
		{
			"@type": "SoftwareApplication",
			"@id": `${SITE_URL}/#brainz`,
			name: "Brainz",
			applicationCategory: "DeveloperApplication",
			operatingSystem: "Web",
			url: APP_URL,
			image: `${SITE_URL}/og.png`,
			publisher: { "@id": `${SITE_URL}/#organization` },
			mainEntityOfPage: { "@id": `${SITE_URL}/#webpage` },
			description:
				"A product-knowledge graph for AI agent orchestration, queried over MCP. Hosted free at brainz.brownmatter.ai or local-first via the open source CLI.",
			offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
		},
	];

	const mcpSnippet = `{
  "mcpServers": {
    "brainz": {
      "type": "http",
      "url": "${MCP_URL}",
      "headers": { "Authorization": "Bearer bz_..." }
    }
  }
}`;

	const noteSnippet = `---
title: Lead Scoring
type: feature
tags: [crm, ranking]
code_areas: [src/scoring/**]
relations:
  depends_on: [contact-model]
  governed_by: [rate-limits]
---

Scores leads 0-100. Recomputed on every
[[contact-model]] change; see [[scoring-decision]].`;

	const signupSnippet = `# connect to ${AGENT_MCP_URL} with NO auth header → two public tools
→ tools/call signup { "vaultName": "Acme brain" }
← { "apiKey": "bz_…", "vaultSlug": "acme-brain",
    "expiresAt": "…", "claimEmailSent": false }
# no URL of any kind in the response — approval links only ever go to the human's inbox`;
</script>

<Seo {title} {description} path="/" {schema} />

<!-- ============================================================ hero -->
<section class="hero">
	<div class="container hero-grid">
		<div class="hero-copy">
			<h1>Give your agent fleet <span class="keep">a shared brain</span></h1>
			<p class="sub">
				A product-knowledge graph built for agent orchestration. Before your orchestrator delegates,
				one <code>get_context</code> call over MCP returns a token-budgeted briefing for the
				subagent's prompt, and the orchestrator's context stays clean.
			</p>
			<div class="cta-row">
				<a class="btn btn-primary btn-lg" href={SIGNUP_URL}>Start free</a>
				<a class="btn btn-lg" href="/docs">Read the docs</a>
			</div>
			<p class="hero-note">
				Brainz is a Brownmatter product — hosted at <code>brainz.brownmatter.ai</code>, or run it
				locally from a folder of markdown.
			</p>
		</div>
		<div class="hero-visual" aria-hidden="false">
			<div class="specimen">
				<div class="specimen-bar"><span>brainz.brownmatter.ai</span><span>/ billing</span></div>
				<GraphMotif />
			</div>
		</div>
	</div>
</section>

<!-- ============================================================ features -->
<section class="section" id="features">
	<div class="container">
		<h2 class="section-title">A knowledge base agents can actually use</h2>
		<p class="section-lede">
			Not a wiki that goes stale in a drawer — a queryable graph whose primary consumer is an
			orchestrator agent, with humans as welcome guests.
		</p>

		<div class="feature-grid">
			<div class="card feature">
				<h3>Concepts, linked into a graph</h3>
				<p>
					Every concept is a markdown note — feature, decision, constraint, pattern, or glossary
					term. Inline <code>[[wiki-links]]</code> and typed relations like
					<code>depends_on</code>, <code>part_of</code>, and <code>constrains</code> wire notes
					into a directed graph, so context assembly follows the structure of your product instead
					of guessing from keywords. And <code>code_areas</code> anchor each concept to the code it
					describes — a briefed agent learns the rules <em>and</em> where to apply them.
				</p>
				<pre><code>{noteSnippet}</code></pre>
			</div>

			<div class="card feature">
				<h3>Remote MCP in one snippet</h3>
				<p>
					Point any MCP client at your hosted vault — Claude Code, or anything that speaks
					streamable HTTP. Create an API key in the dashboard, add one entry to
					<code>.mcp.json</code>, and every vault tool is live — from
					<code>search_concepts</code> to <code>take_task</code>.
				</p>
				<pre><code>{mcpSnippet}</code></pre>
			</div>

			<div class="card feature">
				<h3>Hybrid search, graceful fallback</h3>
				<p>
					<code>search_concepts</code> fuses full-text search with embedding similarity via
					reciprocal-rank fusion; <code>get_context</code> then expands through the graph to pull in
					the neighbors that matter. If embeddings are unavailable — offline, no key, no model —
					search degrades to keyword-only. Nothing crashes, ever.
				</p>
			</div>

			<div class="card feature">
				<h3>Local-first &amp; open source</h3>
				<p>
					The same brain runs from a folder of markdown on your machine: <code>npx brainz init</code>,
					edit notes in any editor, and serve them to your agents over stdio MCP with the CLI. The
					index is derived SQLite, rebuilt from your files — your knowledge stays plain markdown,
					in git, forever portable.
				</p>
			</div>

			<div class="card feature">
				<h3>Give your fleet a work queue</h3>
				<p>
					Tasks are concepts too. <code>create_task</code> turns a finding into first-class work —
					wired to its domain, the specs that govern it, and the code areas where it lands. One
					<code>take_task</code> call claims the next open task atomically <em>and</em> returns it
					with an auto-assembled briefing, so the agent that picks up the work starts already
					briefed. You watch it happen on a real-time Kanban board: Open, Taken, Done.
				</p>
			</div>

			<div class="card feature">
				<h3>Share one brain across humans and agents</h3>
				<p>
					Invite teammates by email — single-use links, <code>owner</code> / <code>editor</code> /
					<code>viewer</code> roles, enforced on every REST route and MCP call. Your colleagues
					browse the same graph in the dashboard that your agents query over MCP. One vault, one
					source of truth, everyone briefed from it.
				</p>
			</div>

			<div class="card feature wide">
				<h3>No signup form required — your agent does it</h3>
				<p>
					An orchestrator can provision its own brain: hit <code>{AGENT_MCP_URL}</code> with no
					credentials and the endpoint exposes two public tools — <code>signup</code> and
					<code>sign_in</code>. One <code>signup</code> call creates a provisional workspace: a
					first vault and an API key that works immediately, no email required. The response
					contains no URL of any kind — that's the security story. The workspace expires in 7 days
					unless claimed: the <code>claim</code> tool emails your human an approval link the agent
					never sees. No passwords anywhere — Brainz is passwordless. Or skip the wiring entirely:
					tell your agent to read <a href="/docs#agent-signup">the setup flow</a> and it does the
					rest.
				</p>
				<pre><code>{signupSnippet}</code></pre>
			</div>
		</div>
	</div>
</section>

<!-- ============================================================ how it works -->
<section class="section how" id="how-it-works">
	<div class="container">
		<h2 class="section-title">Three steps to briefed subagents</h2>
		<div class="steps">
			<div class="step">
				<h3><span class="step-n">1</span>Capture concepts</h3>
				<p>
					Point your agent at an existing codebase: the <code>onboard</code> tool hands it a
					playbook for distilling your product into the graph. Then let agents keep capturing
					knowledge as they work with <code>upsert_concept</code>. No account yet? Your agent can
					<a href="/docs#agent-signup">sign itself up</a> first.
				</p>
			</div>
			<div class="step">
				<h3><span class="step-n">2</span>Wire the MCP</h3>
				<p>
					One entry in <code>.mcp.json</code>: hosted over HTTP with an API key, or local over
					stdio. Your orchestrator sees the full toolset — search, traversal, writes, a work
					queue, and the flagship, <code>get_context</code>.
				</p>
			</div>
			<div class="step">
				<h3><span class="step-n">3</span>Brief every subagent</h3>
				<p>
					Before delegating, the orchestrator calls <code>get_context</code> and injects the
					returned markdown bundle into the subagent's prompt. Curated product knowledge in;
					context pollution out.
				</p>
			</div>
		</div>
	</div>
</section>

<!-- ============================================================ free -->
<section class="section free" id="free">
	<div class="container free-inner">
		<h2 class="section-title">Free. Actually free.</h2>
		<p class="free-copy">
			Hosted vaults at <code>brainz.brownmatter.ai</code> are free for everyone — no tiers, no trial
			clock, no credit card, no seat limits. And because the engine is open source and every concept
			is plain markdown, you're never locked in: the same vault runs from a folder on your laptop.
		</p>
		<div class="cta-row center">
			<a class="btn btn-primary btn-lg" href={SIGNUP_URL}>Create your vault</a>
			<a class="btn btn-lg" href="/docs">Get started locally</a>
		</div>
	</div>
</section>

<style>
	/* ---------- hero: the pink field ---------- */
	.hero {
		overflow-x: clip;
		background: var(--shell);
		color: var(--shell-ink);
		--text: var(--shell-ink);
		--text-dim: var(--shell-dim);
		--rule: var(--shell-ink);
		--accent: var(--shell-ink);
	}
	.hero-grid {
		display: grid;
		grid-template-columns: minmax(0, 7fr) minmax(0, 5fr);
		align-items: start;
		gap: 48px 64px;
		padding-top: 64px;
		padding-bottom: 80px;
	}
	h1 {
		font-size: clamp(56px, 7.2vw, 104px);
		font-stretch: 62%;
		font-weight: 850;
		line-height: 0.84;
		margin-bottom: 28px;
		color: var(--shell-ink);
	}
	/* Desktop keeps the last line whole (no orphaned "A"); phones may wrap it. */
	@media (min-width: 641px) {
		.keep {
			white-space: nowrap;
		}
	}
	.sub {
		color: var(--shell-ink);
		font-size: 18px;
		line-height: 1.55;
		max-width: 56ch;
	}
	.sub code {
		background: rgb(17 17 17 / 0.12);
		color: var(--shell-ink);
	}
	.cta-row {
		display: flex;
		gap: 10px;
		flex-wrap: wrap;
		margin-top: 30px;
	}
	.cta-row.center {
		justify-content: center;
	}
	.hero .btn-primary {
		background: var(--ink);
		border-color: var(--ink);
		color: var(--shell);
	}
	.hero .btn:not(.btn-primary):hover {
		background: rgb(17 17 17 / 0.1);
	}
	.hero-note {
		margin-top: 20px;
		color: var(--shell-dim);
		font-size: 14px;
	}
	.hero-note code {
		background: rgb(17 17 17 / 0.12);
	}
	/* Desktop: the product panel runs from the headline's top to the hero's
	   foot and bleeds off the right edge of the page. */
	.hero-visual {
		min-width: 0;
		align-self: stretch;
		display: flex;
		margin-right: calc(min(0px, (1200px - 100vw) / 2) - 16px);
		margin-bottom: -80px;
	}
	.hero-visual .specimen {
		flex: 1;
		display: flex;
		flex-direction: column;
		border-radius: 2px 0 0 0;
	}
	.specimen :global(svg) {
		flex: 1;
		height: 100%;
		min-height: 420px;
	}
	/* The product specimen: the live graph on an ink panel in both themes. */
	.specimen {
		background: #111111;
		border-radius: 2px;
		overflow: hidden;
		--edge: #4a4945;
		--bg: #111111;
		--text: #f1f0ec;
		--text-dim: #a6a39c;
		--ink: #f1f0ec;
		--accent: #f27aa3;
		--live-node: #b5d94a;
		background-image:
			linear-gradient(#1b1b1a 1px, transparent 1px),
			linear-gradient(90deg, #1b1b1a 1px, transparent 1px);
		background-size: 32px 32px;
	}
	.specimen-bar {
		display: flex;
		gap: 6px;
		padding: 10px 14px;
		border-bottom: 1px solid #2b2a28;
		background: #111111;
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		color: #a6a39c;
	}
	.specimen-bar span:first-child {
		color: #f1f0ec;
	}

	/* ---------- features: a tray of specimens ---------- */
	.feature-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0;
		border-top: 1px solid var(--border);
		border-left: 1px solid var(--border);
	}
	.feature {
		border: none;
		border-right: 1px solid var(--border);
		border-bottom: 1px solid var(--border);
		border-radius: 0;
		padding: 32px 30px;
		min-width: 0;
	}
	.feature h3 {
		font-size: 30px;
		margin-bottom: 14px;
	}
	.feature p {
		color: var(--text-dim);
		font-size: 15.5px;
	}
	.feature p code {
		color: var(--text);
	}
	.feature pre {
		margin-top: 18px;
		margin-bottom: 0;
	}
	.feature.wide {
		grid-column: 1 / -1;
	}

	/* ---------- how it works: a real sequence, so it is numbered ---------- */
	.steps {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 0;
		margin-top: 12px;
		border-top: 1px solid var(--rule);
	}
	.step {
		padding: 32px 28px 32px 0;
		display: flex;
		flex-direction: column;
	}
	.step + .step {
		padding-left: 28px;
		border-left: 1px solid var(--border);
	}
	.step h3 {
		font-size: 30px;
	}
	.step p {
		color: var(--text-dim);
		font-size: 15.5px;
		margin-bottom: 0;
	}
	.step p code {
		color: var(--text);
	}
	.step h3 {
		display: flex;
		align-items: baseline;
		gap: 12px;
	}
	.step-n {
		font-size: 1.6em;
		color: var(--accent);
		line-height: 0.8;
	}

	/* ---------- free: the ink band ---------- */
	.free {
		background: #111111;
		border-top: none;
		--text: #f1f0ec;
		--text-dim: #a6a39c;
		--rule: #f1f0ec;
		--bg-tile: #242422;
		--accent: #f27aa3;
	}
	.free-inner {
		text-align: center;
		max-width: 860px;
	}
	.free :global(.section-title) {
		color: #f1f0ec;
		font-size: clamp(52px, 9vw, 120px);
	}
	.free-copy {
		color: #d6d4ce;
		font-size: 18px;
		margin: 0 auto 36px;
		max-width: 60ch;
	}
	.free-copy code {
		color: #f1f0ec;
		background: #242422;
	}
	.free :global(.btn) {
		border-color: #f1f0ec;
		color: #f1f0ec;
	}
	.free :global(.btn:hover) {
		background: #242422;
		color: #f1f0ec;
	}
	.free :global(.btn-primary) {
		background: var(--shell);
		border-color: var(--shell);
		color: #111111;
	}
	.free :global(.btn-primary:hover) {
		background: #ee6a96;
		border-color: #ee6a96;
		color: #111111;
	}

	/* ---------- responsive ---------- */
	@media (max-width: 900px) {
		.hero-grid {
			grid-template-columns: 1fr;
			padding-top: 48px;
			padding-bottom: 56px;
			gap: 40px;
		}
		.hero-visual {
			margin: 0;
		}
		.hero-visual .specimen {
			border-radius: 2px;
		}
		.specimen :global(svg) {
			min-height: 0;
		}
		.feature-grid {
			grid-template-columns: 1fr;
		}
		.steps {
			grid-template-columns: 1fr;
		}
		.step,
		.step + .step {
			padding: 24px 0;
			border-left: none;
			border-bottom: 1px solid var(--border);
		}
	}
</style>
