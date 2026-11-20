<script lang="ts">
	import { goto } from "$app/navigation";
	import { createApi, autoSlug, roleOf, ApiError } from "$lib/api";
	import Mark from "$lib/components/Mark.svelte";

	let { data } = $props();
	const api = createApi(fetch);

	let vaults = $derived(data.vaults);

	// ---- create-vault form (name → auto-slug, slug stays editable) ----
	let name = $state("");
	let slug = $state("");
	let slugTouched = $state(false);
	let creating = $state(false);
	let error = $state<string | null>(null);

	function onNameInput() {
		if (!slugTouched) slug = autoSlug(name);
	}

	async function createVault(ev: SubmitEvent) {
		ev.preventDefault();
		creating = true;
		error = null;
		try {
			const vault = await api.createVault({ name: name.trim(), ...(slug ? { slug } : {}) });
			await goto(`/v/${vault.slug}`);
		} catch (err) {
			error = err instanceof ApiError ? err.message : "Failed to create vault.";
			creating = false;
		}
	}

	const fmtDate = (iso: string) =>
		new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

<svelte:head><title>Dashboard — Brainz</title></svelte:head>

<main class="page">
	<h1>Your vaults</h1>

	{#if vaults.length === 0}
		<div class="card empty">
			<div class="mark" aria-hidden="true"><Mark size={40} /></div>
			<h2>Create your first vault</h2>
			<p class="muted">
				A vault is one knowledge graph — concepts, decisions, and constraints your agents share.
				Create it here, then wire your orchestrator to it: vault settings give you a ready-to-paste
				MCP config with a scoped API key.
			</p>
		</div>
	{:else}
		<div class="grid">
			{#each vaults as v (v.id)}
				<div class="card vault">
					<a class="vault-link" href="/v/{v.slug}">
						<h2>{v.name}</h2>
						<p class="slug"><code>{v.slug}</code></p>
					</a>
					<div class="meta-row">
						<span class="muted created">Created {fmtDate(v.createdAt)}</span>
						<span class="chips">
							{#if roleOf(v) !== "owner"}
								<span class="badge role-{roleOf(v)}" title="Your role on this vault">{roleOf(v)}</span>
							{/if}
							{#if (data.openTasks?.[v.id] ?? 0) > 0}
								<a class="task-chip" href="/v/{v.slug}/board" title="Open tasks — view the board">
									{data.openTasks[v.id]} open {data.openTasks[v.id] === 1 ? "task" : "tasks"}
								</a>
							{/if}
						</span>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<section class="card create">
		<h2>New vault</h2>
		<form onsubmit={createVault}>
			<div class="row">
				<div class="field grow">
					<label for="nv-name">Name</label>
					<input
						id="nv-name"
						class="input"
						bind:value={name}
						oninput={onNameInput}
						placeholder="Acme CRM"
						required
					/>
				</div>
				<div class="field grow">
					<label for="nv-slug">Slug</label>
					<input
						id="nv-slug"
						class="input"
						bind:value={slug}
						oninput={() => (slugTouched = true)}
						placeholder="acme-crm"
						pattern="[a-z0-9\-]*"
					/>
				</div>
			</div>
			{#if error}<p class="error-text" role="alert">{error}</p>{/if}
			<button type="submit" class="btn btn-primary" disabled={creating || !name.trim()}>
				{#if creating}<span class="spinner"></span>{/if}
				Create vault
			</button>
		</form>
	</section>
</main>

<style>
	.page {
		max-width: 1120px;
		margin: 0 auto;
		padding: 40px 24px 64px;
	}
	h1 {
		font-size: clamp(40px, 7vw, 64px);
		margin-bottom: 28px;
	}
	/* The vault tray: tiles share hairlines like specimens in a tray. */
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
		gap: 0;
		margin-bottom: 32px;
		border-top: 1px solid var(--border);
		border-left: 1px solid var(--border);
	}
	.vault {
		display: flex;
		flex-direction: column;
		gap: 14px;
		min-height: 150px;
		color: var(--text);
		border: none;
		border-right: 1px solid var(--border);
		border-bottom: 1px solid var(--border);
		border-radius: 0;
		padding: 20px 20px 16px;
		transition: background var(--dur) var(--ease);
	}
	.vault:hover {
		background: var(--bg-deep);
	}
	.vault-link {
		display: block;
		color: var(--text);
	}
	.vault-link:hover {
		text-decoration: none;
	}
	.vault-link:hover h2 {
		color: var(--accent);
	}
	.vault h2 {
		font-size: 26px;
		margin-bottom: 6px;
		overflow-wrap: anywhere;
		transition: color var(--dur) var(--ease);
	}
	.slug {
		margin: 0;
	}
	.slug code {
		background: none;
		padding: 0;
		font-size: 11.5px;
		color: var(--text-dim);
	}
	.created {
		font: 500 10.5px/1.2 var(--font-mono);
		font-stretch: 85%;
		margin: 0;
	}
	.meta-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		margin-top: auto;
		padding-top: 12px;
		border-top: 1px solid var(--border);
	}
	.chips {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.task-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		font-variant-numeric: tabular-nums;
		padding: 3px 6px;
		border-radius: var(--radius);
		color: var(--text);
		border: 1px solid var(--border-strong);
		white-space: nowrap;
	}
	.task-chip::before {
		content: "";
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--st-open);
	}
	.task-chip:hover {
		text-decoration: none;
		border-color: var(--text);
	}
	.empty {
		text-align: center;
		padding: 48px 26px;
		margin-bottom: 32px;
	}
	.empty .mark {
		display: flex;
		justify-content: center;
		margin-bottom: 12px;
	}
	.empty h2 {
		font-size: 34px;
	}
	.empty p {
		max-width: 480px;
		margin: 0 auto;
	}
	.create {
		max-width: 720px;
	}
	.create h2 {
		font-size: 26px;
		margin-bottom: 16px;
	}
	.row {
		display: flex;
		gap: 12px;
		flex-wrap: wrap;
	}
	.grow {
		flex: 1;
		min-width: 200px;
	}
</style>
