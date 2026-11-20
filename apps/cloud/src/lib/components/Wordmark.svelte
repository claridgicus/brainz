<script lang="ts">
	import Mark from "./Mark.svelte";

	/** `tile` sets the mark on an ink specimen tile: required wherever the
	 *  wordmark sits on the pink shell bar, where a bare pink brain would vanish. */
	let { tile = true }: { tile?: boolean } = $props();
</script>

<!--
	The Brainz logo: the zombie half-eaten brain (Mark.svelte) on an ink tile,
	set beside the condensed-caps "BRAINZ". The 💩 stays Brownmatter's company
	mark over in apps/marketing.
-->
<span class="wordmark">
	<span class="mark" class:tile aria-hidden="true"><Mark size={tile ? 20 : 24} /></span>
	<span class="name">Brainz</span>
</span>

<style>
	.wordmark {
		display: inline-flex;
		align-items: center;
		gap: 9px;
		color: inherit;
	}
	.name {
		font-family: var(--font-display);
		font-stretch: 78%;
		font-weight: 850;
		font-size: 21px;
		line-height: 1;
		text-transform: uppercase;
		letter-spacing: 0.01em;
	}
	.mark {
		display: inline-flex;
	}
	.mark.tile {
		width: 30px;
		height: 30px;
		align-items: center;
		justify-content: center;
		background: #111111;
		border-radius: 2px;
	}
</style>
