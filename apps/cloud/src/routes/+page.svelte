<script lang="ts">
	// Minimal splash for signed-out visitors (signed-in users are redirected
	// to /dashboard by +page.server.ts). The full pitch lives at brownmatter.ai.
	import Mark from "$lib/components/Mark.svelte";
	import LegalLinks from "$lib/components/LegalLinks.svelte";
</script>

<svelte:head>
	<title>Brainz — a shared brain for your agent fleet</title>
	<meta name="description" content="Free hosted knowledge graphs for AI agent fleets. Sign up, create a vault, point any orchestrator at one MCP URL." />
</svelte:head>

<main>
	<section class="hero">
		<div class="hero-inner">
			<div class="mark" aria-hidden="true"><Mark size={72} /></div>
			<h1>Brainz</h1>
			<p class="tagline">Give your agent fleet a shared brain. Free hosted knowledge graphs, one MCP URL away.</p>
			<div class="cta">
				<a href="/signup" class="btn btn-ink">Sign up</a>
				<a href="/login" class="btn btn-line">Sign in</a>
			</div>
			<p class="agent-link">
				Or <a href="/skill">let your agent set it up &rarr;</a>
			</p>
			<p class="pitch-link">
				New here? <a href="https://brownmatter.ai" rel="noopener">Read the pitch at brownmatter.ai</a>
			</p>
		</div>
	</section>

	<section class="mcp" aria-label="MCP endpoint">
		<p class="mcp-label">
			Agents set Brainz up themselves. Tell yours:
		</p>
		<pre><code>Set up Brainz by following https://brainz.brownmatter.ai/skill.md</code></pre>
		<p class="mcp-label">
			Or connect it to the sign-up endpoint. It calls <code>signup</code>, reconnects with its own
			key, and asks for your email so you can claim the workspace:
		</p>
		<pre><code>claude mcp add --transport http brainz https://brainz.brownmatter.ai/mcp/agent</code></pre>
		<p class="mcp-note muted">
			Already have a key? Use <code>https://brainz.brownmatter.ai/mcp</code> with
			<code>--header "Authorization: Bearer bz_..."</code>. The Claude and ChatGPT apps connect to
			<code>/mcp</code> and sign in with OAuth. Discovery:
			<a href="/.well-known/mcp.json"><code>/.well-known/mcp.json</code></a>. Full wiring in the
			<a href="https://brownmatter.ai/docs" rel="noopener">docs</a>.
		</p>
	</section>
	<LegalLinks class="splash-legal" />
</main>

<style>
	main {
		min-height: 100vh;
		display: flex;
		flex-direction: column;
		align-items: stretch;
	}
	/* The pink field: the brand joke at full volume, ink on pink only. */
	.hero {
		background: var(--shell);
		color: var(--shell-ink);
		--focus-ring: var(--shell-ink);
		padding: 56px 16px 48px;
	}
	.hero-inner {
		max-width: 880px;
		margin: 0 auto;
	}
	.mark {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 96px;
		height: 96px;
		background: #111111;
		border-radius: 2px;
		margin-bottom: 22px;
	}
	h1 {
		font-size: clamp(88px, 18vw, 168px);
		font-stretch: 68%;
		font-weight: 850;
		line-height: 0.82;
		margin-bottom: 18px;
	}
	.tagline {
		font-size: 20px;
		line-height: 1.4;
		max-width: 34ch;
		margin-bottom: 28px;
	}
	.cta {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
		margin-bottom: 20px;
	}
	.btn-ink {
		background: #111111;
		border-color: #111111;
		color: var(--shell);
	}
	.btn-ink:hover {
		background: #2b2b29;
		border-color: #2b2b29;
	}
	.btn-line {
		border-color: var(--shell-ink);
		color: var(--shell-ink);
	}
	.btn-line:hover {
		background: rgb(17 17 17 / 0.1);
		border-color: var(--shell-ink);
	}
	.hero a:not(.btn) {
		color: var(--shell-ink);
		text-decoration: underline;
	}
	.agent-link,
	.pitch-link {
		font-size: 14px;
		margin-bottom: 4px;
		color: var(--shell-dim);
	}
	.mcp {
		width: 100%;
		max-width: 880px;
		margin: 0 auto;
		padding: 40px 16px 0;
	}
	.mcp-label {
		font-size: 13.5px;
		color: var(--text-dim);
		margin-bottom: 10px;
	}
	.mcp pre {
		background: #111111;
		color: #f1f0ec;
		border: 1px solid var(--border);
		padding: 16px 18px;
	}
	.mcp pre code {
		color: inherit;
	}
	:global(.splash-legal) {
		margin: 36px auto 32px;
	}
	.mcp-note {
		font-size: 13px;
		margin-top: 10px;
		max-width: 70ch;
	}
</style>
