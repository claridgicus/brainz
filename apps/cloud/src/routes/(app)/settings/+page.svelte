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
						<code>{s}</code> <span class="muted">{SCOPE_HELP[s]}</span>
					</label>
				{/each}
			</fieldset>
			<button type="submit" class="btn btn-primary" disabled={creating || !name.trim() || chosen.length === 0}>
				{#if creating}<span class="spinner"></span>{/if}
				Create service key
			</button>
		</form>
		{#if error}<p class="error-text" role="alert">{error}</p>{/if}

		{#if keys === null}
			<p class="error-text" role="alert">Couldn't load your service keys — reload to try again.</p>
		{:else if keys.length === 0}
			<p class="muted">No service keys yet.</p>
		{:else}
			<div class="table-wrap">
				<table>
					<thead>
						<tr><th>Name</th><th>Key</th><th>Scopes</th><th>Prefix</th><th>Last used</th><th></th></tr>
					</thead>
					<tbody>
						{#each keys as k (k.id)}
							<tr class:revoked={k.revokedAt !== null}>
								<td>{k.name}</td>
								<td><code>{k.keyPrefix}</code></td>
								<td>{k.scopes.join(", ")}</td>
								<td>{k.vaultPrefix ? `${k.vaultPrefix}*` : "any"}</td>
								<td>
									{#if k.revokedAt}revoked {fmtDate(k.revokedAt)}{:else}{k.lastUsedAt ? fmtDate(k.lastUsedAt) : "never"}{/if}
								</td>
								<td class="ta-right">
									<span class="row-actions">
										<button type="button" class="btn btn-sm" onclick={() => showAudit(k)}>Activity</button>
										{#if !k.revokedAt}
											<button type="button" class="btn btn-danger btn-sm" onclick={() => (revokeTarget = k)}>
												Revoke
											</button>
										{/if}
									</span>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
		<p class="muted note">
			API: <code>POST /api/service/vaults</code> and <code>POST /api/service/vaults/:id/keys</code> with
			<code>Authorization: Bearer bzs_…</code>. See the docs for every endpoint.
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
			<div class="table-wrap">
				<table>
					<thead><tr><th>When</th><th>Action</th><th>Outcome</th><th>Vault</th></tr></thead>
					<tbody>
						{#each audit as e (e.id)}
							<tr>
								<td>{fmtTime(e.createdAt)}</td>
								<td><code>{e.action}</code></td>
								<td>{e.outcome}{e.status ? ` (${e.status})` : ""}</td>
								<td>{e.vaultId ? e.vaultId.slice(0, 8) : ""}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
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
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		flex-wrap: wrap;
		font-size: 13.5px;
	}
	.table-wrap {
		overflow-x: auto;
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		margin-top: 12px;
	}
	table {
		border-collapse: collapse;
		width: 100%;
		font-size: 13.5px;
	}
	th,
	td {
		text-align: left;
		padding: 9px 12px;
		border-bottom: 1px solid var(--border);
		white-space: nowrap;
	}
	tbody tr:last-child td {
		border-bottom: none;
	}
	th {
		color: var(--text-dim);
		font: 700 11px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		background: var(--bg-deep);
	}
	tr.revoked td {
		color: var(--text-dim);
	}
	.ta-right {
		text-align: right;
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
