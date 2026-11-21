<script lang="ts">
	/** The app's few interface icons, drawn on a 16px grid in one 1.5px stroke. */
	type Name = "close" | "arrow-right" | "arrow-left" | "chevron-down" | "chevron-right";
	let { name, size = 14 }: { name: Name; size?: number } = $props();
</script>

<svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
	{#if name === "close"}
		<path d="M4 4l8 8M12 4l-8 8" />
	{:else if name === "arrow-right"}
		<path d="M3 8h10M9 4l4 4-4 4" />
	{:else if name === "arrow-left"}
		<path d="M13 8H3M7 4L3 8l4 4" />
	{:else if name === "chevron-down"}
		<path d="M4 6l4 4 4-4" />
	{:else}
		<path d="M6 4l4 4-4 4" />
	{/if}
</svg>

<style>
	svg {
		display: inline-block;
		flex: none;
		vertical-align: -0.15em;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: square;
		stroke-linejoin: miter;
	}
</style>
