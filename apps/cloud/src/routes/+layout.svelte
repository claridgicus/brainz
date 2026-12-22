<script lang="ts">
	import "../app.css";
	import { afterNavigate } from "$app/navigation";
	import { page } from "$app/state";
	import { pingPageView } from "#lib/page-view-ping.ts";
	let { children } = $props();

	// Count page changes inside the app first-party (SPEC-CLOUD "Page-view counting").
	afterNavigate((nav) => pingPageView(nav, page.status));
</script>

{@render children()}
