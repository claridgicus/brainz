<script lang="ts">
	import { onMount } from "svelte";
	import { usePrefs } from "#lib/prefs.ts";

	type Pref = "system" | "light" | "dark";
	const ORDER: Pref[] = ["system", "light", "dark"];
	const LABEL: Record<Pref, string> = { system: "Auto", light: "Light", dark: "Dark" };

	// The theme is an account view preference (see #lib/prefs); the (app) layout
	// applies it to <html data-theme>, and the store mirrors it to localStorage
	// for app.html's pre-paint script.
	const prefs = usePrefs();
	let pref = $state<Pref>(prefs.get("theme") ?? "system");
	let hydrated = $state(false);

	onMount(() => {
		const unsubscribe = prefs.subscribe((p) => {
			pref = p.get("theme") ?? "system";
		});
		hydrated = true;
		return unsubscribe;
	});

	function cycle(): void {
		const next = ORDER[(ORDER.indexOf(pref) + 1) % ORDER.length]!;
		const root = document.documentElement;
		if (next === "system") {
			delete root.dataset["theme"];
			prefs.remove("theme");
		} else {
			root.dataset["theme"] = next;
			prefs.set("theme", next);
		}
		pref = next;
	}
</script>

<button
	type="button"
	class="theme"
	onclick={cycle}
	title="Theme: {LABEL[pref]} (click to change)"
	aria-label="Theme: {LABEL[pref]}. Change theme"
	data-testid="theme-toggle"
	data-hydrated={hydrated ? "true" : "false"}
	data-pref={pref}
>
	<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
		{#if pref === "dark"}
			<path d="M13.5 9.6A5.6 5.6 0 0 1 6.4 2.5a5.6 5.6 0 1 0 7.1 7.1Z" fill="currentColor" />
		{:else if pref === "light"}
			<circle cx="8" cy="8" r="3" fill="currentColor" />
			<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
				<path d="M8 1v1.6M8 13.4V15M1 8h1.6M13.4 8H15M3 3l1.1 1.1M11.9 11.9 13 13M3 13l1.1-1.1M11.9 4.1 13 3" />
			</g>
		{:else}
			<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.5" />
			<path d="M8 2a6 6 0 0 1 0 12Z" fill="currentColor" />
		{/if}
	</svg>
	<span>{LABEL[pref]}</span>
</button>

<style>
	.theme {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: inherit;
		background: transparent;
		border: 1px solid transparent;
		border-radius: var(--radius);
		padding: 7px 8px;
		cursor: pointer;
	}
	.theme:hover {
		background: rgb(17 17 17 / 0.1);
	}
</style>
