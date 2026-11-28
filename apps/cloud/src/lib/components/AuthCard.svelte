<script lang="ts">
	import type { Snippet } from "svelte";
	import Wordmark from "$lib/components/Wordmark.svelte";
	import LegalLinks from "$lib/components/LegalLinks.svelte";

	let { heading, children }: { heading: string; children: Snippet } = $props();
</script>

<div class="page">
	<header class="bar">
		<a href="/" class="home" aria-label="Brainz home"><Wordmark /></a>
	</header>
	<main>
		<div class="card auth-card">
			<h1>{heading}</h1>
			{@render children()}
		</div>
		<p class="consent muted">
			By continuing you agree to the
			<a href="https://brownmatter.ai/terms" rel="noopener">Terms of Service</a> and
			<a href="https://brownmatter.ai/privacy" rel="noopener">Privacy Policy</a>.
		</p>
		<LegalLinks />
	</main>
</div>

<style>
	.page {
		min-height: 100vh;
		display: flex;
		flex-direction: column;
	}
	.bar {
		display: flex;
		align-items: center;
		height: 52px;
		padding: 0 12px;
		background: var(--shell);
		color: var(--shell-ink);
		--focus-ring: var(--shell-ink);
	}
	.home {
		color: inherit;
	}
	.home:hover {
		text-decoration: none;
	}
	main {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 22px;
		padding: 40px 16px;
	}
	.auth-card {
		width: 100%;
		max-width: 400px;
		padding: 28px;
	}
	.consent {
		max-width: 400px;
		text-align: center;
		font-size: 12.5px;
	}
	h1 {
		font-size: 40px;
		margin-bottom: 22px;
	}
</style>
