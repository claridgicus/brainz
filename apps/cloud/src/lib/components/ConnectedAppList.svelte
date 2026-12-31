<script lang="ts">
	import type { ConnectedApp } from "@brainz/contracts";
	import type { Snippet } from "svelte";

	/**
	 * The user's OAuth connections (SPEC-CLOUD "Connected apps"), one row per
	 * grant: who, which vaults, when approved, when last refreshed. The caller
	 * renders the Revoke control (a form action on /account, a REST call in
	 * vault settings) through `action`. Vaults are linked by id: a grant's list
	 * can't show that another of the user's vaults shares a slug.
	 */
	let { apps, action }: { apps: ConnectedApp[]; action: Snippet<[ConnectedApp]> } = $props();

	const fmtDate = (iso: string) =>
		new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

<ul class="apps">
	{#each apps as app (app.id)}
		<li class="app" data-testid="connected-app">
			<div class="body">
				<p class="name"><strong>{app.clientName}</strong></p>
				<p class="vaults">
					{#if app.vaultScope === "all"}
						All your vaults, including ones you join later{app.vaults.length ? ":" : "."}
					{:else if app.vaults.length === 0}
						<span class="muted">No vaults: you are no longer a member of the ones it was given.</span>
					{:else}
						{app.vaults.length === 1 ? "Vault:" : "Vaults:"}
					{/if}
					{#each app.vaults as v, i (v.id)}{i ? ", " : " "}<a href="/v/{v.id}">{v.name}</a>{/each}
				</p>
				<p class="muted meta">
					Connected {fmtDate(app.createdAt)} · last refreshed {app.lastRefreshAt
						? fmtDate(app.lastRefreshAt)
						: "never"}
				</p>
			</div>
			<div class="act">{@render action(app)}</div>
		</li>
	{/each}
</ul>

<style>
	.apps {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.app {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px 0;
		border-top: 1px solid var(--border);
	}
	.app:first-child {
		border-top: none;
	}
	.body {
		flex: 1;
		min-width: 0;
	}
	.body p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.vaults {
		font-size: 14px;
		margin-top: 2px;
	}
	.meta {
		font-size: 12.5px;
		margin-top: 2px;
	}
	.act {
		flex: none;
	}
</style>
