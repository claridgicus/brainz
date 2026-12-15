<script lang="ts">
	// Gource mode (SPEC-CLOUD "Gource mode"; James picked the "Bloom" layout,
	// decision-gource-bloom-layout): the vault as a glowing tree that grows
	// as concepts are created, with agents and people flying to what they
	// touch. Live by default; Replay scrubs the vault's history at 1×–1000×.
	// The history arrives through one `HistorySource` (task_events today, the
	// git commit log later).
	import type { ConceptTypeEntry, GraphNode, GraphPayload } from "@brainz/contracts";
	import { onMount } from "svelte";
	import { radialLayout } from "$lib/graph-radial";
	import { conceptEvents, LivePoller, type GourceEvent, type HistorySource } from "$lib/gource/history";
	import { MARK_DATA_URL } from "$lib/gource/mark";
	import { gourcePalette } from "$lib/gource/palette";
	import { GourceRenderer, VERB, type ActorSprite, type Camera } from "$lib/gource/render";
	import {
		actorAlpha,
		actorHome,
		clockLines,
		easeCamera,
		filterToEpic,
		fitCamera,
		isBeaming,
		isPerson,
		parentMap,
		sceneNodes,
		windows,
	} from "$lib/gource/scene";
	import { SPEEDS, rateLabel, replayRate, shareQuery, windowOf, type GourceMode, type GourceShare, type Speed } from "$lib/gource/share";
	import { buildTimeline, density, initialTaskStates, Playhead, standingClaims } from "$lib/gource/timeline";
	import { axisLabels } from "$lib/gource/scene";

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
		/** Covered (the ego view is open): stop drawing until uncovered. */
		paused?: boolean;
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
	let autoCamera = $state(true);
	let copied = $state(false);
	let recording = $state(false);
	let exportError = $state<string | null>(null);

	let wrap = $state<HTMLDivElement>();
	let canvas = $state<HTMLCanvasElement>();
	let track = $state<HTMLCanvasElement>();
	let width = $state(800);
	let height = $state(600);

	// ------------------------------------------------------------ scene data
	const epics = $derived(graph.nodes.filter((n) => n.type === "epic" && !n.pending).sort((a, b) => a.title.localeCompare(b.title)));
	const scoped = $derived.by(() => {
		const typed = graph.nodes.filter((n) => !n.pending && (enabledTypes === null || enabledTypes.includes(n.type) || n.type === "domain"));
		return filterToEpic(typed, graph.edges, epic);
	});
	const layout = $derived(radialLayout(scoped.nodes, scoped.edges));
	const nodesForScene = $derived<GraphNode[]>(scoped.nodes);
	const palette = $derived(gourcePalette(registry));
	const timeline = $derived(
		buildTimeline({
			nodes: nodesForScene,
			parent: parentMap(layout),
			events: [...conceptEvents(nodesForScene), ...events],
			now: Date.now(),
		}),
	);
	const win = $derived(windowOf({ mode, from: range.from, to: range.to, t: null, speed, follow }, timeline.start, timeline.end));
	let playhead = $derived(new Playhead(timeline, initialTaskStates(nodesForScene, timeline), standingClaims(nodesForScene, timeline)));
	const hist = $derived(density(timeline, 180));
	const actorNames = $derived(timeline.actors);

	let renderer: GourceRenderer | null = null;
	$effect(() => {
		// Read every dependency before the renderer check, so a new layout,
		// filter or palette reloads the scene (the first run has no renderer yet).
		const scene = sceneNodes(layout, nodesForScene);
		const pal = palette;
		const name = vaultName;
		if (!renderer) return;
		renderer.rootLabel = name;
		renderer.setScene(scene, pal);
	});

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
			const known = new Set(graph.nodes.map((n) => n.id));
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
		t = win.from + Math.max(0, Math.min(1, f)) * (win.to - win.from);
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
	/** A recording runs at least this long (a short window holds its last frame), so the file is never empty. */
	const MIN_RECORD_MS = 2500;
	let recordStart = 0;
	function exportVideo() {
		if (!canvas || recording || !canRecord) return;
		exportError = null;
		const stream = canvas.captureStream(30);
		const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
		recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
		const chunks: Blob[] = [];
		recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
		recorder.onstop = () => {
			recording = false;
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

	// ------------------------------------------------------------ camera + input
	let camera: Camera = { x: 0, y: 0, k: 1 };
	let drag: { x: number; y: number; cx: number; cy: number; moved: boolean } | null = null;
	function onPointerDown(e: PointerEvent) {
		drag = { x: e.clientX, y: e.clientY, cx: camera.x, cy: camera.y, moved: false };
		capture(e);
	}
	function onPointerMove(e: PointerEvent) {
		const r = canvas!.getBoundingClientRect();
		if (drag) {
			const dx = e.clientX - drag.x;
			const dy = e.clientY - drag.y;
			if (Math.hypot(dx, dy) > 3) {
				drag.moved = true;
				autoCamera = false;
				camera = { ...camera, x: drag.cx - dx / camera.k, y: drag.cy - dy / camera.k };
			}
			return;
		}
		hoverId = renderer?.pick(e.clientX - r.left, e.clientY - r.top, camera, width, height, playhead) ?? null;
	}
	function onPointerUp(e: PointerEvent) {
		const wasDrag = drag?.moved;
		drag = null;
		if (wasDrag) return;
		const r = canvas!.getBoundingClientRect();
		const id = renderer?.pick(e.clientX - r.left, e.clientY - r.top, camera, width, height, playhead);
		if (id) onselect(id);
	}
	function onWheel(e: WheelEvent) {
		e.preventDefault();
		autoCamera = false;
		const r = canvas!.getBoundingClientRect();
		const sx = e.clientX - r.left - width / 2;
		const sy = e.clientY - r.top - height / 2;
		const k = Math.max(0.003, Math.min(6, camera.k * Math.exp(-e.deltaY * 0.0015)));
		// Keep the point under the cursor fixed.
		const wx = camera.x + sx / camera.k;
		const wy = camera.y + sy / camera.k;
		camera = { x: wx - sx / k, y: wy - sy / k, k };
	}
	function refit() {
		autoCamera = true;
	}

	// ------------------------------------------------------------ frame loop
	const actorPos = new Map<string, { x: number; y: number }>();
	let liveSentence = $state("");
	let frameT = $state(0);
	let counts = $state({ concepts: 0, openTasks: 0, liveLanes: 0 });
	/** Static-layer re-renders so far (perf checks read it off the element). */
	let layerRenders = $state(0);

	onMount(() => {
		if (!canvas || !wrap) return;
		renderer = new GourceRenderer(canvas);
		renderer.rootLabel = vaultName;
		renderer.setScene(sceneNodes(layout, nodesForScene), palette);
		const img = new Image();
		img.src = MARK_DATA_URL;
		renderer.setMark(img);

		const ro = new ResizeObserver(() => {
			if (!wrap || !canvas) return;
			const r = wrap.getBoundingClientRect();
			width = Math.max(1, r.width);
			height = Math.max(1, r.height);
			const dpr = Math.min(2, window.devicePixelRatio || 1);
			canvas.width = Math.round(width * dpr);
			canvas.height = Math.round(height * dpr);
		});
		ro.observe(wrap);
		camera = fitCamera(1, width, height);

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
				if (t >= win.to) {
					playing = false;
					if (recording) finishRecording();
					emitShare();
				}
			}
			const ph = playhead.seek(mode === "live" ? Date.now() : t);
			const w = windows(mode === "live" ? 1 : replayRate(speed));

			// Actors: fly from the vault to what they touch, then hover there.
			const sprites: ActorSprite[] = [];
			for (const name of actorNames) {
				const a = ph.actors.get(name);
				if (!a) continue;
				const alpha = actorAlpha(a, ph.t, w);
				if (alpha <= 0) {
					actorPos.delete(name);
					continue;
				}
				const target = renderer.position(a.target) ?? { x: 0, y: 0 };
				const beaming = isBeaming(a, ph.t, w);
				const home = actorHome(target, name, camera.k, !beaming);
				const cur = actorPos.get(name) ?? { x: 0, y: 0 };
				const f = 1 - Math.pow(0.5, dt / 260);
				const next = { x: cur.x + (home.x - cur.x) * f, y: cur.y + (home.y - cur.y) * f };
				actorPos.set(name, next);
				sprites.push({
					name,
					x: next.x,
					y: next.y,
					beamTo: beaming ? a.target : null,
					verb: beaming ? (VERB[a.lastKind] ?? null) : null,
					alpha,
					person: isPerson(name),
					followed: follow === name,
				});
			}

			// Camera: fit the grown tree (or follow an actor) unless the user took over.
			if (autoCamera) {
				const fit = fitCamera(renderer.extent || 60, width, height);
				const followed = follow ? actorPos.get(follow) : null;
				const target: Camera = followed ? { x: followed.x, y: followed.y, k: Math.max(fit.k, 0.35) } : fit;
				camera = easeCamera(camera, target, dt);
			}

			renderer.draw({
				playhead: ph,
				camera,
				width,
				height,
				actors: sprites,
				pulseWindow: w.pulse,
				hoverId,
				selectedId,
				now,
				burnIn: recording
					? {
							title: clockLines(ph.t).day,
							subtitle: `${clockLines(ph.t).stamp} · ${vaultName}`,
							counters: [
								[String(ph.counts().concepts), "concepts"],
								[String(ph.counts().openTasks), "open tasks"],
								[String(ph.counts().liveLanes), "live lanes"],
							],
						}
					: null,
			});

			// HUD (Svelte state) at a few Hz, not every frame.
			if (now - lastSentenceAt > 250) {
				lastSentenceAt = now;
				frameT = ph.t;
				counts = ph.counts();
				layerRenders = renderer.layerRenders;
				const latest = [...ph.actors.values()].sort((x, y) => y.lastAt - x.lastAt)[0];
				const title = latest ? renderer.node(latest.target)?.title : null;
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
			stopRecording();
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
		const played = timeline.end > timeline.start ? (frameT - timeline.start) / (timeline.end - timeline.start) : 1;
		bins.forEach((v, i) => {
			const bh = Math.max(v > 0 ? 2 : 0, (v / max) * (h - 10));
			g.fillStyle = i / bins.length <= played ? "#6a6863" : "#2b2a28";
			g.fillRect(i * bw + 0.5, h - bh, Math.max(1, bw - 1), bh);
		});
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
	const playFrac = $derived(win.to > win.from ? (Math.min(win.to, Math.max(win.from, frameT)) - win.from) / (win.to - win.from) : 1);
	const trackLabels = $derived(axisLabels(win.from, win.to));
</script>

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
	data-layer-renders={layerRenders}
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
		ondblclick={refit}
	></canvas>

	<div class="clock">
		<b>{mode === "live" ? "Live" : clock.day}</b>
		<span>{clock.stamp}{mode === "replay" ? ` · replay ${speed}× (${rateLabel(speed)})` : ""}</span>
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
						autoCamera = true;
						emitShare();
					}}
					data-testid="gource-follow"
				>
					<option value="">none</option>
					{#each actorNames as a (a)}<option value={a}>{a}</option>{/each}
				</select>
			</label>
			{#if !autoCamera}
				<button type="button" class="hud-btn" onclick={refit}>Fit</button>
			{/if}
		</div>
		{#if historyError}<p class="note">{historyError}</p>{/if}
		{#if exportError}<p class="note err" role="alert">{exportError}</p>{/if}
	</div>

	<div class="counters" aria-hidden="true">
		<div><b>{counts.concepts}</b>concepts</div>
		<div><b>{counts.openTasks}</b>open tasks</div>
		<div class="lv"><b>{counts.liveLanes}</b>live lanes</div>
	</div>

	<div class="visually-hidden" aria-live="polite">{liveSentence}</div>

	<div class="transport">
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
	.hud-btn,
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
	.hud-btn,
	.tool {
		border: 1px solid var(--g-line2);
		border-radius: var(--radius);
		color: var(--g-text);
		background: rgb(11 11 10 / 0.72);
	}
	.hud-btn:hover,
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
