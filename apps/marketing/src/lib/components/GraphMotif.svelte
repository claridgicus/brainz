<!--
	Hand-rolled node-graph motif: a slice of a product-knowledge vault, drawn the
	way the app draws it (DESIGN.md, Autopsy Plate): nodes in their type colour
	(the app's dark-theme palette, since the motif sits on an ink panel), one
	concept selected with the pink ring and its edges traced in pink, and one
	task taken by a live agent pulsing green. Pure inline SVG + CSS, no runtime
	deps; motion stops under prefers-reduced-motion (app.css).
-->
<svg viewBox="0 0 640 500" role="img" aria-label="A knowledge graph of linked product concepts, with billing-engine selected">
	<!-- edges: the selected concept's in pink, the rest quiet -->
	<g class="edges">
		<line x1="185" y1="98" x2="425" y2="400" />
		<line x1="128" y1="268" x2="252" y2="352" />
		<line x1="468" y1="270" x2="425" y2="400" />
		<line x1="468" y1="270" x2="578" y2="352" class="typed" />
		<line x1="478" y1="102" x2="592" y2="190" class="pending-edge" />
		<line x1="320" y1="178" x2="185" y2="98" class="sel flow" />
		<line x1="320" y1="178" x2="478" y2="102" class="sel" />
		<line x1="320" y1="178" x2="128" y2="268" class="sel" />
		<line x1="320" y1="178" x2="468" y2="270" class="sel flow d2" />
		<line x1="320" y1="178" x2="252" y2="352" class="sel" />
	</g>

	<!-- edge relation labels -->
	<g class="rels">
		<text x="226" y="124">part_of</text>
		<text x="408" y="128">governed_by</text>
		<text x="398" y="236">depends_on</text>
	</g>

	<!-- nodes -->
	<g class="node selected" transform="translate(320,178)">
		<circle r="26" class="ring" />
		<circle r="17" style="fill: var(--n-feature)" />
		<text y="46">billing-engine</text>
	</g>
	<g class="node" transform="translate(185,98)">
		<circle r="14" style="fill: var(--n-domain)" />
		<text y="-22">billing</text>
	</g>
	<g class="node" transform="translate(478,102)">
		<circle r="10" style="fill: var(--n-constraint)" />
		<text y="-18">rate-limits</text>
	</g>
	<g class="node" transform="translate(128,268)">
		<circle r="10" style="fill: var(--n-decision)" />
		<text y="30">use-postgres</text>
	</g>
	<g class="node" transform="translate(468,270)">
		<circle r="11" style="fill: var(--n-pattern)" />
		<text y="31">webhooks</text>
	</g>
	<g class="node" transform="translate(252,352)">
		<circle r="10" style="fill: var(--n-spec)" />
		<text y="30">ledger-spec</text>
	</g>
	<g class="node" transform="translate(425,400)">
		<circle r="9" style="fill: var(--n-glossary)" />
		<text y="28">invoice</text>
	</g>
	<g class="node task" transform="translate(578,352)">
		<circle r="9" class="pulse" style="fill: var(--n-task)" />
		<text y="28">usage-metering</text>
		<text y="44" class="lane">herdr:meter</text>
	</g>
	<g class="node pending" transform="translate(592,190)">
		<circle r="8" />
		<text y="-16">tax-rules</text>
	</g>
</svg>

<style>
	svg {
		width: 100%;
		height: auto;
		display: block;
		/* the app's dark node palette */
		--n-feature: #4fd39a;
		--n-domain: #78a6ff;
		--n-constraint: #f2787d;
		--n-decision: #f2c14e;
		--n-pattern: #45c8e6;
		--n-spec: #3fd0bd;
		--n-glossary: #f08cbf;
		--n-task: #e0a43a;
		--n-pending: #7f7c75;
		--sel: #f27aa3;
		--live: #b5d94a;
	}

	.edges line {
		stroke: var(--edge);
		stroke-width: 1.5;
	}
	.edges .typed {
		stroke-dasharray: 5 4;
	}
	.edges .sel {
		stroke: var(--sel);
		stroke-width: 2;
	}
	.edges .flow {
		stroke-dasharray: 5 6;
		animation: flow 1.6s linear infinite;
	}
	.edges .flow.d2 {
		animation-delay: -0.8s;
	}
	.edges .pending-edge {
		stroke-dasharray: 2 4;
		stroke-opacity: 0.7;
	}

	.rels text {
		fill: var(--text-dim);
		font: 10px var(--font-mono);
		font-stretch: 85%;
	}

	.node circle {
		stroke: var(--bg);
		stroke-width: 2;
	}
	.node .ring {
		fill: none;
		stroke: var(--sel);
		stroke-width: 2.5;
	}
	.node text {
		fill: var(--text-dim);
		font: 11px var(--font-mono);
		font-stretch: 85%;
		text-anchor: middle;
		paint-order: stroke;
		stroke: var(--bg);
		stroke-width: 4px;
	}
	.node.selected text {
		fill: var(--text);
		font-weight: 700;
	}
	.node .lane {
		fill: var(--live);
		font-size: 10px;
	}
	.node.pending circle {
		fill: var(--bg);
		stroke: var(--n-pending);
		stroke-dasharray: 3 3;
	}
	.node.pending text {
		font-style: italic;
	}

	/* the task a live agent has taken: a green pulse ring */
	.pulse {
		stroke: var(--live) !important;
		stroke-width: 2.5 !important;
		transform-box: fill-box;
		transform-origin: center;
		animation: pulse 2.4s ease-in-out infinite;
	}

	@keyframes flow {
		to {
			stroke-dashoffset: -22;
		}
	}
	@keyframes pulse {
		0%,
		100% {
			transform: scale(1);
		}
		50% {
			transform: scale(1.2);
		}
	}
</style>
