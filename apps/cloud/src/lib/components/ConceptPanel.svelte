<script lang="ts">
	import Icon from "#lib/components/Icon.svelte";
	// Right-hand concept panel: rendered markdown body (sanitized — see
	// #lib/markdown), meta badges, incoming/outgoing edges, edit/delete.
	import type { ApiConcept, Edge, GraphNode, TaskDecisionsResponse } from "@brainz/contracts";
	import { TYPE_PAINT, colorForType } from "#lib/graph-data.ts";
	import { TASK_CLAIM_TTL_MS, claimHeartbeat, isClaimFresh } from "@brainz/engine";
	import type { PathEntry } from "#lib/graph-radial.ts";
	import { renderMarkdown } from "@brainz/engine/markdown";
	import { lastAccessedLine } from "#lib/last-accessed.ts";

	let {
		node,
		concept,
		loading,
		error,
		edges,
		vaultPath = null,
		titleFor,
		focused,
		readonly: isReadonly = false,
		decisions = null,
		onackdecisions,
		onfocustoggle,
		onnavigate,
		onedit,
		ondelete,
		onclose,
		colors = TYPE_PAINT,
	}: {
		/** The selected graph node (always known, even for pending nodes). */
		node: GraphNode;
		/** Full concept, when loaded (null for pending nodes / while loading). */
		concept: ApiConcept | null;
		loading: boolean;
		error: string | null;
		edges: { outgoing: Edge[]; incoming: Edge[] };
		/** Radial graph: the concept's path to the vault, domain first, as ready rows
		 * ([] = unplaced; null = not shown, e.g. the force layout). */
		vaultPath?: PathEntry[] | null;
		titleFor: (id: string) => string;
		/** Whether the graph is currently focused on this node's neighborhood. */
		focused: boolean;
		/** Viewer role: hide the Edit/Delete affordances (server enforces too). */
		readonly?: boolean;
		/** A task's inherited decisions (SPEC.md "Decision flow"); null = not loaded / not a task. */
		decisions?: TaskDecisionsResponse | null;
		/** Mark the task's new decisions read; absent = no button (viewers). */
		onackdecisions?: () => void;
		onfocustoggle: () => void;
		onnavigate: (id: string) => void;
		onedit: () => void;
		ondelete: () => void;
		onclose: () => void;
		/** The vault's type colours (typeColorsFromRegistry), so custom types paint as in the graph. */
		colors?: Record<string, string>;
	} = $props();

	const bodyHtml = $derived(concept ? renderMarkdown(concept.body) : "");

	// The takenBy pulse shows only while the claim is live. `now` is re-read
	// whenever the concept (and so its heartbeat) changes, and once more right
	// when the claim's TTL runs out, so an open panel stops pulsing on time.
	let now = $state(Date.now());
	$effect(() => {
		const c = concept;
		// One clock reading for both the pulse and the delay to expiry.
		const t0 = Date.now();
		now = t0;
		if (!c || (c.taskStatus ?? "open") !== "taken") return;
		const beat = claimHeartbeat(c.takenAt, c.lane);
		const expires = beat ? Date.parse(beat) + TASK_CLAIM_TTL_MS : Number.NaN;
		const wait = expires - t0;
		if (!(wait > 0)) return;
		// Fires at (never before) expiry; freshness is exclusive at the TTL.
		const timer = setTimeout(() => (now = Math.max(Date.now(), expires)), wait);
		return () => clearTimeout(timer);
	});
	const liveClaim = $derived(
		concept !== null && (concept.taskStatus ?? "open") === "taken" && isClaimFresh(concept.takenAt, concept.lane, now),
	);

	/** Intercept in-app wiki-links ("#concept:<id>"); external links get a new tab. */
	function onBodyClick(ev: MouseEvent) {
		const a = (ev.target as HTMLElement).closest("a");
		if (!a) return;
		const href = a.getAttribute("href") ?? "";
		if (href.startsWith("#concept:")) {
			ev.preventDefault();
			onnavigate(decodeURIComponent(href.slice("#concept:".length)));
		} else if (href.startsWith("http")) {
			a.setAttribute("target", "_blank");
			a.setAttribute("rel", "noopener noreferrer");
		}
	}
</script>

<aside class="panel" aria-label="Concept details">
	<div class="head">
		<h2>{concept?.title ?? node.title}</h2>
		<div class="actions">
			<button
				type="button"
				class="btn btn-ghost btn-sm"
				class:on={focused}
				onclick={onfocustoggle}
				title="Show only this node's neighborhood"
			>
				{focused ? "Unfocus" : "Focus"}
			</button>
			{#if !node.pending && !isReadonly}
				<button type="button" class="btn btn-ghost btn-sm" onclick={onedit}>Edit</button>
				<button type="button" class="btn btn-ghost btn-sm danger" onclick={ondelete}>Delete</button>
			{/if}
			<button type="button" class="btn btn-ghost btn-sm" onclick={onclose} aria-label="Close panel"><Icon name="close" /></button>
		</div>
	</div>

	<div class="badges">
		<span class="badge">
			<span class="dot" style="background:{colorForType(node.type, colors)}"></span>
			{node.pending ? "pending" : node.type}
		</span>
		{#if concept?.type === "task"}
			{@const ts = concept.taskStatus ?? "open"}
			<span class="badge task-badge task-{ts}">{ts}</span>
			{#if ts === "taken" && concept.takenBy}
				{@const live = liveClaim}
				<!-- The pulse only for a live claim (heartbeat within the claim TTL), as on the board. -->
				<span class="lane-badge" data-live={live ? "true" : "false"} title="Taken by {concept.takenBy}{live ? '' : ' (claim stale: no heartbeat)'}"
					>{#if live}<span class="live-dot"></span>{/if}{concept.takenBy}</span
				>
			{/if}
		{/if}
		{#if concept?.product}<span class="badge">{concept.product}</span>{/if}
		{#if concept && concept.status !== "active"}<span class="badge">{concept.status}</span>{/if}
		{#each concept?.tags ?? [] as tag (tag)}<span class="badge">#{tag}</span>{/each}
	</div>

	{#if concept}
		<!-- Side metadata (SPEC.md "Last accessed"): the access BEFORE this panel opened it. -->
		<p class="last-accessed" data-testid="last-accessed" title={concept.lastAccessedAt ?? ""}>
			{lastAccessedLine(concept, now)}
		</p>
	{/if}

	{#if concept?.codeAreas && concept.codeAreas.length > 0}
		<div class="code-areas" aria-label="Code areas">
			{#each concept.codeAreas as area (area)}<span class="code-area">{area}</span>{/each}
		</div>
	{/if}

	<div class="body">
		{#if node.pending}
			<p class="muted"><em>
				This concept doesn't exist yet — it's referenced by other notes but hasn't been written.
			</em></p>
		{:else if loading}
			<p class="muted"><span class="spinner"></span> Loading…</p>
		{:else if error}
			<p class="error-text">{error}</p>
		{:else if concept}
			<!-- eslint-disable-next-line svelte/no-at-html-tags — renderMarkdown escapes raw HTML and neutralizes unsafe URLs -->
			<div class="md" onclick={onBodyClick} role="presentation">{@html bodyHtml}</div>
		{/if}
	</div>

	{#if decisions && decisions.decisionsTotal > 0}
		{@const fresh = decisions.decisionsSince.length}
		<section class="decisions" aria-label="Inherited decisions" data-testid="task-decisions">
			<h3>
				Decisions ({decisions.decisionsTotal})
				{#if fresh > 0}<span class="new-decision-dot" title="{fresh} new since taken"></span><span class="new-count">{fresh} new</span>{/if}
			</h3>
			<ul>
				{#each decisions.decisions as d (d.id)}
					<li class:new={d.new}>
						<span class="dot" style="background:{colorForType(d.type, colors)}"></span>
						<button type="button" class="edge-target" onclick={() => onnavigate(d.id)}>{d.title}</button>
						<span class="via">
							{#if d.depth === 0}on this task{:else}via <button type="button" class="edge-target" onclick={() => onnavigate(d.from)}>{titleFor(d.from)}</button>{/if}
						</span>
						{#if d.new}<span class="new-tag">new</span>{/if}
						{#if d.supersedes && d.supersedes.length > 0}
							<span class="supersedes">supersedes {d.supersedes.map((x) => titleFor(x)).join(", ")}</span>
						{/if}
					</li>
				{/each}
			</ul>
			{#if decisions.decisionsTotal > decisions.decisions.length}
				<p class="muted">…and {decisions.decisionsTotal - decisions.decisions.length} more.</p>
			{/if}
			{#if fresh > 0 && onackdecisions && !isReadonly}
				<button type="button" class="btn btn-ghost btn-sm" onclick={onackdecisions} data-testid="ack-decisions">Mark read</button>
			{/if}
		</section>
	{/if}

	{#if vaultPath}
		<section class="vault-path" aria-label="Path to the vault" data-testid="vault-path">
			<h3>Path to the vault</h3>
			{#if vaultPath.length === 0}
				<p class="muted">Unplaced: no relation links it to a domain.</p>
			{:else}
				<ol>
					{#each vaultPath as hop, i (hop.id)}
						<li>
							<span class="hop">{i + 1}</span>
							<span class="dot" style="background:{colorForType(hop.type, colors)}"></span>
							{#if hop.id === node.id}
								<span class="here">{hop.title}</span>
							{:else}
								<button type="button" class="edge-target path-hop" onclick={() => onnavigate(hop.id)}>{hop.title}</button>
							{/if}
						</li>
					{/each}
				</ol>
			{/if}
		</section>
	{/if}

	<div class="edges">
		{#if edges.outgoing.length > 0}
			<h3>Outgoing ({edges.outgoing.length})</h3>
			{#each edges.outgoing as e (e.from + e.relation + e.to)}
				<div class="edge-row">
					<span class="edge-rel"><Icon name="arrow-right" size={12} />{e.relation}</span>
					<button type="button" class="edge-target" onclick={() => onnavigate(e.to)}>{titleFor(e.to)}</button>
				</div>
			{/each}
		{/if}
		{#if edges.incoming.length > 0}
			<h3>Incoming ({edges.incoming.length})</h3>
			{#each edges.incoming as e (e.from + e.relation + e.to)}
				<div class="edge-row">
					<span class="edge-rel"><Icon name="arrow-left" size={12} />{e.relation}</span>
					<button type="button" class="edge-target" onclick={() => onnavigate(e.from)}>{titleFor(e.from)}</button>
				</div>
			{/each}
		{/if}
		{#if edges.outgoing.length === 0 && edges.incoming.length === 0}
			<h3>No edges</h3>
		{/if}
	</div>
</aside>

<style>
	.panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		overflow-y: auto;
		background: var(--bg-raised);
		border-left: 1px solid var(--border);
		padding: 20px 22px;
	}
	.head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 10px;
	}
	.head {
		flex-wrap: wrap-reverse;
	}
	.head h2 {
		flex: 1 1 14ch;
		min-width: 0;
		font-size: 28px;
		margin: 2px 0 0;
		overflow-wrap: break-word;
	}
	.actions {
		display: flex;
		gap: 2px;
		flex: none;
		margin-left: auto;
	}
	.danger {
		color: var(--danger);
	}
	.on {
		color: var(--on-accent);
		background: var(--accent-strong);
	}
	.badges {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin: 10px 0 14px;
	}
	.task-badge {
		font-weight: 700;
		text-transform: uppercase;
	}
	.task-open {
		color: var(--st-open);
		border-color: var(--st-open);
	}
	.task-taken {
		color: var(--st-taken);
		border-color: var(--st-taken);
	}
	.task-done {
		color: var(--st-done);
		border-color: var(--st-done);
	}
	.last-accessed {
		margin: -8px 0 12px;
		font-size: 12px;
		color: var(--text-dim);
	}
	.code-areas {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin: -6px 0 14px;
	}
	.code-area {
		font-family: var(--font-mono);
		font-stretch: 85%;
		font-size: 11px;
		color: var(--text);
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 3px 7px;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.body {
		flex: 1;
	}
	/* Inherited decisions (SPEC.md "Decision flow"): the vault-path rhythm. */
	.decisions {
		border-top: 1px solid var(--border);
		padding-top: 10px;
		margin-top: 14px;
	}
	.decisions h3 {
		display: flex;
		align-items: center;
		gap: 6px;
		font: 700 11.5px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		margin: 12px 0 6px;
	}
	.decisions .new-count {
		color: var(--accent);
		letter-spacing: 0.04em;
	}
	.decisions ul {
		list-style: none;
		margin: 0 0 8px;
		padding: 0;
	}
	.decisions li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
		font-size: 13px;
		padding: 3px 0;
	}
	.decisions li.new {
		font-weight: 600;
	}
	.decisions .dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex: none;
	}
	.decisions .via,
	.decisions .supersedes {
		font-size: 12px;
		color: var(--text-faint);
	}
	.decisions .supersedes {
		flex-basis: 100%;
		padding-left: 16px;
	}
	.decisions .new-tag {
		font: 700 10.5px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--accent);
	}
	.new-decision-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--accent);
		flex: none;
	}
	.vault-path {
		border-top: 1px solid var(--border);
		padding-top: 10px;
		margin-top: 14px;
	}
	.vault-path h3 {
		font: 700 11.5px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		margin: 12px 0 6px;
	}
	.vault-path ol {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.vault-path li {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13px;
		padding: 3px 0;
	}
	.vault-path .hop {
		font: 500 11px/1 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-faint);
		min-width: 1.4em;
	}
	.vault-path .dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex: none;
	}
	.vault-path .here {
		font-weight: 700;
	}
	.edges {
		border-top: 1px solid var(--border);
		padding-top: 10px;
		margin-top: 14px;
	}
	.edges h3 {
		font: 700 11.5px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		margin: 12px 0 6px;
	}
	.edge-row {
		display: flex;
		align-items: baseline;
		gap: 8px;
		font-size: 13px;
		padding: 2px 0;
	}
	.edge-rel {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--text-dim);
		font-family: var(--font-mono);
		font-stretch: 85%;
		font-size: 11px;
		flex: none;
	}
	.edge-target {
		background: none;
		border: none;
		padding: 0;
		font: inherit;
		color: var(--accent);
		cursor: pointer;
		text-align: left;
	}
	.edge-target:hover {
		text-decoration: underline;
	}
</style>
