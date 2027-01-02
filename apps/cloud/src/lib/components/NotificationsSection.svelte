<script lang="ts">
	import type { PushDevicesResponse } from "@brainz/contracts";
	import { onMount } from "svelte";
	import { ApiError, createApi } from "#lib/api.ts";
	import { disablePush, enablePush, pushSupport, thisDeviceId, type PushSupport } from "#lib/push-client.ts";

	/** Devices that get decision notifications, from the page load; null = the load failed. */
	let { initial }: { initial: PushDevicesResponse | null } = $props();
	const api = createApi(fetch);

	// svelte-ignore state_referenced_locally
	let push = $state<PushDevicesResponse | null>(initial);
	let support = $state<PushSupport | null>(null);
	let here = $state<string | null>(null);
	let working = $state(false);
	let error = $state<string | null>(null);

	const on = $derived(push?.devices.some((d) => d.id === here) ?? false);

	onMount(async () => {
		here = await thisDeviceId().catch(() => null);
		support = pushSupport();
	});

	async function change(run: () => Promise<void>) {
		working = true;
		error = null;
		try {
			await run();
			push = await api.pushDevices();
			here = await thisDeviceId();
		} catch (err) {
			error = err instanceof ApiError ? err.message : "That didn't work. Check your connection and try again.";
		} finally {
			support = pushSupport();
			working = false;
		}
	}

	const turnOn = (publicKey: string) =>
		change(async () => {
			await enablePush(api, publicKey);
		});
	const turnOff = (id: string) => change(() => (id === here ? disablePush(api) : api.deletePushDevice(id)));
</script>

<section class="card" id="notifications" data-testid="notifications">
	<h2>Notifications</h2>
	<p class="muted">
		Get a notification when an agent asks for a decision in a vault you own or edit. You turn them on
		for each device.
	</p>

	{#if push === null}
		<p class="error-text" role="alert">Couldn't load your notification settings. Reload to try again.</p>
	{:else if push.publicKey === null}
		<p class="muted">Notifications aren't set up on this server.</p>
	{:else if support === "install"}
		<p>To get notifications on an iPhone or iPad, tap Share, then Add to Home Screen, and open Brainz from there.</p>
	{:else if support === "denied"}
		<p>Your browser is blocking notifications from Brainz. Allow them in its site settings, then reload.</p>
	{:else if support === "none"}
		<p class="muted">This browser can't show notifications.</p>
	{:else if !on}
		{@const key = push.publicKey}
		<button type="button" class="btn btn-primary" disabled={support === null || working} onclick={() => void turnOn(key)}>
			{#if working}<span class="spinner"></span>{/if}
			Turn on for this device
		</button>
	{/if}
	{#if error}<p class="error-text" role="alert">{error}</p>{/if}

	{#if push && push.devices.length > 0}
		<ul>
			{#each push.devices as d (d.id)}
				<li>
					<span class="name">{d.label}{#if d.id === here}{" "}<span class="muted">(this device)</span>{/if}</span>
					<span class="muted">on since {new Date(d.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}</span>
					<button type="button" class="btn btn-danger btn-sm" disabled={working} aria-label="Turn off {d.label}" onclick={() => void turnOff(d.id)}>
						Turn off
					</button>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	section {
		margin-top: 20px;
		scroll-margin-top: 16px;
	}
	h2 {
		margin-top: 0;
	}
	.error-text {
		margin: 12px 0 0;
	}
	ul {
		margin: 16px 0 0;
		padding: 0;
		list-style: none;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 12px;
		padding: 10px 0;
		border-top: 1px solid var(--border);
	}
	.name {
		font-weight: 600;
		margin-right: auto;
	}
</style>
