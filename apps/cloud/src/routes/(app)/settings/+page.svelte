<script lang="ts">
	import { SERVICE_KEY_SCOPES, type ServiceKey, type ServiceKeyEvent, type ServiceKeyScope } from "@brainz/contracts";
	import { ApiError, createApi } from "$lib/api";
	import CopyButton from "$lib/components/CopyButton.svelte";
	import Modal from "$lib/components/Modal.svelte";
	import { onMount } from "svelte";

	let { data } = $props();
	const api = createApi(fetch);

	const errMsg = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
	const fmtDate = (iso: string) =>
		new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
	const fmtTime = (iso: string) => new Date(iso).toLocaleString();

	const SCOPE_HELP: Record<ServiceKeyScope, string> = {
		"vaults:create": "create, archive and unarchive vaults",
		"keys:mint": "mint and revoke vault keys",
		"vaults:read-meta": "list vaults and their keys (names only, never content)",
	};

	let hydrated = $state(false);
	onMount(() => (hydrated = true));

	let keys = $state<ServiceKey[] | null>(data.serviceKeys);
	let name = $state("");
	let prefix = $state("");
	let scopes = $state<Record<ServiceKeyScope, boolean>>({
		"vaults:create": true,
		"keys:mint": true,
		"vaults:read-meta": true,
	});
	let creating = $state(false);
	let error = $state<string | null>(null);
	let fresh = $state<{ name: string; key: string } | null>(null);
	let revokeTarget = $state<ServiceKey | null>(null);
	let revoking = $state(false);
	let auditFor = $state<ServiceKey | null>(null);
	let audit = $state<ServiceKeyEvent[] | null>(null);
	let auditError = $state<string | null>(null);

	const chosen = $derived(SERVICE_KEY_SCOPES.filter((s) => scopes[s]));

	async function create(ev: SubmitEvent) {
		ev.preventDefault();
		creating = true;
		error = null;
		try {
			const created = await api.createServiceKey({
				name: name.trim(),
				scopes: chosen,
				vaultPrefix: prefix.trim() || null,
			});
			fresh = { name: created.name, key: created.key };
			name = "";
			prefix = "";
			keys = await api.listServiceKeys();
		} catch (err) {
			error = errMsg(err, "Failed to create the service key.");
		} finally {
			creating = false;
		}
	}

	async function revoke() {
		if (!revokeTarget) return;
		revoking = true;
		error = null;
		try {
			await api.revokeServiceKey(revokeTarget.id);
			keys = await api.listServiceKeys();
			revokeTarget = null;
		} catch (err) {
			error = errMsg(err, "Failed to revoke the service key.");
		} finally {
			revoking = false;
		}
	}

	async function showAudit(k: ServiceKey) {
		auditFor = k;
		audit = null;
		auditError = null;
		try {
			audit = await api.listServiceKeyEvents(k.id);
		} catch (err) {
			auditError = errMsg(err, "Couldn't load the activity.");
		}
	}
</script>

<svelte:head><title>Account settings · Brainz</title></svelte:head>

<main class="page" data-hydrated={hydrated ? "" : undefined}>
	<nav class="crumbs muted"><a href="/dashboard">Dashboard</a> / Account</nav>
	<h1>Account</h1>

	<section class="card" data-testid="service-keys">
		<h2>Service keys</h2>
		<p class="muted">
			A service key (<code>bzs_…</code>) lets a backend create vaults and mint vault keys without
			signing in: one vault per tenant, each with its own <code>bz_</code> key. It can never read
			vault content, and it only reaches vaults made with a service key, never the vaults you
			made here. Keys are hashed at rest and shown once.
		</p>

		<form onsubmit={create}>
			<div class="row">
				<input
					class="input grow"
					bind:value={name}
					placeholder="Key name, e.g. new-funneled-prod"
					aria-label="Service key name"
					required
				/>
				<input
					class="input grow"
					bind:value={prefix}
					placeholder="Vault prefix (optional), e.g. nf-store-*"
					aria-label="Vault prefix"
					pattern="[a-z0-9][a-z0-9\-]*\*?"
				/>
			</div>
			<fieldset class="scopes">
				<legend>Scopes</legend>
				{#each SERVICE_KEY_SCOPES as s (s)}
					<label class="check">
						<input type="checkbox" bind:checked={scopes[s]} />
						<span><code>{s}</code> <span class="muted">{SCOPE_HELP[s]}</span></span>
					</label>
				{/each}
			</fieldset>
			<button type="submit" class="btn btn-primary create" disabled={creating || !name.trim() || chosen.length === 0}>
				{#if creating}<span class="spinner"></span>{/if}
				Create service key
			</button>
		</form>
		{#if error}<p class="error-text" role="alert">{error}</p>{/if}

		{#if keys === null}
			<p class="error-text" role="alert">Couldn't load your service keys — reload to try again.</p>
		{:else if keys.length === 0}
			<p class="muted empty">No service keys yet.</p>
		{:else}
			<ul class="keylist">
				{#each keys as k (k.id)}
					<li class="skey" class:revoked={k.revokedAt !== null}>
						<div class="skey-main">
							<div class="skey-title">
								<strong>{k.name}</strong>
								<code>{k.keyPrefix}</code>
								{#if k.revokedAt}<span class="tag">revoked</span>{/if}
							</div>
							<div class="skey-meta muted">
								<span>{k.scopes.join(" · ")}</span>
								<span>prefix {k.vaultPrefix ? `${k.vaultPrefix}*` : "any"}</span>
								<span>
									{#if k.revokedAt}revoked {fmtDate(k.revokedAt)}{:else}last used {k.lastUsedAt ? fmtDate(k.lastUsedAt) : "never"}{/if}
								</span>
							</div>
						</div>
						<span class="row-actions">
							<button type="button" class="btn btn-sm" onclick={() => showAudit(k)}>Activity</button>
							{#if !k.revokedAt}
								<button type="button" class="btn btn-danger btn-sm" onclick={() => (revokeTarget = k)}>
									Revoke
								</button>
							{/if}
						</span>
					</li>
				{/each}
			</ul>
		{/if}
		<p class="muted note">
			API: <code class="nowrap">POST /api/service/vaults</code> and <code class="nowrap">POST /api/service/vaults/:id/keys</code> with
			<code class="nowrap">Authorization: Bearer bzs_…</code>. See the docs for every endpoint.
		</p>
	</section>
</main>

{#if fresh}
	<Modal title="Service key created" onclose={() => (fresh = null)}>
		<p>
			Key <strong>{fresh.name}</strong> — copy it now. <strong>You won't see this again.</strong>
		</p>
		<div class="key-row">
			<code class="key">{fresh.key}</code>
			<CopyButton text={fresh.key} />
		</div>
		<button type="button" class="btn" onclick={() => (fresh = null)}>Done — I copied it</button>
	</Modal>
{/if}

{#if revokeTarget}
	<Modal title="Revoke service key?" onclose={() => (revokeTarget = null)}>
		<p>
			<strong>{revokeTarget.name}</strong> stops working at once. Vaults it made, and the vault keys
			it minted, keep working; revoke those per vault.
		</p>
		<div class="row">
			<button type="button" class="btn btn-danger" onclick={revoke} disabled={revoking}>
				{#if revoking}<span class="spinner"></span>{/if}
				Revoke
			</button>
			<button type="button" class="btn" onclick={() => (revokeTarget = null)} disabled={revoking}>Cancel</button>
		</div>
	</Modal>
{/if}

{#if auditFor}
	<Modal title="Activity: {auditFor.name}" onclose={() => (auditFor = null)}>
		{#if auditError}
			<p class="error-text" role="alert">{auditError}</p>
		{:else if audit === null}
			<p class="muted"><span class="spinner"></span> Loading…</p>
		{:else if audit.length === 0}
			<p class="muted">No calls yet.</p>
		{:else}
			<ul class="events">
				{#each audit as e (e.id)}
					<li>
						<span class="muted">{fmtTime(e.createdAt)}</span>
						<code>{e.action}</code>
						<span class:bad={e.outcome !== "ok"}>{e.outcome}{e.status ? ` (${e.status})` : ""}</span>
						{#if e.vaultId}<span>{e.vaultSlug ?? "deleted vault"}</span>{/if}
					</li>
				{/each}
			</ul>
			<p class="muted note">The last 100 calls.</p>
		{/if}
	</Modal>
{/if}

<style>
	.page {
		max-width: 760px;
		margin: 0 auto;
		padding: 28px 24px 60px;
		display: flex;
		flex-direction: column;
		gap: 18px;
	}
	.crumbs {
		font-size: 13.5px;
	}
	h1 {
		font-size: clamp(40px, 7vw, 64px);
		margin: 0;
	}
	h2 {
		font-size: 22px;
		margin-bottom: 12px;
	}
	.row {
		display: flex;
		gap: 10px;
		align-items: flex-start;
		flex-wrap: wrap;
		margin-bottom: 10px;
	}
	.grow {
		flex: 1;
		min-width: 220px;
	}
	.note {
		font-size: 13px;
		margin: 8px 0 0;
	}
	.scopes {
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		margin: 0 0 12px;
		padding: 0.5rem 0.75rem 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.scopes legend {
		font: 700 11px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		padding: 0 0.25rem;
	}
	.check {
		display: grid;
		grid-template-columns: auto 1fr;
		align-items: start;
		gap: 0.5rem;
		font-size: 13.5px;
	}
	.check input {
		margin: 3px 0 0;
	}
	.create {
		margin-bottom: 4px;
	}
	.empty {
		margin: 14px 0 0;
	}
	.keylist,
	.events {
		list-style: none;
		margin: 14px 0 0;
		padding: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
	}
	.skey {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 16px;
		padding: 12px 14px;
		border-bottom: 1px solid var(--border);
	}
	.skey:last-child,
	.events li:last-child {
		border-bottom: none;
	}
	.skey-main {
		min-width: 0;
		flex: 1 1 260px;
	}
	.skey-title {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 10px;
		font-size: 14px;
	}
	.skey-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 2px 14px;
		margin-top: 4px;
		font-size: 13px;
	}
	.skey.revoked .skey-title,
	.skey.revoked .skey-meta {
		color: var(--text-dim);
	}
	.tag {
		font: 700 10.5px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		border: 1px solid var(--border);
		border-radius: 3px;
		padding: 2px 5px;
	}
	.events li {
		display: flex;
		flex-wrap: wrap;
		gap: 2px 12px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
		font-size: 13px;
	}
	.bad {
		color: var(--danger);
	}
	.nowrap {
		white-space: nowrap;
	}
	.row-actions {
		display: inline-flex;
		gap: 6px;
	}
	.key-row {
		display: flex;
		align-items: center;
		gap: 10px;
		margin: 4px 0 16px;
	}
	.key {
		flex: 1;
		padding: 8px 10px;
		font-size: 13px;
		word-break: break-all;
		background: var(--bg);
	}
</style>
