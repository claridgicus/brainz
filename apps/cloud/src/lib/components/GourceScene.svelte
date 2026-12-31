<script lang="ts">
	// Gource mode (SPEC-CLOUD "Gource mode"; decision-gource-sphere): the
	// vault as a navigable 3D sphere of shells (one per hierarchy level the
	// view holds, core outward: epics, domains, features, specs and decisions,
	// tasks and leaves, sub-tasks) that grows and reshapes as
	// concepts are created, with agents and people flying to what they touch.
	// Drag rotates, right-drag pans, scroll flies in through the shells;
	// clicking a concept turns the sphere to face it and lights its links as
	// arcs. Live by default; Replay scrubs the vault's history at 1×–1000×.
	// The history arrives through one `HistorySource` (task_events today, the
	// git commit log later).
	import type { ConceptTypeEntry, Edge, GraphNode, GraphPayload } from "@brainz/contracts";
	import { onMount } from "svelte";
	import { radialLayout } from "#lib/graph-radial.ts";
	import { conceptEvents, LivePoller, type GourceEvent, type HistorySource } from "#lib/gource/history.ts";
	import { gourcePalette } from "#lib/gource/palette.ts";
	import * as THREE from "three";
	import { actorAlpha, actorHome3, clockLines, filterToEpic, followedIds, isBeaming, isPerson, narrowTo, parentMap, VERB, windows } from "#lib/gource/scene.ts";
	import type { ShellInfo } from "#lib/gource/shells.ts";
	import { neighboursOf, sphereLayout } from "#lib/gource/sphere-layout.ts";
	import { SphereRenderer, type SphereActor } from "#lib/gource/sphere-render.ts";
	import { SPEEDS, rateLabel, replayRate, shareQuery, windowOf, type GourceMode, type GourceShare, type Speed } from "#lib/gource/share.ts";
	import { buildTimeline, density, initialTaskStates, Playhead, standingClaims } from "#lib/gource/timeline.ts";
	import { axisLabels } from "#lib/gource/scene.ts";
	import { inDegrees } from "#lib/gource/glimmer.ts";
	import { quietGaps, quietLabel, skipTarget, trackAxis } from "#lib/gource/quiet.ts";

	let {
		graph,
		registry = [],
		enabledTypes = null,
		history,
		vaultName = "Vault",
		selectedId = null,
		initial,
		onselect,
		onsharechange,
		onstale,
		paused = false,
		focusId = null,
		onunfocus,
		knownIds = null,
		iconUrl = null,
	}: {
		graph: GraphPayload;
		registry?: readonly ConceptTypeEntry[];
		/** Types to draw; null = every type. */
		enabledTypes?: readonly string[] | null;
		history: HistorySource;
		vaultName?: string;
		selectedId?: string | null;
		/** The scene state to open with (from the URL). */
		initial: GourceShare;
		onselect: (id: string) => void;
		/** The shareable state changed (mode, window, speed, follow). */
		onsharechange?: (share: GourceShare) => void;
		/** Live mode saw an event for a concept the graph doesn't have yet. */
		onstale?: () => void;
		/** Covered: stop drawing until uncovered. */
		paused?: boolean;
		/** The click view's concept: the sphere faces it and lights its links as arcs. */
		focusId?: string | null;
		/** Esc (or the core button) left the click view. */
		onunfocus?: () => void;
		/** Every concept the vault has (unfiltered), for spotting events about new ones; defaults to `graph`'s. */
		knownIds?: ReadonlyMap<string, unknown> | ReadonlySet<string> | null;
		/** The project's favicon for the centre node; null (or a failed load) shows the vault name. */
		iconUrl?: string | null;
	} = $props();

	// ------------------------------------------------------------ state
	// svelte-ignore state_referenced_locally
	let mode = $state<GourceMode>(initial.mode);
	// svelte-ignore state_referenced_locally
	let speed = $state<Speed>(initial.speed);
	// svelte-ignore state_referenced_locally
	let follow = $state<string | null>(initial.follow);
	let epic = $state<string | null>(null);
	let playing = $state(false);
	/**
	 * Replay playhead (epoch ms); live mode tracks the clock instead. A plain
	 * variable, not state: it changes every frame, and the HUD reads `frameT`
	 * (updated a few times a second) instead.
	 */
	// svelte-ignore state_referenced_locally
	let t: number = initial.t ?? 0;
	// svelte-ignore state_referenced_locally
	let range = $state<{ from: number | null; to: number | null }>({ from: initial.from, to: initial.to });
	let events = $state.raw<GourceEvent[]>([]);
	// svelte-ignore state_referenced_locally
	const poller = new LivePoller(history);
	let historyError = $state<string | null>(null);
	let loaded = $state(false);
	let hoverId = $state<string | null>(null);
	/** The live shell the camera is at (0 = the core one). */
	let shellInView = $state(0);
	/** The live shells, core → surface, as the playhead has them. */
	let shells = $state.raw<readonly ShellInfo[]>([]);
	let copied = $state(false);
	let recording = $state(false);
	let exportError = $state<string | null>(null);

	let wrap = $state<HTMLDivElement>();
	let canvas = $state<HTMLCanvasElement>();
	let overlay = $state<HTMLCanvasElement>();
	let track = $state<HTMLCanvasElement>();
	let width = $state(800);
	let height = $state(600);

	// ------------------------------------------------------------ scene data
	const epics = $derived(graph.nodes.filter((n) => n.type === "epic" && !n.pending).sort((a, b) => a.title.localeCompare(b.title)));
	// The layout never depends on the events: a live poll that only touches known
	// concepts rebuilds the timeline, not the sphere.
	function scopeOf(scope: { nodes: GraphNode[]; edges: Edge[] }) {
		const layout = radialLayout(scope.nodes, scope.edges);
		return { ...scope, layout, parent: parentMap(layout) };
	}
	const timelineOf = (scope: { nodes: GraphNode[]; parent: Map<string, string> }) =>
		buildTimeline({ nodes: scope.nodes, parent: scope.parent, events: [...conceptEvents(scope.nodes), ...events], now: Date.now() });
	/** The view before Follow narrows it (its actors fill the Follow menu). */
	const whole = $derived.by(() => {
		const typed = graph.nodes.filter((n) => !n.pending && (enabledTypes === null || enabledTypes.includes(n.type) || n.type === "domain"));
		return scopeOf(filterToEpic(typed, graph.edges, epic));
	});
	const wholeTimeline = $derived(timelineOf(whole));
	/** What Follow keeps, as one string: an event that adds nothing to it changes nothing downstream. */
	const followKey = $derived(follow ? followedIds(wholeTimeline.stream, standingClaims(whole.nodes, wholeTimeline), whole.parent, follow).join("\n") : "");
	const scoped = $derived(followKey ? scopeOf(narrowTo(whole.nodes, whole.edges, followKey.split("\n"))) : whole);
	const timeline = $derived(scoped === whole ? wholeTimeline : timelineOf(scoped));
	const layout = $derived(scoped.layout);
	const nodesForScene = $derived<GraphNode[]>(scoped.nodes);
	const palette = $derived(gourcePalette(registry));
	const win = $derived(windowOf({ mode, from: range.from, to: range.to, t: null, speed, follow }, timeline.start, timeline.end));
	let playhead = $derived(new Playhead(timeline, initialTaskStates(nodesForScene, timeline), standingClaims(nodesForScene, timeline)));
	/** Replay's quiet stretches: jumped while playing, collapsed on the scrubber. */
	const gaps = $derived(quietGaps(timeline));
	const axis = $derived(trackAxis(win.from, win.to, gaps));
	const hist = $derived(density(timeline, 180, axis));
	const actorNames = $derived(timeline.actors);
	const followable = $derived(wholeTimeline.actors);

	const sphere = $derived(sphereLayout(nodesForScene, scoped.edges, layout));
	/** How many concepts reference each one: its glimmer. */
	const inDegree = $derived(inDegrees(scoped.edges));
	let renderer: SphereRenderer | null = null;
	$effect(() => {
		// Read every dependency before the renderer check, so a new layout,
		// filter or palette reloads the scene (the first run has no renderer yet).
		// A reload never replays the entry intro: that plays once, on mount.
		const points = sphere.points;
		const pal = palette;
		const deg = inDegree;
		const name = vaultName;
		if (!renderer) return;
		renderer.rootLabel = name;
		renderer.setScene(points, pal, deg);
	});

	// The click view: face the concept, light its links (tree links pink).
	const focusLinks = $derived(focusId ? neighboursOf(focusId, scoped.edges) : new Set<string>());
	const focusTree = $derived.by(() => {
		const out = new Set<string>();
		if (!focusId) return out;
		const p = sphere.points.find((x) => x.id === focusId);
		if (p?.parent && p.parent !== "@vault") out.add(p.parent);
		for (const q of sphere.points) if (q.parent === focusId) out.add(q.id);
		return out;
	});
	$effect(() => {
		const id = focusId;
		if (!renderer) return;
		if (id) renderer.face(id);
		else renderer.unfocus();
	});
	/** The entry intro is playing (any input skips it). */
	let introOn = $state(false);
	/** Skip the entry intro; true when there was one to skip (the input is spent on it). */
	function skipIntro(): boolean {
		if (!renderer?.introPlaying) return false;
		renderer.skipIntro();
		introOn = false;
		return true;
	}
	function onKey(e: KeyboardEvent) {
		if (skipIntro() && e.key === "Escape") return void e.preventDefault();
		if (e.key !== "Escape" || !focusId || e.defaultPrevented) return;
		// An open modal owns Escape.
		if (document.querySelector('[aria-modal="true"]')) return;
		e.preventDefault();
		e.stopImmediatePropagation();
		onunfocus?.();
	}
	/** By level, not index: a replay can add a shell after the buttons were last drawn. */
	function flyTo(level: number) {
		if (level === shells.at(-1)?.key && focusId) onunfocus?.();
		renderer?.flyToLevel(level);
	}

	// ------------------------------------------------------------ history
	async function loadHistory(signal: AbortSignal) {
		try {
			const read = await history.readAll(signal);
			events = read.events;
			poller.cursor = read.cursor;
			historyError = null;
		} catch (err) {
			if (!signal.aborted) historyError = "History unavailable: showing concept timestamps only.";
		} finally {
			loaded = true;
		}
	}
	/** Live: pick up what was recorded since the last read. */
	async function poll(signal: AbortSignal) {
		try {
			const read = await poller.poll(signal);
			if (!read) return; // no history yet, or the last read is still in flight
			if (read.reset) {
				poller.cursor = null;
				return void (await loadHistory(signal));
			}
			if (read.events.length === 0) return;
			events = [...events, ...read.events];
			// Stale only when an event names a concept the vault itself doesn't have yet: one
			// hidden by a filter is known, so it mustn't trigger a refetch.
			const known = knownIds ?? new Set(graph.nodes.map((n) => n.id));
			if (read.events.some((e) => !known.has(e.concept))) onstale?.();
		} catch {
			/* keep the last good history; try again next tick */
		}
	}
	onMount(() => {
		const ctl = new AbortController();
		void loadHistory(ctl.signal);
		const timer = setInterval(() => {
			if (mode === "live" && !document.hidden) void poll(ctl.signal);
		}, 4000);
		return () => {
			ctl.abort();
			clearInterval(timer);
		};
	});

	// ------------------------------------------------------------ controls
	/**
	 * Tell the page the shareable state, so the address bar always reopens
	 * this scene (the same window Share range copies). Throttled: browsers cap
	 * history.replaceState (Safari at 100 calls per 10s), and a scrub fires on
	 * every pointer move.
	 */
	let shareTimer: ReturnType<typeof setTimeout> | null = null;
	let shareAt = 0;
	const SHARE_MS = 400;
	function emitShareNow() {
		shareTimer = null;
		shareAt = performance.now();
		const replay = mode === "replay";
		onsharechange?.({ mode, from: replay ? win.from : range.from, to: replay ? win.to : range.to, t: replay ? t : null, speed, follow });
	}
	function emitShare() {
		if (shareTimer) return;
		const wait = Math.max(0, SHARE_MS - (performance.now() - shareAt));
		if (wait === 0) emitShareNow();
		else shareTimer = setTimeout(emitShareNow, wait);
	}
	function setMode(next: GourceMode) {
		mode = next;
		if (next === "replay") {
			t = win.from;
			playing = true;
		} else playing = false;
		emitShare();
	}
	function setSpeed(next: Speed) {
		speed = next;
		emitShare();
	}
	function togglePlay() {
		if (mode === "live") return setMode("replay");
		if (!playing && t >= win.to) t = win.from;
		playing = !playing;
		emitShare();
	}
	function seekFraction(f: number) {
		if (mode === "live") mode = "replay";
		t = axis.toTime(f);
		emitShare();
	}
	let scrubbing = false;
	/** Capture the pointer for a drag; a pointer that isn't active (or a synthetic event) can't be captured, which is fine. */
	function capture(e: PointerEvent) {
		try {
			(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		} catch {
			/* not capturable: the drag still works while the pointer stays over the element */
		}
	}
	function onTrackDown(e: PointerEvent) {
		scrubbing = true;
		capture(e);
		onTrackMove(e);
	}
	function onTrackMove(e: PointerEvent) {
		if (!scrubbing) return;
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		seekFraction((e.clientX - r.left) / r.width);
	}
	function onTrackKey(e: KeyboardEvent) {
		const step = (win.to - win.from) / 100;
		if (e.key === "ArrowRight") (t = Math.min(win.to, t + step), e.preventDefault());
		else if (e.key === "ArrowLeft") (t = Math.max(win.from, t - step), e.preventDefault());
		else if (e.key === "Home") (t = win.from, e.preventDefault());
		else if (e.key === "End") (t = win.to, e.preventDefault());
		else return;
		if (mode === "live") mode = "replay";
		emitShare();
	}

	async function copyShare() {
		const url = new URL(window.location.href);
		const q = shareQuery({ mode: "replay", from: win.from, to: win.to, t, speed, follow });
		const keep = new URLSearchParams(url.search);
		for (const k of ["view", "mode", "from", "to", "t", "speed", "follow"]) keep.delete(k);
		url.search = [keep.toString(), q].filter(Boolean).join("&");
		try {
			await navigator.clipboard.writeText(url.toString());
		} catch {
			window.prompt("Copy this link", url.toString());
		}
		copied = true;
		setTimeout(() => (copied = false), 1600);
	}

	/** Can this browser record the canvas? */
	const canRecord = typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement !== "undefined" && "captureStream" in HTMLCanvasElement.prototype;
	let recorder: MediaRecorder | null = null;
	/** Set when the scene closes mid-recording: the cut-off video is dropped, not downloaded. */
	let discardRecording = false;
	let composite: HTMLCanvasElement | null = null;
	/** A recording runs at least this long (a short window holds its last frame), so the file is never empty. */
	const MIN_RECORD_MS = 2500;
	let recordStart = 0;
	function exportVideo() {
		if (!canvas || recording || !canRecord) return;
		exportError = null;
		// The video is the WebGL scene plus the 2D overlay (labels, actors, HUD), composited each frame.
		composite = document.createElement("canvas");
		composite.width = canvas.width;
		composite.height = canvas.height;
		const stream = composite.captureStream(30);
		const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
		recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
		const chunks: Blob[] = [];
		recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
		recorder.onstop = () => {
			recording = false;
			composite = null;
			if (discardRecording) return;
			const blob = new Blob(chunks, { type: "video/webm" });
			if (blob.size === 0) {
				exportError = "The recording came out empty. Try a longer window or a slower speed.";
				return;
			}
			const a = document.createElement("a");
			a.href = URL.createObjectURL(blob);
			a.download = `brainz-${vaultName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-replay.webm`;
			a.click();
			setTimeout(() => URL.revokeObjectURL(a.href), 5000);
		};
		mode = "replay";
		t = win.from;
		playing = true;
		recording = true;
		recordStart = performance.now();
		recorder.start(250);
	}
	/** Stop now (the Stop button, or leaving the page). */
	function stopRecording() {
		if (!recorder || recorder.state === "inactive") return;
		recorder.requestData();
		recorder.stop();
	}
	/** The replay reached the window's end: stop once the minimum length has been recorded. */
	function finishRecording() {
		const left = MIN_RECORD_MS - (performance.now() - recordStart);
		if (left <= 0) stopRecording();
		else setTimeout(stopRecording, left);
	}

	// ------------------------------------------------------------ navigation
	// Drag rotates the sphere, right-drag (or shift-drag) pans, scroll flies in
	// through the shells toward the pointer; a click (no drag) selects and faces a concept.
	let drag: { x: number; y: number; lx: number; ly: number; pan: boolean; moved: boolean } | null = null;
	/** The press that skipped the intro: its release doesn't select. */
	let swallowUp = false;
	function onPointerDown(e: PointerEvent) {
		if (skipIntro()) swallowUp = true;
		drag = { x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, pan: e.button === 2 || e.shiftKey, moved: false };
		capture(e);
	}
	function onPointerMove(e: PointerEvent) {
		const r = canvas!.getBoundingClientRect();
		if (drag) {
			if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 3) drag.moved = true;
			if (drag.moved) {
				const dx = e.clientX - drag.lx, dy = e.clientY - drag.ly;
				if (drag.pan) renderer?.panBy(dx, dy);
				else renderer?.rotateBy(dx, dy);
			}
			drag.lx = e.clientX;
			drag.ly = e.clientY;
			return;
		}
		hoverId = renderer?.pick(e.clientX - r.left, e.clientY - r.top, playhead) ?? null;
	}
	function onPointerUp(e: PointerEvent) {
		const wasDrag = drag?.moved;
		drag = null;
		if (swallowUp) return void (swallowUp = false);
		if (wasDrag) return;
		const r = canvas!.getBoundingClientRect();
		const id = renderer?.pick(e.clientX - r.left, e.clientY - r.top, playhead);
		if (id) onselect(id);
	}
	function onWheel(e: WheelEvent) {
		e.preventDefault();
		skipIntro();
		if (!renderer || !canvas) return;
		// Fly toward the pointer: the point under it (the hovered concept, else the shell
		// it's over) holds its place on screen. Only the depth buttons, Esc and a click recentre.
		const r = canvas.getBoundingClientRect();
		renderer.zoomBy(e.deltaY, renderer.anchorAt(e.clientX - r.left, e.clientY - r.top, hoverId));
	}

	// ------------------------------------------------------------ frame loop
	const actorPos = new Map<string, THREE.Vector3>();
	let liveSentence = $state("");
	let frameT = $state(0);
	let counts = $state({ concepts: 0, openTasks: 0, liveLanes: 0 });
	/** Frames drawn so far (perf checks read it off the element). */
	let framesDrawn = $state(0);
	/** The "… 3 quiet days …" note after a replay jumps a quiet stretch, and until when it shows. */
	let quietNote = $state<string | null>(null);
	let quietUntil = 0;

	onMount(() => {
		if (!canvas || !wrap || !overlay) return;
		renderer = new SphereRenderer(canvas, overlay);
		// For the bench and perf checks: the renderer, reachable from the scene element.
		Object.defineProperty(wrap, "gourceRenderer", { value: renderer, configurable: true });
		renderer.rootLabel = vaultName;
		renderer.setScene(sphere.points, palette, inDegree);
		// Compile the shaders off the main thread where the browser can; the first frame (and
		// the entry intro's clock) waits for it, so opening Gource doesn't hitch.
		void renderer.warm();
		// The centre is the vault's project: its favicon, else the vault name (decision-vault-core-favicon-or-name).
		if (iconUrl) {
			const img = new Image();
			img.decoding = "async";
			img.onload = () => renderer?.setCore(img);
			img.src = iconUrl;
		}
		// The entry intro (core, then the shells outward, then the links): once per
		// mount, so switching to Gource or loading into it plays it and a poll's
		// refresh doesn't. Reduced motion has none (and a still glimmer).
		const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
		renderer.reducedMotion = reduce?.matches ?? false;
		renderer.startIntro(performance.now());
		introOn = renderer.introPlaying;
		// A ?focus= entry ends facing the concept: the turn runs under the intro.
		if (focusId) renderer.face(focusId);

		const ro = new ResizeObserver(() => {
			if (!wrap || !renderer) return;
			const r = wrap.getBoundingClientRect();
			width = Math.max(1, r.width);
			height = Math.max(1, r.height);
			renderer.resize(width, height, Math.min(2, window.devicePixelRatio || 1));
		});
		ro.observe(wrap);

		let last = performance.now();
		let raf = 0;
		let lastSentenceAt = 0;
		const frame = (now: number) => {
			raf = requestAnimationFrame(frame);
			const dt = Math.min(100, now - last);
			last = now;
			if (document.hidden || paused || !renderer) return;

			// Advance time (a replay's playhead always sits inside its window).
			if (mode === "live") t = Date.now();
			else if (t < win.from || t > win.to) t = Math.max(win.from, Math.min(win.to, t));
			else if (playing) {
				t = Math.min(win.to, t + dt * replayRate(speed));
				// Quiet stretches aren't played as empty time: linger, then jump to just before the next event.
				const jump = skipTarget(gaps, t, replayRate(speed));
				if (jump) {
					t = Math.min(win.to, jump.to);
					quietNote = `… ${quietLabel(jump.quiet)} …`;
					quietUntil = now + 1400;
				}
				if (t >= win.to) {
					playing = false;
					if (recording) finishRecording();
					emitShare();
				}
			}
			const ph = playhead.seek(mode === "live" ? Date.now() : t);
			if (quietNote && (now > quietUntil || mode === "live")) quietNote = null;
			const w = windows(mode === "live" ? 1 : replayRate(speed));

			// Actors: fly from the vault to what they touch, then hover there.
			const sprites: SphereActor[] = [];
			const tp = new THREE.Vector3();
			for (const name of actorNames) {
				const a = ph.actors.get(name);
				if (!a) continue;
				const alpha = actorAlpha(a, ph.t, w);
				if (alpha <= 0) {
					actorPos.delete(name);
					continue;
				}
				const target = renderer.worldPos(a.target, tp) ?? tp.set(0, 0, 0);
				const beaming = isBeaming(a, ph.t, w);
				const [hx, hy, hz] = actorHome3(target, name, !beaming);
				const cur = actorPos.get(name) ?? new THREE.Vector3();
				const f = 1 - Math.pow(0.5, dt / 260);
				cur.set(cur.x + (hx - cur.x) * f, cur.y + (hy - cur.y) * f, cur.z + (hz - cur.z) * f);
				actorPos.set(name, cur);
				sprites.push({
					name,
					pos: cur,
					beamTo: beaming ? a.target : null,
					verb: beaming ? (VERB[a.lastKind] ?? null) : null,
					alpha,
					person: isPerson(name),
					followed: follow === name,
				});
			}
			renderer.follow(follow ? (actorPos.get(follow) ?? null) : null, dt);

			renderer.draw(
				{
					playhead: ph,
					actors: sprites,
					pulseWindow: w.pulse,
					hoverId,
					selectedId,
					focusId,
					now,
					burnIn: recording
						? {
								title: clockLines(ph.t).day,
								subtitle: `${clockLines(ph.t).stamp} · ${vaultName}`,
								note: quietNote,
						counters: [
									[String(ph.counts().concepts), "concepts"],
									[String(ph.counts().openTasks), "open tasks"],
									[String(ph.counts().liveLanes), "live lanes"],
								],
							}
						: null,
				},
				dt,
				focusLinks,
				focusTree,
			);
			if (recording && composite && canvas && overlay) {
				const g = composite.getContext("2d")!;
				g.drawImage(canvas, 0, 0, composite.width, composite.height);
				g.drawImage(overlay, 0, 0, composite.width, composite.height);
			}

			// HUD (Svelte state) at a few Hz, not every frame.
			if (now - lastSentenceAt > 250) {
				lastSentenceAt = now;
				frameT = ph.t;
				counts = ph.counts();
				framesDrawn = renderer.frames;
				// Keep canvas labels and actor tags out of the HUD's boxes.
				if (wrap) {
					const base = wrap.getBoundingClientRect();
					renderer.avoid = [...wrap.querySelectorAll<HTMLElement>("[data-hud]")].map((el) => {
						const r = el.getBoundingClientRect();
						return { x: r.left - base.left - 4, y: r.top - base.top - 4, w: r.width + 8, h: r.height + 8 };
					});
				}
				shellInView = renderer.shellInView();
				shells = renderer.shells();
				if (introOn && !renderer.introPlaying) introOn = false;
				const latest = [...ph.actors.values()].sort((x, y) => y.lastAt - x.lastAt)[0];
				const title = latest ? renderer.point(latest.target)?.title : null;
				liveSentence = latest && title ? `${latest.name} ${VERB[latest.lastKind] ?? "touched"} ${title}` : "";
			}
		};
		raf = requestAnimationFrame(frame);
		return () => {
			cancelAnimationFrame(raf);
			ro.disconnect();
			// A share update still pending must not write ?view=gource back after Gource closes.
			if (shareTimer) clearTimeout(shareTimer);
			shareTimer = null;
			discardRecording = true;
			stopRecording();
			renderer?.dispose();
			renderer = null;
		};
	});

	// ------------------------------------------------------------ scrubber histogram
	$effect(() => {
		const c = track;
		if (!c) return;
		const { counts: bins, decisions } = hist;
		const rect = c.getBoundingClientRect();
		const w = Math.max(1, rect.width);
		const h = Math.max(1, rect.height);
		const dpr = Math.min(2, window.devicePixelRatio || 1);
		c.width = Math.round(w * dpr);
		c.height = Math.round(h * dpr);
		const g = c.getContext("2d");
		if (!g) return;
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.clearRect(0, 0, w, h);
		const max = Math.max(1, ...bins);
		const bw = w / bins.length;
		const played = axis.toFrac(frameT);
		bins.forEach((v, i) => {
			const bh = Math.max(v > 0 ? 2 : 0, (v / max) * (h - 10));
			g.fillStyle = i / bins.length <= played ? "#6a6863" : "#2b2a28";
			g.fillRect(i * bw + 0.5, h - bh, Math.max(1, bw - 1), bh);
		});
		// Collapsed quiet stretches: a narrow band with a broken-axis mark (//).
		g.strokeStyle = "#6a6863";
		g.lineWidth = 1;
		for (const c of axis.collapsed) {
			const x0 = c.f0 * w;
			const x1 = Math.max(x0 + 3, c.f1 * w);
			g.fillStyle = "rgba(43,42,40,0.55)";
			g.fillRect(x0, h - 12, x1 - x0, 12);
			const mid = (x0 + x1) / 2;
			g.beginPath();
			for (const dx of [-1.5, 1.5]) {
				g.moveTo(mid + dx - 2, h - 2);
				g.lineTo(mid + dx + 2, h - 10);
			}
			g.stroke();
		}
		// Decision ticks: one per pixel column at most, so a busy vault reads as ticks, not a band.
		g.fillStyle = "rgba(242,193,78,0.8)";
		const ticked = new Set<number>();
		for (const f of decisions) {
			const x = Math.round(f * w);
			if (ticked.has(x) || ticked.has(x - 1) || ticked.has(x + 1)) continue;
			ticked.add(x);
			g.fillRect(x, 0, 1, 5);
		}
	});

	const clock = $derived(clockLines(frameT || Date.now()));
	const playFrac = $derived(win.to > win.from ? axis.toFrac(Math.min(win.to, Math.max(win.from, frameT))) : 1);
	const trackLabels = $derived(axisLabels(win.from, win.to, axis.toTime));
</script>

<svelte:window onkeydowncapture={onKey} />

<div
	class="gource"
	bind:this={wrap}
	data-testid="gource-scene"
	data-mode={mode}
	data-loaded={loaded ? "true" : "false"}
	data-playing={playing ? "true" : "false"}
	data-concepts={counts.concepts}
	data-open-tasks={counts.openTasks}
	data-live-lanes={counts.liveLanes}
	data-t={Math.round(frameT)}
	data-frames={framesDrawn}
	data-focus={focusId ?? ""}
	data-shell={shellInView}
	data-shells={shells.length}
	data-intro={introOn ? "true" : "false"}
	role="region"
	aria-label="Gource view of {vaultName}: {counts.concepts} concepts, {counts.openTasks} open tasks, {counts.liveLanes} live lanes"
>
	<canvas
		bind:this={canvas}
		class:hovering={hoverId !== null}
		aria-hidden="true"
		onpointerdown={onPointerDown}
		onpointermove={onPointerMove}
		onpointerup={onPointerUp}
		onpointerleave={() => (hoverId = null)}
		onwheel={onWheel}
		oncontextmenu={(e) => e.preventDefault()}
	></canvas>
	<canvas class="overlay" bind:this={overlay} aria-hidden="true"></canvas>

	<div class="depth" role="group" aria-label="Fly to a shell" data-hud>
		{#each shells.map((s, i) => ({ ...s, i })).reverse() as { key, name, i } (key)}
			<button type="button" class:on={shellInView === i} aria-pressed={shellInView === i} onclick={() => flyTo(key)} data-testid="gource-shell-{i}">{name}</button>
		{/each}
	</div>
	<p class="navhint" aria-hidden="true" data-hud>drag rotate · right-drag pan · scroll fly in</p>

	<div class="clock" data-hud>
		<b>{mode === "live" ? "Live" : clock.day}</b>
		<span>{clock.stamp}{mode === "replay" ? ` · replay ${speed}× (${rateLabel(speed)})` : ""}</span>
		{#if quietNote}<em class="quiet" data-testid="gource-quiet">{quietNote}</em>{/if}
		<div class="hud-row">
			<div class="seg" role="group" aria-label="Gource mode">
				<button type="button" class:on={mode === "live"} aria-pressed={mode === "live"} onclick={() => setMode("live")} data-testid="gource-live"
					><i class="live-dot"></i>Live</button
				>
				<button type="button" class:on={mode === "replay"} aria-pressed={mode === "replay"} onclick={() => setMode("replay")} data-testid="gource-replay"
					>Replay</button
				>
			</div>
			{#if epics.length > 0}
				<label class="pick">
					<span>Epic</span>
					<select value={epic ?? ""} onchange={(e) => (epic = e.currentTarget.value || null)} data-testid="gource-epic">
						<option value="">all</option>
						{#each epics as e (e.id)}<option value={e.id}>{e.title}</option>{/each}
					</select>
				</label>
			{/if}
			<label class="pick">
				<span>Follow</span>
				<select
					value={follow ?? ""}
					onchange={(e) => {
						follow = e.currentTarget.value || null;
						emitShare();
					}}
					data-testid="gource-follow"
				>
					<option value="">none</option>
					{#each followable as a (a)}<option value={a}>{a}</option>{/each}
				</select>
			</label>
		</div>
		<dl class="shellkey" aria-label="Shells, from the centre out" data-testid="gource-shellkey">
			<div><dt>·</dt><dd>vault</dd></div>
			{#each shells as s (s.key)}
				<div><dt>{s.count}</dt><dd>{s.count === 1 ? s.one : s.holds}</dd></div>
			{/each}
		</dl>
		{#if historyError}<p class="note">{historyError}</p>{/if}
		{#if exportError}<p class="note err" role="alert">{exportError}</p>{/if}
	</div>

	<div class="counters" aria-hidden="true" data-hud>
		<div><b>{counts.concepts}</b>concepts</div>
		<div><b>{counts.openTasks}</b>open tasks</div>
		<div class="lv"><b>{counts.liveLanes}</b>live lanes</div>
	</div>

	<div class="visually-hidden" aria-live="polite">{liveSentence}</div>

	<div class="transport" data-hud>
		<button type="button" class="tbtn" onclick={togglePlay} aria-label={mode === "live" ? "Replay history" : playing ? "Pause" : "Play"} data-testid="gource-play">
			{#if mode === "live" || !playing}
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 2.5v11l9-5.5z" fill="currentColor" /></svg>
			{:else}
				<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 2.5h3v11H4zM9 2.5h3v11H9z" fill="currentColor" /></svg>
			{/if}
		</button>
		<div class="speed" role="group" aria-label="Replay speed">
			{#each SPEEDS as s (s)}
				<button type="button" class:on={speed === s} aria-pressed={speed === s} onclick={() => setSpeed(s)} title="{s}×: {rateLabel(s)} of history per second">{s}×</button>
			{/each}
		</div>
		<div
			class="track"
			role="slider"
			tabindex="0"
			aria-label="Replay position"
			aria-valuemin={win.from}
			aria-valuemax={win.to}
			aria-valuenow={Math.round(frameT)}
			aria-valuetext={`${clock.stamp}`}
			onpointerdown={onTrackDown}
			onpointermove={onTrackMove}
			onpointerup={() => (scrubbing = false)}
			onkeydown={onTrackKey}
			data-testid="gource-track"
		>
			<canvas bind:this={track}></canvas>
			<span class="head" style="left:{playFrac * 100}%"></span>
			<div class="tlabels">{#each trackLabels as l, i (i)}<span>{l}</span>{/each}</div>
		</div>
		<button type="button" class="tool" onclick={copyShare} data-testid="gource-share">{copied ? "Copied" : "Share range"}</button>
		{#if recording}
			<button type="button" class="tool rec" onclick={stopRecording}>Stop recording</button>
		{:else}
			<button
				type="button"
				class="tool"
				onclick={exportVideo}
				disabled={!canRecord}
				title={canRecord ? "Record this replay window as a .webm video" : "This browser can't record the canvas"}
				data-testid="gource-export">Export video</button
			>
		{/if}
	</div>
</div>

<style>
	/* The scene is always Autopsy Plate's dark theme, whatever the app theme. */
	.gource {
		--g-text: #f1f0ec;
		--g-dim: #a6a39c;
		--g-faint: #8d8a84;
		--g-line: #2b2a28;
		--g-line2: #6a6863;
		--g-live: #b5d94a;
		--g-accent: #f27aa3;
		position: absolute;
		inset: 0;
		overflow: hidden;
		background: #070707;
		color: var(--g-text);
	}
	canvas {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		display: block;
		touch-action: none;
		cursor: grab;
	}
	canvas.hovering {
		cursor: pointer;
	}
	canvas.overlay {
		pointer-events: none;
	}
	.shellkey {
		margin: 12px 0 0;
		padding: 8px 10px;
		width: max-content;
		border: 1px solid var(--g-line);
		border-radius: var(--radius);
		background: rgb(11 11 10 / 0.96);
		font: 500 10.5px/1.7 var(--font-mono);
		font-stretch: 85%;
		color: var(--g-dim);
	}
	.shellkey div {
		display: flex;
		gap: 8px;
	}
	.shellkey dt {
		color: var(--g-text);
		min-width: 4ch;
		text-align: right;
	}
	.shellkey dd {
		margin: 0;
	}
	.depth {
		position: absolute;
		right: 22px;
		top: 128px;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.depth button {
		font: 700 10px/1 var(--font-sans);
		letter-spacing: 0.06em;
		text-transform: uppercase;
		padding: 7px 9px;
		border: 1px solid var(--g-line2);
		border-radius: var(--radius);
		color: var(--g-dim);
		background: rgb(11 11 10 / 0.72);
		text-align: right;
		cursor: pointer;
	}
	.depth button.on {
		background: var(--g-text);
		color: #0b0b0a;
	}
	.navhint {
		position: absolute;
		right: 22px;
		top: 100px;
		margin: 0;
		font: 500 10.5px/1.3 var(--font-mono);
		font-stretch: 85%;
		color: var(--g-faint);
		text-shadow: 0 0 6px #070707;
		pointer-events: none;
	}
	.clock {
		position: absolute;
		left: 24px;
		top: 20px;
		font: 500 11px/1.3 var(--font-mono);
		font-stretch: 85%;
		color: var(--g-dim);
		pointer-events: none;
	}
	.clock b {
		text-shadow: 0 0 12px #070707, 0 0 4px #070707;
		display: block;
		font: 850 54px/0.86 var(--font-sans);
		font-stretch: 62%;
		text-transform: uppercase;
		color: var(--g-text);
	}
	.clock > span {
		display: block;
		margin-top: 8px;
		font-size: 13px;
	}
	/* The quiet-stretch jump ("… 3 quiet days …"): brief, in the accent, fading out. */
	.clock .quiet {
		display: block;
		margin-top: 4px;
		font: italic 500 12px/1.3 var(--font-mono);
		font-stretch: 85%;
		color: var(--g-accent);
		text-shadow: 0 0 6px #070707;
		animation: quiet-fade 1.4s ease-out forwards;
	}
	@keyframes quiet-fade {
		0%,
		60% {
			opacity: 1;
		}
		100% {
			opacity: 0;
		}
	}
	.hud-row {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin-top: 14px;
		pointer-events: auto;
	}
	.note {
		margin: 10px 0 0;
		color: var(--g-faint);
		font-size: 11px;
	}
	.note.err {
		color: #f2787d;
	}
	.seg,
	.speed {
		display: inline-flex;
		border: 1px solid var(--g-line2);
		border-radius: var(--radius);
		background: rgb(11 11 10 / 0.72);
	}
	.seg button,
	.speed button,
	.tool {
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		padding: 9px 10px;
		color: var(--g-dim);
		background: transparent;
		border: 0;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.speed button {
		font: 500 11px/1 var(--font-mono);
		font-stretch: 85%;
		text-transform: none;
		letter-spacing: 0;
		padding: 10px 8px;
	}
	.seg button + button,
	.speed button + button {
		border-left: 1px solid var(--g-line2);
	}
	.seg button.on,
	.speed button.on {
		background: var(--g-text);
		color: #0b0b0a;
	}
	.live-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--g-live);
		box-shadow: 0 0 0 3px rgb(181 217 74 / 0.14);
	}
	.pick {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		border: 1px solid var(--g-line2);
		border-radius: var(--radius);
		background: rgb(11 11 10 / 0.72);
		padding: 0 8px;
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--g-dim);
	}
	.pick select {
		font: 500 12px/1 var(--font-sans);
		color: var(--g-text);
		background: transparent;
		border: 0;
		padding: 8px 0;
		max-width: 180px;
		cursor: pointer;
	}
	.pick select option {
		background: #181817;
	}
	.tool {
		border: 1px solid var(--g-line2);
		border-radius: var(--radius);
		color: var(--g-text);
		background: rgb(11 11 10 / 0.72);
	}
	.tool:hover:not(:disabled),
	.seg button:hover:not(.on),
	.speed button:hover:not(.on) {
		color: var(--g-text);
		background: #242422;
	}
	.tool:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.tool.rec {
		border-color: var(--g-accent);
		color: var(--g-accent);
	}
	.counters {
		position: absolute;
		right: 22px;
		top: 22px;
		display: flex;
		border: 1px solid var(--g-line);
		border-radius: var(--radius);
		background: rgb(11 11 10 / 0.72);
		font: 500 11px/1.3 var(--font-mono);
		font-stretch: 85%;
		color: var(--g-dim);
		pointer-events: none;
	}
	.counters div {
		padding: 8px 12px;
	}
	.counters div + div {
		border-left: 1px solid var(--g-line);
	}
	.counters b {
		display: block;
		font: 800 24px/1 var(--font-sans);
		font-stretch: 70%;
		color: var(--g-text);
		margin-bottom: 4px;
		font-variant-numeric: tabular-nums;
	}
	.counters .lv b {
		color: var(--g-live);
	}
	.transport {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 0;
		height: 78px;
		display: flex;
		align-items: center;
		gap: 14px;
		padding: 0 20px;
		background: linear-gradient(transparent, rgb(7 7 7 / 0.92) 40%);
	}
	.tbtn {
		width: 34px;
		height: 34px;
		flex: none;
		display: grid;
		place-items: center;
		border: 1px solid var(--g-line2);
		border-radius: var(--radius);
		color: var(--g-text);
		background: transparent;
		cursor: pointer;
	}
	.speed,
	.tool {
		flex: none;
	}
	.track {
		flex: 1;
		min-width: 80px;
		position: relative;
		height: 34px;
		cursor: pointer;
		touch-action: none;
	}
	.track canvas {
		cursor: pointer;
	}
	.track .head {
		position: absolute;
		top: 0;
		bottom: 0;
		width: 2px;
		margin-left: -1px;
		background: var(--g-accent);
		pointer-events: none;
	}
	.track .head::before {
		content: "";
		position: absolute;
		top: 0;
		left: -4px;
		border: 5px solid transparent;
		border-top-color: var(--g-accent);
	}
	.tlabels {
		position: absolute;
		left: 0;
		right: 0;
		bottom: -14px;
		display: flex;
		justify-content: space-between;
		font: 500 10px/1 var(--font-mono);
		font-stretch: 85%;
		color: var(--g-faint);
		pointer-events: none;
	}
	@media (max-width: 860px) {
		.navhint {
			display: none;
		}
		/* Beside the counters, clear of the wrapped transport at the foot. */
		.depth {
			top: 150px;
			right: 12px;
		}
		.shellkey {
			display: none;
		}
		.clock {
			left: 14px;
			top: 14px;
			right: 14px;
		}
		.clock b {
			font-size: 38px;
		}
		/* Under the HUD controls, clear of the wrapped transport at the foot. */
		.counters {
			top: 150px;
			left: 14px;
			right: auto;
		}
		.counters div {
			padding: 6px 9px;
		}
		.counters b {
			font-size: 18px;
		}
		.transport {
			flex-wrap: wrap;
			height: auto;
			padding: 10px 12px 22px;
			gap: 10px;
		}
		.track {
			flex: 1 0 100%;
			order: 5;
		}
	}
</style>
