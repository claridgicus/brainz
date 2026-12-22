<script lang="ts">
	import "../app.css";
	import Nav from "#lib/components/Nav.svelte";
	import Footer from "#lib/components/Footer.svelte";
	import { afterNavigate } from "$app/navigation";
	import { page } from "$app/state";
	import { pingPageView } from "#lib/page-view-ping.ts";

	let { children } = $props();

	// Count page changes inside the site first-party (SPEC-CLOUD "Page-view counting").
	afterNavigate((nav) => pingPageView(nav, page.status));
</script>

<Nav />
<main>
	{@render children()}
</main>
<Footer />

<style>
	main {
		min-height: 60vh;
	}
</style>
