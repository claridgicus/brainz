<script lang="ts">
	import Icon from "$lib/components/Icon.svelte";
	import type { Snippet } from "svelte";

	let {
		title,
		onclose,
		children,
	}: { title: string; onclose: () => void; children: Snippet } = $props();

	function onkeydown(ev: KeyboardEvent) {
		if (ev.key === "Escape") onclose();
	}
</script>

<svelte:window {onkeydown} />

<div
	class="backdrop"
	role="presentation"
	onclick={(ev) => {
		if (ev.target === ev.currentTarget) onclose();
	}}
>
	<div class="modal card" role="dialog" aria-modal="true" aria-label={title}>
		<div class="head">
			<h3>{title}</h3>
			<button type="button" class="btn btn-ghost btn-sm" onclick={onclose} aria-label="Close"><Icon name="close" /></button>
		</div>
		{@render children()}
	</div>
</div>

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		background: var(--scrim);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 100;
		padding: 20px;
	}
	.modal {
		width: 100%;
		max-width: 520px;
		max-height: 85vh;
		overflow-y: auto;
		background: var(--bg-popover);
		box-shadow: var(--shadow-pop);
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		margin-bottom: 12px;
	}
	.head h3 {
		margin: 0;
		font-size: 24px;
		font-stretch: var(--display-stretch);
	}
</style>
