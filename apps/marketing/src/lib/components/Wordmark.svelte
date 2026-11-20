<!--
	The marketing site is the company's home, so the wordmark reads Brownmatter
	(Brainz — the product — has its own zombie half-eaten-brain mark in the app,
	see apps/cloud/src/lib/components/Mark.svelte). The company logo mark is the
	pile-of-poo emoji, set beside a condensed-caps wordmark on the grey plate; the contrast
	is the point.
-->
<span class="wordmark">
	<span class="mark" aria-hidden="true">&#x1F4A9;</span>
	Brownmatter
</span>

<style>
	.wordmark {
		display: inline-flex;
		align-items: center;
		gap: 9px;
		font-family: var(--font-display);
		font-stretch: 78%;
		font-size: 22px;
		font-weight: 850;
		text-transform: uppercase;
		letter-spacing: 0.01em;
		color: var(--text);
	}
	.mark {
		font-size: 22px;
		line-height: 1;
	}
</style>
