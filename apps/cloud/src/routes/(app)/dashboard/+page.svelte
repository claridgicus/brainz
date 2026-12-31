<script lang="ts">
	import { goto } from "$app/navigation";
	import { createApi, autoSlug, roleOf, vaultRefOf, ApiError } from "#lib/api.ts";
	import Mark from "#lib/components/Mark.svelte";
	import { colorForType, typeColorsFromRegistry } from "#lib/graph-data.ts";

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
			// A fresh list: another tab may have joined a vault with this slug.
			const all = await api.listVaults().catch(() => [...vaults, vault]);
			await goto(`/v/${vaultRefOf(all, vault)}`);
		} catch (err) {
			error = err instanceof ApiError ? err.message : "Failed to create vault.";
			creating = false;
		}
	}

	/**
	 * The type-share strip: each type's slice of the vault's KNOWLEDGE, biggest first. Tasks and pending
	 * are left out (the strip is labelled so: its total is not the card's concept count).
	 */
	function shares(byType: Record<string, number>): { type: string; pct: number }[] {
		const rows = Object.entries(byType).filter(([t, n]) => n > 0 && t !== "task" && t !== "pending");
		const total = rows.reduce((a, [, n]) => a + n, 0);
		return total === 0 ? [] : rows.sort((a, b) => b[1] - a[1]).map(([type, n]) => ({ type, pct: (n / total) * 100 }));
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
				{@const card = data.cards?.[v.id]}
				{@const href = `/v/${vaultRefOf(vaults, v)}`}
				<div class="card vault">
					<a class="vault-link" {href}>
						<h2>{v.name}</h2>
						<p class="slug"><code>{v.slug}</code></p>
					</a>
					{#if card && !card.available}
						<p class="unavailable muted">Counts unavailable right now. Reload to try again.</p>
					{:else if card}
						{@const strip = shares(card.byType)}
						{@const paint = typeColorsFromRegistry(card.types)}
						{#if strip.length > 0}
							<div
								class="strip"
								role="img"
								title="Knowledge by type (tasks not counted)"
								aria-label="Non-task concepts by type: {strip.map((x) => `${x.type} ${Math.round(x.pct)}%`).join(', ')}"
							>
								{#each strip as x (x.type)}<span style="width:{x.pct}%; background:{colorForType(x.type, paint)}"></span>{/each}
							</div>
						{/if}
						<dl class="counts">
							<div><dt>concepts</dt><dd>{card.concepts}</dd></div>
							<div><dt>edges</dt><dd>{card.edges}</dd></div>
							<div>
								<dt>open tasks</dt>
								<dd>
									<a
										class="count-link"
										href="{href}/board"
										title="Open tasks: view the board"
										data-testid="open-tasks"
										data-count={card.openTasks}>{card.openTasks}</a
									>
								</dd>
							</div>
						</dl>
						{#if card.lanes.length > 0}
							<a class="lanes" href="{href}/board" title={card.lanes.join(", ")}>
								<span class="live-dot"></span>
								{card.lanes.length} {card.lanes.length === 1 ? "lane" : "lanes"} live
							</a>
						{/if}
					{/if}
					<div class="meta-row">
						<span class="muted created">Created {fmtDate(v.createdAt)}</span>
						<span class="chips">
							{#if roleOf(v) !== "owner"}
								<span class="badge role-{roleOf(v)}" title="Your role on this vault">{roleOf(v)}</span>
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
		grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
		gap: 0;
		margin-bottom: 32px;
		padding: 1px 0 0 1px; /* room for the tiles' shared hairlines */
	}
	/* Each tile draws its own full border and overlaps its neighbour by 1px, so
	   the hairlines are shared and a part-filled row has no stray rule. */
	.vault {
		display: flex;
		flex-direction: column;
		gap: 14px;
		min-height: 150px;
		color: var(--text);
		border: 1px solid var(--border);
		margin: -1px 0 0 -1px;
		border-radius: 0;
		padding: 20px 20px 16px;
		transition: background var(--dur) var(--ease);
	}
	.strip {
		display: flex;
		height: 6px;
		overflow: hidden;
		border-radius: 1px;
		gap: 1px;
	}
	.strip span {
		min-width: 2px;
	}
	.counts {
		display: flex;
		gap: 22px;
		margin: 0;
	}
	.counts div {
		display: flex;
		flex-direction: column-reverse;
		gap: 4px;
	}
	.counts dd {
		margin: 0;
		font-family: var(--font-display);
		font-stretch: 80%;
		font-weight: 800;
		font-size: 26px;
		line-height: 1;
		font-variant-numeric: tabular-nums;
	}
	.counts dt {
		font: 700 10.5px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
	}
	.count-link {
		color: inherit;
		text-decoration: underline;
		text-decoration-thickness: 1px;
		text-decoration-color: var(--border-strong);
		text-underline-offset: 4px;
	}
	.count-link:hover {
		color: var(--accent);
		text-decoration-color: currentColor;
	}
	.unavailable {
		font-size: 13px;
		margin: 0;
	}
	.lanes {
		align-self: flex-start;
		display: inline-flex;
		align-items: center;
		gap: 7px;
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		padding: 4px 7px;
		border-radius: var(--radius);
		background: var(--live-soft);
		color: var(--text);
	}
	.lanes:hover {
		text-decoration: none;
		outline: 1px solid var(--live);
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
		font-size: 12px;
		white-space: nowrap;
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
