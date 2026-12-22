<script lang="ts">
	// The ego view (SPEC-CLOUD "Ego view"): the clicked concept at the centre,
	// its direct neighbours on ring 1 grouped and coloured by relation, the
	// second hop faint on ring 2. Click a neighbour to re-centre on it and walk
	// the graph; the breadcrumb (or Esc) leads back to the full view.
	import type { GraphNode } from "@brainz/contracts";
	import { colorForRelation, colorForType } from "#lib/graph-data.ts";
	import { egoLayout, relationLabel, type EgoIndex, type EgoNode, type Hops } from "#lib/ego.ts";

	let {
		index,
		center,
		trail,
		hops = 1,
		typeColors,
		vaultName = "Vault",
		onrecentre,
		onexit,
		onhops,
	}: {
		index: EgoIndex;
		center: string;
		/** The walk so far (the last is the centre). */
		trail: readonly string[];
		hops?: Hops;
		typeColors: Record<string, string>;
		vaultName?: string;
		onrecentre: (id: string) => void;
		onexit: () => void;
		onhops: (h: Hops) => void;
	} = $props();

	const layout = $derived(egoLayout(index, center, { hops }));
	const node = (id: string): GraphNode | undefined => index.nodes.get(id);
	const title = (id: string): string => node(id)?.title ?? id;
	const posOf = $derived(new Map(layout.nodes.map((n) => [n.id, n])));
	const ring1Count = $derived(layout.nodes.filter((n) => n.ring === 1).length);
	/** Label each ring-1 spoke when there are few enough (the sector labels carry the relation otherwise). */
	const spokeLabels = $derived(ring1Count > 0 && ring1Count <= 24 && (Math.PI * 2 * layout.r1) / ring1Count >= 40);
	/** A dense ring sets its labels along the rays (like the radial graph) so they don't collide. */
	const radialLabels = $derived(ring1Count > 16);
	/** Sector labels sit past ring 1's labels (further out when those run along the rays). */
	const groupLabelR = $derived(layout.r1 + (radialLabels ? 240 : 70));
	/** Fit the outer ring plus room for labels. */
	const extent = $derived(Math.max((hops === 2 && layout.nodes.some((n) => n.ring === 2) ? layout.r2 : layout.r1) + 190, groupLabelR + 40));
	const ring2Labels = $derived(layout.nodes.filter((n) => n.ring === 2).length <= 48);
	let hover = $state<string | null>(null);

	const radius = (n: EgoNode): number => (n.ring === 0 ? 18 : n.ring === 1 ? 9 : 5);
	const short = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

	/** Label placement: outward along the node's ray (rotated onto it when the ring is dense). */
	function labelAt(n: EgoNode): { x: number; y: number; anchor: "start" | "end" | "middle"; rotate: number } {
		if (n.ring === 0) return { x: 0, y: radius(n) + 22, anchor: "middle", rotate: 0 };
		const off = radius(n) + 8;
		const out = Math.cos(n.angle) >= 0;
		const x = n.x + off * Math.cos(n.angle);
		const y = n.y + off * Math.sin(n.angle);
		if (!radialLabels) return { x, y, anchor: out ? "start" : "end", rotate: 0 };
		// Along the ray, kept upright: the left half reads from the outside in.
		const deg = (n.angle * 180) / Math.PI;
		return { x, y, anchor: out ? "start" : "end", rotate: out ? deg : deg + 180 };
	}
	/** Sector wedge path behind a relation group. */
	function wedge(a0: number, a1: number, r0: number, r: number): string {
		const p = (rad: number, a: number) => `${(rad * Math.cos(a)).toFixed(1)},${(rad * Math.sin(a)).toFixed(1)}`;
		const large = a1 - a0 > Math.PI ? 1 : 0;
		if (a1 - a0 >= Math.PI * 2 - 1e-6) {
			const m = a0 + Math.PI;
			return `M${p(r, a0)}A${r},${r} 0 1 1 ${p(r, m)}A${r},${r} 0 1 1 ${p(r, a0)}ZM${p(r0, a0)}A${r0},${r0} 0 1 0 ${p(r0, m)}A${r0},${r0} 0 1 0 ${p(r0, a0)}Z`;
		}
		return `M${p(r0, a0)}L${p(r, a0)}A${r},${r} 0 ${large} 1 ${p(r, a1)}L${p(r0, a1)}A${r0},${r0} 0 ${large} 0 ${p(r0, a0)}Z`;
	}

	function onKey(e: KeyboardEvent) {
		if (e.key !== "Escape" || e.defaultPrevented) return;
		// An open modal (the concept editor, a delete confirm) owns Escape: it closes first.
		if (document.querySelector('[aria-modal="true"]')) return;
		// A modal or an open select owns its own Escape.
		if ((e.target as HTMLElement | null)?.closest?.("dialog, [role=dialog], select, input, textarea")) return;
		// The ego view consumes this Escape: nothing under it (the graph's
		// focus, the panel) also reacts to the same key.
		e.preventDefault();
		e.stopImmediatePropagation();
		onexit();
	}
</script>

<!-- Capture phase: the ego view owns Esc before the graph's own handler (which would drop its focus). -->
<svelte:window onkeydowncapture={onKey} />

<div class="ego" data-testid="ego-view" data-center={center} data-hops={hops}>
	<nav class="crumbs" aria-label="Ego walk">
		<button type="button" class="crumb vault" onclick={onexit} title="Back to the full graph (Esc)" data-testid="ego-exit">{vaultName}</button>
		{#each trail as id, i (id + i)}
			<span class="sep" aria-hidden="true">›</span>
			{#if i === trail.length - 1}
				<span class="crumb current" aria-current="page">{short(title(id), 40)}</span>
			{:else}
				<button type="button" class="crumb" onclick={() => onrecentre(id)}>{short(title(id), 28)}</button>
			{/if}
		{/each}
	</nav>

	<div class="controls">
		<div class="seg" role="group" aria-label="Neighbour depth">
			<button type="button" class:on={hops === 1} aria-pressed={hops === 1} onclick={() => onhops(1)} data-testid="ego-hops-1">1 hop</button>
			<button type="button" class:on={hops === 2} aria-pressed={hops === 2} onclick={() => onhops(2)} data-testid="ego-hops-2">2 hops</button>
		</div>
		<span class="count">{ring1Count} linked{hops === 2 ? ` · ${layout.total2} at 2 hops${layout.hidden2 ? ` (${layout.hidden2} not drawn)` : ""}` : ""}</span>
	</div>

	<!-- The burst animates the whole <svg> box, not a group inside it: the compositor scales
	     and fades one layer instead of re-rasterising every node each frame (decision-graph-60fps). -->
	{#key center}
	<svg class="burst" viewBox="{-extent} {-extent} {extent * 2} {extent * 2}" preserveAspectRatio="xMidYMid meet" role="group" aria-label="Neighbours of {title(center)}">
		<g>
		<!-- relation sectors, tinted by relation -->
		{#each layout.groups as g (g.relation)}
			{@const mid = (g.a0 + g.a1) / 2}
			{@const lr = groupLabelR}
			<path class="sector" d={wedge(g.a0, g.a1, 40, layout.r1 + 46)} style="fill:{colorForRelation(g.relation)}" />
			<text
				class="group-label"
				x={lr * Math.cos(mid)}
				y={lr * Math.sin(mid)}
				text-anchor={Math.abs(Math.cos(mid)) < 0.25 ? "middle" : Math.cos(mid) > 0 ? "start" : "end"}
				style="fill:{colorForRelation(g.relation)}">{g.relation.replace(/_/g, " ")} · {g.count}</text
			>
		{/each}
		<circle class="ring" r={layout.r1} />
		{#if hops === 2}<circle class="ring faint" r={layout.r2} />{/if}

		<!-- edges: ring 2 → its ring-1 parent (faint), ring 1 → centre (coloured, labelled) -->
		{#each layout.nodes as n (n.id)}
			{#if n.ring === 2 && n.via}
				{@const p = posOf.get(n.via)}
				{#if p}<line class="edge e2" class:hot={hover === n.id || hover === n.via} x1={p.x} y1={p.y} x2={n.x} y2={n.y} />{/if}
			{/if}
		{/each}
		{#each layout.nodes as n (n.id)}
			{#if n.ring === 1}
				<line class="edge e1" class:hot={hover === n.id} x1="0" y1="0" x2={n.x} y2={n.y} style="stroke:{colorForRelation(n.relation ?? '')}" />
				{#if spokeLabels || hover === n.id}
					{@const lx = n.x * 0.64}
					{@const ly = n.y * 0.64}
					{@const deg = (n.angle * 180) / Math.PI}
					<!-- Along the spoke (kept upright), far enough out to clear the centre title. -->
					<text
						class="edge-label"
						x={lx}
						y={ly}
						dy="-4"
						text-anchor="middle"
						transform="rotate({(Math.cos(n.angle) >= 0 ? deg : deg + 180).toFixed(2)} {lx.toFixed(1)} {ly.toFixed(1)})"
						style="fill:{colorForRelation(n.relation ?? '')}">{relationLabel(n.relation ?? "", n.dir)}</text
					>
				{/if}
			{/if}
		{/each}

		<!-- nodes -->
		{#each layout.nodes as n (n.id)}
			{@const gn = node(n.id)}
			{@const lab = labelAt(n)}
			<g
				class="node r{n.ring}"
				class:hot={hover === n.id}
				class:pending={gn?.pending}
				transform="translate({n.x} {n.y})"
				data-id={n.id}
				data-ring={n.ring}
			>
				{#if n.ring === 0}
					<circle class="halo" r={radius(n) + 9} />
				{/if}
				{#if n.ring === 0}
					<circle r={radius(n)} style="fill:{gn?.pending ? 'var(--bg-deep)' : colorForType(gn?.type ?? 'pending', typeColors)}" />
				{:else}
					<circle
						r={radius(n)}
						style="fill:{gn?.pending ? 'var(--bg-deep)' : colorForType(gn?.type ?? 'pending', typeColors)}"
						role="button"
						tabindex="0"
						aria-label="Centre on {title(n.id)}"
						onclick={() => onrecentre(n.id)}
						onkeydown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onrecentre(n.id))}
						onpointerenter={() => (hover = n.id)}
						onpointerleave={() => (hover = null)}
					/>
				{/if}
			</g>
			{#if n.ring < 2 || ring2Labels || hover === n.id}
				<text
					class="label l{n.ring}"
					x={lab.x}
					y={lab.y}
					text-anchor={lab.anchor}
					dominant-baseline="middle"
					transform={lab.rotate ? `rotate(${lab.rotate.toFixed(2)} ${lab.x.toFixed(1)} ${lab.y.toFixed(1)})` : undefined}
					>{n.ring === 0 ? title(n.id) : short(title(n.id), n.ring === 1 ? 30 : 22)}</text
				>
			{/if}
		{/each}
		</g>
	</svg>
	{/key}

	{#if ring1Count === 0}
		<p class="empty">No links yet. <button type="button" class="link" onclick={onexit}>Back to the graph</button></p>
	{/if}
</div>

<style>
	.ego {
		position: absolute;
		inset: 0;
		z-index: 4;
		background-color: var(--bg-deep);
		background-image:
			linear-gradient(var(--grid) 1px, transparent 1px),
			linear-gradient(90deg, var(--grid) 1px, transparent 1px);
		background-size: 32px 32px;
		animation: ego-in 220ms var(--ease) both;
	}
	@keyframes ego-in {
		from {
			opacity: 0;
		}
	}
	svg {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
	}
	.crumbs {
		position: absolute;
		left: 14px;
		top: 12px;
		right: 14px;
		z-index: 1;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
		font: 700 11px/1.2 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		pointer-events: none;
	}
	.crumb {
		pointer-events: auto;
		padding: 6px 8px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-raised);
		color: var(--text-dim);
		font: inherit;
		cursor: pointer;
	}
	button.crumb:hover {
		color: var(--text);
		border-color: var(--text);
	}
	.crumb.vault {
		color: var(--text);
		font-weight: 800;
	}
	.crumb.current {
		cursor: default;
		color: var(--text);
		border-color: var(--accent);
	}
	.sep {
		color: var(--text-faint);
	}
	.controls {
		position: absolute;
		left: 14px;
		bottom: 52px;
		z-index: 1;
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.seg {
		display: inline-flex;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg-raised);
	}
	.seg button {
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		padding: 8px 10px;
		border: 0;
		background: transparent;
		color: var(--text-dim);
		cursor: pointer;
	}
	.seg button + button {
		border-left: 1px solid var(--border-strong);
	}
	.seg button.on {
		background: var(--accent-strong);
		color: var(--on-accent);
	}
	.count {
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-dim);
		background: var(--bg-raised);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 6px 10px;
	}
	.sector {
		fill-opacity: 0.07;
		stroke: var(--border);
		stroke-width: 1;
	}
	.group-label {
		font: 800 13px var(--font-sans);
		font-stretch: 78%;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: 4px;
	}
	.ring {
		fill: none;
		stroke: var(--border);
		stroke-dasharray: 2 4;
	}
	.ring.faint {
		opacity: 0.6;
	}
	.edge {
		transition: opacity var(--dur) var(--ease);
	}
	.e1 {
		stroke-width: 1.6;
		opacity: 0.85;
	}
	.e2 {
		stroke: var(--edge);
		stroke-width: 1;
		opacity: 0.55;
	}
	.edge.hot {
		opacity: 1;
		stroke-width: 2.4;
	}
	.edge-label {
		font: 500 10px var(--font-mono);
		font-stretch: 85%;
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: 3px;
		pointer-events: none;
	}
	/* Re-centring bursts the new neighbourhood out from the centre. */
	.burst {
		animation: ego-burst 360ms var(--ease) both;
		/* The viewBox is centred on the concept: the box's centre is its centre. */
		transform-origin: 50% 50%;
	}
	@keyframes ego-burst {
		from {
			opacity: 0;
			transform: scale(0.55);
		}
	}
	.node circle {
		stroke: var(--node-ring);
		stroke-width: 1.5;
		cursor: pointer;
		transition: r var(--dur) var(--ease);
	}
	.node.r0 circle {
		cursor: default;
		stroke-width: 2.5;
	}
	.node.r0 .halo {
		fill: none;
		stroke: var(--accent);
		stroke-width: 2.5;
	}
	.node.r2 circle {
		opacity: 0.55;
	}
	.node.hot circle {
		stroke: var(--text);
		stroke-width: 2;
		opacity: 1;
	}
	.node.pending circle {
		stroke: var(--node-pending);
		stroke-dasharray: 3 3;
	}
	.node circle:focus-visible {
		outline: none;
		stroke: var(--accent);
		stroke-width: 3;
	}
	.label {
		font: 450 12px var(--font-sans);
		fill: var(--text-dim);
		paint-order: stroke;
		stroke: var(--bg-deep);
		stroke-width: 4px;
		pointer-events: none;
	}
	.label.l0 {
		font: 800 20px var(--font-sans);
		font-stretch: 76%;
		text-transform: uppercase;
		fill: var(--text);
	}
	.label.l1 {
		fill: var(--text);
		font-weight: 600;
	}
	.label.l2 {
		font-size: 10.5px;
		fill: var(--text-faint);
	}
	.empty {
		position: absolute;
		left: 50%;
		top: 62%;
		transform: translateX(-50%);
		color: var(--text-dim);
	}
	.link {
		background: none;
		border: 0;
		padding: 0;
		color: var(--accent);
		cursor: pointer;
		font: inherit;
		text-decoration: underline;
	}
	@media (prefers-reduced-motion: reduce) {
		.ego,
		.burst {
			animation: none;
		}
		.edge {
			transition: none;
		}
	}
</style>
