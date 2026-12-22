<script lang="ts">
	// The app's burndown chart over a real vault's fetched burndown (the demos
	// film's read-only snapshot: main.ts `view=burndown&snapshot=…&scope=…`), so
	// the film shows the vault's real history rather than a fresh local copy's.
	import type { BurndownResultWire } from "@brainz/contracts";
	import BurndownChart from "#lib/components/BurndownChart.svelte";

	let { result }: { result: BurndownResultWire } = $props();
</script>

<main class="burndown-bench" data-testid="bench-burndown">
	<section>
		<h2>
			{result.scope.title}
			{#if result.scope.startDate || result.scope.endDate}
				<span class="dates">{result.scope.startDate ?? "…"} → {result.scope.endDate ?? "…"}</span>
			{/if}
		</h2>
		<BurndownChart {result} />
	</section>
</main>

<style>
	.burndown-bench {
		min-height: 100vh;
		box-sizing: border-box;
		padding: 64px;
		background: var(--bg);
		color: var(--text);
		display: grid;
		place-items: center;
	}
	section {
		width: 100%;
		max-width: 1500px;
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: 2px;
		padding: 28px 32px;
	}
	h2 {
		font-family: var(--font-display, inherit);
		text-transform: uppercase;
		font-stretch: 75%;
		font-weight: 800;
		font-size: 30px;
		margin: 0 0 18px;
	}
	.dates {
		font-family: var(--font-mono, monospace);
		font-weight: 400;
		font-size: 16px;
		opacity: 0.7;
		margin-left: 12px;
		text-transform: none;
	}
</style>
