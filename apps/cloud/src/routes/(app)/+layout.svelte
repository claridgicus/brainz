<script lang="ts">
	import { authClient } from "$lib/auth-client";
	import ThemeToggle from "$lib/components/ThemeToggle.svelte";
	import Wordmark from "$lib/components/Wordmark.svelte";

	let { data, children } = $props();
	let signingOut = $state(false);

	async function signOut() {
		signingOut = true;
		await authClient.signOut();
		window.location.href = "/";
	}
</script>

<div class="shell">
	<header>
		<a href="/dashboard" class="home" aria-label="Brainz dashboard"><Wordmark /></a>
		<div class="right">
			<a href="https://brownmatter.ai/support" class="support" rel="noopener">Support</a>
			<span class="who" title={data.user.email}>{data.user.email}</span>
			<ThemeToggle />
			<button type="button" class="out" onclick={signOut} disabled={signingOut}>Sign out</button>
		</div>
	</header>
	<div class="content">
		{@render children()}
	</div>
</div>

<style>
	.shell {
		display: flex;
		flex-direction: column;
		height: 100vh;
		height: 100dvh;
	}
	/* The pink field: the one loud surface in the app. Ink on pink only. */
	header {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding: 0 16px 0 12px;
		height: 52px;
		background: var(--shell);
		color: var(--shell-ink);
	}
	.home {
		color: inherit;
	}
	.home:hover {
		text-decoration: none;
	}
	.right {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
	}
	.support,
	.out {
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: inherit;
		padding: 7px 8px;
		border-radius: var(--radius);
		border: 1px solid transparent;
		background: transparent;
		cursor: pointer;
	}
	.support:hover,
	.out:hover:not(:disabled) {
		background: rgb(17 17 17 / 0.1);
		text-decoration: none;
	}
	.out {
		border-color: var(--shell-ink);
	}
	.out:disabled {
		opacity: 0.6;
		cursor: default;
	}
	.who {
		font: 500 11px/1 var(--font-mono);
		font-stretch: 85%;
		color: var(--shell-dim);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		padding: 0 6px;
	}
	.content {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
	}
	@media (max-width: 640px) {
		.who,
		.support {
			display: none;
		}
	}
</style>
