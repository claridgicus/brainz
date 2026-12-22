<script lang="ts">
	import { SERVICE_KEY_SCOPES, type ServiceKey, type ServiceKeyEvent, type ServiceKeyScope } from "@brainz/contracts";
	import { ApiError, createApi } from "#lib/api.ts";
	import CopyButton from "#lib/components/CopyButton.svelte";
	import Modal from "#lib/components/Modal.svelte";
	import { SERVICE_KEY_EVENT_RETENTION_DAYS } from "#lib/service-key-retention.ts";

	/** The account's service keys from the page load; null = the load failed. */
	let { initialKeys }: { initialKeys: ServiceKey[] | null } = $props();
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

	// svelte-ignore state_referenced_locally
	let keys = $state<ServiceKey[] | null>(initialKeys);
	let name = $state("");
	let prefix = $state("");
	let scopes = $state<Record<ServiceKeyScope, boolean>>({
		"vaults:create": true,
		"keys:mint": true,
		"vaults:read-meta": true,
	});
	let creating = $state(false);
	let error = $state<string | null>(null);
	let fresh = $state<{ name: string; key: string; previousUntil: string | null } | null>(null);
	let rotateTarget = $state<ServiceKey | null>(null);
	let rotating = $state(false);
	let revokeTarget = $state<ServiceKey | null>(null);
	let revokeMinted = $state(false);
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
				vaultPrefix: prefix.trim(),
			});
			fresh = { name: created.name, key: created.key, previousUntil: null };
			name = "";
			prefix = "";
			keys = await api.listServiceKeys();
		} catch (err) {
			error = errMsg(err, "Failed to create the service key.");
		} finally {
			creating = false;
		}
	}

	const vaultKeys = (n: number) => `${n} vault key${n === 1 ? "" : "s"}`;

	function askRevoke(k: ServiceKey) {
		revokeMinted = false;
		error = null;
		revokeTarget = k;
	}

	async function revoke() {
		if (!revokeTarget) return;
		revoking = true;
		error = null;
		try {
			await api.revokeServiceKey(revokeTarget.id, revokeMinted ? "revoke" : "keep");
			keys = await api.listServiceKeys();
			revokeTarget = null;
		} catch (err) {
			error = errMsg(err, "Failed to revoke the service key.");
		} finally {
			revoking = false;
		}
	}

	function askRotate(k: ServiceKey) {
		error = null;
		rotateTarget = k;
	}

	async function rotate() {
		if (!rotateTarget) return;
		rotating = true;
		error = null;
		try {
			const rotated = await api.rotateServiceKey(rotateTarget.id, rotateTarget.keyPrefix);
			fresh = { name: rotated.name, key: rotated.key, previousUntil: rotated.previousKeyValidUntil };
			rotateTarget = null;
			// The new secret is on screen: a failed refresh must not look like a failed rotate.
			keys = await api.listServiceKeys().catch(() => keys);
		} catch (err) {
			error = errMsg(err, "Failed to rotate the service key.");
		} finally {
			rotating = false;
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

<section class="card service-keys" data-testid="service-keys">
	<h2>Service keys</h2>
	<p class="muted">
		A service key (<code>bzs_…</code>) lets a backend create vaults and mint vault keys without
		signing in: one vault per tenant, each with its own <code>bz_</code> key. It can never read
		vault content, and it only reaches vaults made with a service key, never the vaults you
		made here. Keys are hashed at rest and shown once.
	</p>
	<p class="muted">
		Each key's vault prefix reserves those slugs for its vaults: your own vaults can't use them,
		and no two active keys may overlap.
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
				placeholder="Vault prefix, e.g. nf-store-*"
				aria-label="Vault prefix"
				pattern="[a-z0-9][a-z0-9\-]*\*?"
				required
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
							<span>prefix {k.vaultPrefix ? `${k.vaultPrefix}*` : "none (reaches no vault)"}</span>
							<span>
								{#if k.revokedAt}revoked {fmtDate(k.revokedAt)}{:else}last used {k.lastUsedAt ? fmtDate(k.lastUsedAt) : "never"}{/if}
							</span>
							{#if k.previousKeyValidUntil}
								<span>previous secret valid until {fmtTime(k.previousKeyValidUntil)}</span>
							{/if}
						</div>
					</div>
					<span class="row-actions">
						<button type="button" class="btn btn-sm" onclick={() => showAudit(k)}>Activity</button>
						{#if !k.revokedAt}
							<button type="button" class="btn btn-sm" onclick={() => askRotate(k)}>Rotate</button>
							<button type="button" class="btn btn-danger btn-sm" onclick={() => askRevoke(k)}>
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

{#if fresh}
	<Modal title={fresh.previousUntil ? "Service key rotated" : "Service key created"} onclose={() => (fresh = null)}>
		<p>
			Key <strong>{fresh.name}</strong> — copy it now. <strong>You won't see this again.</strong>
		</p>
		<div class="key-row">
			<code class="key">{fresh.key}</code>
			<CopyButton text={fresh.key} />
		</div>
		{#if fresh.previousUntil}
			<p>The previous secret works until {fmtTime(fresh.previousUntil)}. Switch your backend before then.</p>
		{/if}
		<button type="button" class="btn" onclick={() => (fresh = null)}>Done — I copied it</button>
	</Modal>
{/if}

{#if rotateTarget}
	<Modal title="Rotate service key?" onclose={() => (rotateTarget = null)}>
		<p>
			<strong>{rotateTarget.name}</strong> gets a new secret, shown once. The current secret keeps
			working for 24 hours so your backend can switch. Its vaults and vault keys don't change.
		</p>
		{#if rotateTarget.previousKeyValidUntil}
			<p>
				This key was rotated recently. The secret from before that rotation, valid until
				{fmtTime(rotateTarget.previousKeyValidUntil)}, stops working at once.
			</p>
		{/if}
		<p class="muted">If the current secret leaked, rotate twice to end it at once, or revoke the key.</p>
		{#if error}<p class="error-text" role="alert">{error}</p>{/if}
		<div class="row">
			<button type="button" class="btn btn-primary" onclick={rotate} disabled={rotating}>
				{#if rotating}<span class="spinner"></span>{/if}
				Rotate
			</button>
			<button type="button" class="btn" onclick={() => (rotateTarget = null)} disabled={rotating}>Cancel</button>
		</div>
	</Modal>
{/if}

{#if revokeTarget}
	<Modal title="Revoke service key?" onclose={() => (revokeTarget = null)}>
		<p>
			<strong>{revokeTarget.name}</strong> stops working at once. The vaults it made stay.
			{#if revokeTarget.mintedKeyCount > 0}
				Its vault keys keep working unless you revoke them here.
			{/if}
		</p>
		{#if revokeTarget.mintedKeyCount > 0}
			<label class="check minted">
				<input type="checkbox" bind:checked={revokeMinted} disabled={revoking} />
				<span>
					Also revoke the {vaultKeys(revokeTarget.mintedKeyCount)} it minted.
					<span class="muted">Tenants and agents using {revokeTarget.mintedKeyCount === 1 ? "it" : "them"} lose access at once.</span>
				</span>
			</label>
		{/if}
		{#if error}<p class="error-text" role="alert">{error}</p>{/if}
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
			<p class="muted">No calls in the last {SERVICE_KEY_EVENT_RETENTION_DAYS} days.</p>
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
			<p class="muted note">The last 100 calls, up to {SERVICE_KEY_EVENT_RETENTION_DAYS} days back.</p>
		{/if}
	</Modal>
{/if}

<style>
	.service-keys {
		margin-top: 18px;
	}
	/* Same heading as the page's other cards (Connected apps). */
	h2 {
		margin-top: 0;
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
	.minted {
		margin: 0 0 16px;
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
