<script lang="ts">
	import { enhance } from "$app/forms";
	import { onMount } from "svelte";
	import ConnectedAppList from "#lib/components/ConnectedAppList.svelte";
	import NotificationsSection from "#lib/components/NotificationsSection.svelte";
	import ServiceKeysSection from "#lib/components/ServiceKeysSection.svelte";

	let { data, form } = $props();
	// `data-hydrated` marks when Revoke submits through `enhance` (the UI e2e waits for it).
	let hydrated = $state(false);
	onMount(() => {
		hydrated = true;
	});
	const fmtDate = (iso: string) =>
		new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

<svelte:head><title>Account — Brainz</title></svelte:head>

<main class="page" data-hydrated={hydrated ? "true" : "false"}>
	<h1>Account</h1>
	<p class="muted intro">Signed in as <code>{data.user.email}</code>.</p>

	<section class="card" data-testid="connected-apps">
		<h2>Connected apps</h2>
		<p class="muted">
			Apps you approved on the Brainz consent screen (Claude, ChatGPT, Claude Code and other MCP
			clients) and the vaults each one can reach. Revoking one signs it out at once: its access and
			refresh tokens stop working, and it has to ask you again to reconnect. Apps name themselves,
			so a name here is what the app said it was.
		</p>

		{#if form?.revoked}
			<p class="notice" role="status">Revoked. That app can no longer reach your vaults.</p>
		{/if}
		{#if form?.error}
			<p class="error-text" role="alert">{form.error}</p>
		{/if}

		{#if data.apps === null}
			<p class="error-text" role="alert">Couldn't load your connected apps. Reload to try again.</p>
		{:else if data.apps.length === 0}
			<p class="muted">No apps are connected to your account.</p>
		{:else}
			<ConnectedAppList apps={data.apps}>
				{#snippet action(app)}
					<form method="POST" action="?/revoke" use:enhance>
						<input type="hidden" name="grantId" value={app.id} />
						<button type="submit" class="btn btn-danger btn-sm" aria-label="Revoke {app.clientName}">
							Revoke
						</button>
					</form>
				{/snippet}
			</ConnectedAppList>
		{/if}
	</section>

	<section class="card" data-testid="device-tokens">
		<h2>Signed-in devices</h2>
		<p class="muted">
			Terminals you signed in with <code>brainz login</code>. Each one can list and create vaults, manage
			API keys for the vaults you own, and create and rotate service keys. Devices name themselves.
			Revoking one signs it out at once; keys it created keep working.
		</p>

		{#if form?.deviceRevoked}
			<p class="notice" role="status">Revoked. That device is signed out.</p>
		{/if}
		{#if form?.deviceError}
			<p class="error-text" role="alert">{form.deviceError}</p>
		{/if}

		{#if data.devices === null}
			<p class="error-text" role="alert">Couldn't load your devices. Reload to try again.</p>
		{:else if data.devices.length === 0}
			<p class="muted">No devices are signed in.</p>
		{:else}
			<ul class="devices">
				{#each data.devices as device (device.id)}
					<li data-testid="device-token">
						<div class="device">
							<p><strong>{device.name}</strong> <code>{device.tokenPrefix}</code></p>
							<p class="muted meta">
								{#if device.pending}
									Approved, waiting for the device to connect
								{:else}
									Signed in {fmtDate(device.createdAt)} · last used {device.lastUsedAt
										? fmtDate(device.lastUsedAt)
										: "never"}
								{/if}
							</p>
						</div>
						<form method="POST" action="?/revokeDevice" use:enhance>
							<input type="hidden" name="tokenId" value={device.id} />
							<button type="submit" class="btn btn-danger btn-sm" aria-label="Revoke {device.name}">Revoke</button>
						</form>
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	<NotificationsSection initial={data.push} />
	<ServiceKeysSection initialKeys={data.serviceKeys} />
</main>

<style>
	.page {
		max-width: 860px;
		margin: 0 auto;
		padding: 36px 24px 60px;
	}
	h1 {
		font-size: clamp(40px, 7vw, 64px);
		margin-bottom: 8px;
	}
	.intro {
		margin: 0 0 22px;
		overflow-wrap: anywhere;
	}
	h2 {
		margin-top: 0;
	}
	.notice {
		margin: 0 0 12px;
	}
	.devices {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.devices li {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px 0;
		border-top: 1px solid var(--border);
	}
	.devices li:first-child {
		border-top: none;
	}
	.device {
		flex: 1;
		min-width: 0;
	}
	.device p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.device .meta {
		margin-top: 2px;
		font-size: 12.5px;
	}
</style>
