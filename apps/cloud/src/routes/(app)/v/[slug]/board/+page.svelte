<script lang="ts">
	import Icon from "#lib/components/Icon.svelte";
	// Real-time Kanban board over the vault's task-type concepts.
	// Columns Open · Taken · Done (or swimlanes when grouped by concept /
	// priority / owner; grouped by epic, each epic swimlane keeps the three
	// status columns). Polls GET /tasks every 4s and diff-animates; card
	// moves issue take/complete/reopen mutations with an optimistic update.
	import type { ApiConcept, GraphNode, GraphPayload, TaskDecisionsResponse, TaskMeta, TaskStatus } from "@brainz/contracts";
	import { ApiError, createApi, roleOf } from "#lib/api.ts";
	import { TYPE_PAINT, typeColorsFromRegistry } from "#lib/graph-data.ts";
	import ConceptPanel from "#lib/components/ConceptPanel.svelte";
	import Mark from "#lib/components/Mark.svelte";
	import { usePrefs } from "#lib/prefs.ts";
	import { NOT_ACCESSED_DAY_OPTIONS, notAccessedFilter } from "#lib/last-accessed.ts";
	import { onMount } from "svelte";
	import {
		type EpicLane,
		type GroupBy,
		type Lane,
		NO_EPIC,
		computeEpicLanes,
		cardTags,
		isLiveClaim,
		lanePillTitle,
		withPolledTask,
		computeLanes,
		epicIdsIn,
		laneBadgeOf,
		hasLaneMiss,
		hasTaskMiss,
		nearestEpicOf,
		orphanTasks,
		planEpicReparent,
		scopeTasks,
		statusOf as laneStatusOf,
		titleForIn,
		toggleCollapsed,
		visibleStatuses,
		withEpicReparent,
		cardMoves,
		hasCustomWorkflow,
		stateOf,
	} from "./board-lanes";

	let { data } = $props();
	const api = createApi(fetch);
	const vault = $derived(data.vault);
	/** Viewers watch the board live but can't move cards (server enforces too). */
	const canEdit = $derived(roleOf(data.vault) !== "viewer");

	// svelte-ignore state_referenced_locally
	let tasks = $state<TaskMeta[]>(data.tasks);
	// svelte-ignore state_referenced_locally
	let graph = $state<GraphPayload>(data.graph);
	/** The vault's task workflow (SPEC.md "Task workflows"); a custom one gives Status its own columns. */
	// svelte-ignore state_referenced_locally
	let workflow = $state(data.workflow);
	const customFlow = $derived(hasCustomWorkflow(workflow) ? workflow : null);
	/** The vault's type colours, so the concept panel matches the graph. */
	const typeColors = $derived(typeColorsFromRegistry(graph.types));
	$effect(() => {
		tasks = data.tasks;
		graph = data.graph;
		workflow = data.workflow;
	});

	const statusOf = laneStatusOf;
	const titleFor = (id: string): string => titleForIn(graph, id);

	// ------------------------------------------------------------- grouping
	// Grouping/lane derivation is pure (./board-lanes) so it can be unit-tested.
	const GROUPS: [GroupBy, string][] = [
		["status", "Status"],
		["epic", "Epic"],
		["concept", "Concept"],
		["priority", "Priority"],
		["takenBy", "Owner"],
	];
	// `?group=epic` (etc.) opens the board pre-grouped, so other views can link
	// here; otherwise the account's last choice (a view preference, #lib/prefs).
	const prefs = usePrefs();
	// svelte-ignore state_referenced_locally
	let groupBy = $state<GroupBy>(
		GROUPS.find(([g]) => g === data.group)?.[0] ?? prefs.get("board.groupBy") ?? "status",
	);
	function chooseGroup(g: GroupBy): void {
		groupBy = g;
		if (g === "status") prefs.remove("board.groupBy");
		else prefs.set("board.groupBy", g);
	}
	// `?scope=<id>` (the feature tree's "Show on board") narrows the board to
	// that concept's subtree; moves still act on the full pile.
	const scope = $derived(data.scope ?? null);
	// "Not accessed in N days" (SPEC.md "Last accessed"): null = every task.
	// Never-accessed tasks count as not accessed.
	let notAccessedDays = $state<number | null>(null);
	// "Show done": done tasks (and the Done column) are hidden by default; the
	// choice is an account view preference, per vault. The epic lanes' progress
	// counts done tasks, so they are fetched there too, just not shown.
	// svelte-ignore state_referenced_locally
	let showDone = $state(prefs.get("board.showDone", vault.id) === true);
	$effect.pre(() => {
		showDone = prefs.get("board.showDone", vault.id) === true;
	});
	function toggleDone() {
		showDone = !showDone;
		if (showDone) prefs.set("board.showDone", true, vault.id);
		else prefs.remove("board.showDone", vault.id);
	}
	/** Whether the pile (and graph) must include done tasks right now. */
	const needDone = $derived(showDone || groupBy === "epic");
	const columns = $derived(visibleStatuses(showDone));
	/** The filter's "now", re-read every minute so the cutoff doesn't go stale (Date.now() alone isn't reactive). */
	let clockNow = $state(Date.now());
	onMount(() => {
		const tick = setInterval(() => (clockNow = Date.now()), 60_000);
		return () => clearInterval(tick);
	});
	// "Show orphans" (SPEC.md "Orphan guard"): only tasks linked to nothing.
	let showOrphans = $state(false);
	const shown = $derived.by((): TaskMeta[] =>
		orphanTasks(scopeTasks(tasks, graph, scope), graph, showOrphans).filter(
			notAccessedFilter(notAccessedDays, notAccessedDays === null ? 0 : clockNow),
		),
	);
	/** The cards on screen (the count): done ones only with "Show done". */
	const shownCards = $derived(showDone ? shown : shown.filter((t) => statusOf(t) !== "done"));
	const lanes = $derived.by((): Lane[] => computeLanes(shown, graph, groupBy, { showDone, workflow }));
	// Scoped, empty epic lanes outside the subtree are noise: keep the lanes
	// with tasks (and the scope's own lane, if it is an epic).
	const epicLanes = $derived.by((): EpicLane[] =>
		groupBy === "epic"
			? computeEpicLanes(shown, graph).filter(
					(l) => !scope || l.rollup.total > 0 || l.id === scope,
				)
			: [],
	);

	// Collapsed epic lanes, remembered per vault (an account view preference).
	// svelte-ignore state_referenced_locally
	let collapsed = $state<Set<string>>(new Set(prefs.get("board.epicCollapsed", vault.id) ?? []));
	function toggleLane(id: string) {
		collapsed = toggleCollapsed(collapsed, id);
		if (collapsed.size === 0) prefs.remove("board.epicCollapsed", vault.id);
		else prefs.set("board.epicCollapsed", [...collapsed].sort(), vault.id);
	}

	// ------------------------------------------------------------ real-time
	// Tasks poll fast (4s) for a live pile; the concept graph — the source of
	// lane labels and card-detail titles — is refreshed on a much lower cadence
	// (every GRAPH_EVERY task ticks ≈ 24s) so a renamed concept surfaces without
	// a full reload, without thrashing. A "lane miss" (a task references a
	// concept id absent from the current graph) forces an immediate refresh.
	const POLL_MS = 4000;
	const GRAPH_EVERY = 6; // 6 × 4s = 24s graph cadence
	let polling = $state(true);
	let tick = 0;
	let graphInFlight = false;

	async function refreshGraph() {
		if (graphInFlight) return;
		graphInFlight = true;
		const includeDone = needDone;
		try {
			const next = await api.graph(vault.id, { includeDone });
			// Only reassign on an actual change so the lanes/cards don't re-render
			// needlessly (labels/titles read straight off this reactive state).
			// A payload fetched before a "Show done" flip is stale: dropped.
			if (includeDone === needDone && JSON.stringify(next) !== JSON.stringify(graph)) graph = next;
		} catch {
			/* keep the last good graph */
		} finally {
			graphInFlight = false;
		}
	}

	async function poll() {
		if (!polling) return;
		const includeDone = needDone;
		try {
			const pile = await api.taskPile(vault.id, { includeDone });
			const next = pile.tasks;
			// Only replace when something actually changed (avoids re-anim churn),
			// and not with a pile fetched before a "Show done" flip.
			if (includeDone === needDone && JSON.stringify(next) !== JSON.stringify(tasks)) tasks = next;
			if (JSON.stringify(pile.workflow) !== JSON.stringify(workflow)) workflow = pile.workflow;
		} catch {
			/* keep the last good pile */
		}
		// Low-cadence graph refresh, or immediately if the pile now references a
		// concept the current graph doesn't know about (stale lane labels). SSR
		// already loaded the graph, so count first — the first periodic refresh
		// lands at GRAPH_EVERY ticks, not on the very next poll.
		tick++;
		// The epic lanes need each task's edges, so a task the graph hasn't seen
		// yet (just created) is a miss there too.
		if (
			tick % GRAPH_EVERY === 0 ||
			hasLaneMiss(tasks, graph) ||
			(groupBy === "epic" && hasTaskMiss(tasks, graph))
		)
			void refreshGraph();
	}
	// The iteration and epic pickers need JS: disabled until hydrated so an
	// early change is never silently dropped.
	let hydrated = $state(false);
	// Done tasks switched in or out: fetch the pile and graph now, not next tick.
	// svelte-ignore state_referenced_locally
	let fetchedDone = needDone;
	$effect(() => {
		if (needDone === fetchedDone) return;
		fetchedDone = needDone;
		void poll();
		void refreshGraph();
	});
	onMount(() => {
		hydrated = true;
		const timer = setInterval(poll, POLL_MS);
		return () => clearInterval(timer);
	});

	// ------------------------------------------------------------ mutations
	let error = $state<string | null>(null);
	let busyId = $state<string | null>(null);

	function applyOptimistic(id: string, patch: Partial<TaskMeta>) {
		tasks = tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
	}

	async function moveTo(task: TaskMeta, target: TaskStatus) {
		if (!canEdit) return;
		const from = statusOf(task);
		if (from === target) return;
		busyId = task.id;
		error = null;
		const snapshot = tasks;
		try {
			if (target === "taken") {
				applyOptimistic(task.id, { taskStatus: "taken", takenBy: "board" });
				const saved = await api.moveTask(vault.id, task.id, { action: "take" });
				applyOptimistic(task.id, saved);
			} else if (target === "done") {
				const outcome = window.prompt("Outcome — what got done?", "Completed from the board.");
				if (outcome === null) {
					busyId = null;
					return;
				}
				applyOptimistic(task.id, { taskStatus: "done" });
				const saved = await api.moveTask(vault.id, task.id, { action: "complete", outcome });
				applyOptimistic(task.id, saved);
			} else {
				applyOptimistic(task.id, { taskStatus: "open", takenBy: undefined });
				const saved = await api.moveTask(vault.id, task.id, { action: "reopen" });
				applyOptimistic(task.id, saved);
			}
		} catch (err) {
			tasks = snapshot; // roll back
			error = err instanceof ApiError ? err.message : "Move failed.";
		} finally {
			busyId = null;
		}
	}

	/**
	 * Move a card to another workflow state (custom workflow, SPEC.md "Task
	 * workflows"): the server checks the move and records who made it. A move
	 * the workflow refuses rolls back with the server's message (it names the
	 * allowed states).
	 */
	async function moveToState(task: TaskMeta, target: string) {
		if (!canEdit || !customFlow) return;
		if (stateOf(task, customFlow) === target) return;
		const bucket = customFlow.states.find((s) => s.id === target)?.bucket;
		if (!bucket) return;
		busyId = task.id;
		error = null;
		const snapshot = tasks;
		try {
			applyOptimistic(task.id, { state: target, taskStatus: bucket });
			const saved = await api.moveTask(vault.id, task.id, { action: "transition", to: target });
			applyOptimistic(task.id, saved);
		} catch (err) {
			tasks = snapshot; // roll back
			error = err instanceof ApiError ? err.message : "Move failed.";
		} finally {
			busyId = null;
		}
	}

	// ---------------------------------------------------- iteration assign
	// Iterations are ordinary concepts (type "iteration"); a task is in one
	// through a part_of edge. The server swaps it atomically
	// (POST /concepts/:id/membership) from the stored relations, so links an
	// agent added since this page last refreshed its graph are kept.
	const iterations = $derived(
		graph.nodes
			.filter((n) => n.type === "iteration" && !n.pending)
			.sort((a, b) => a.title.localeCompare(b.title)),
	);
	const iterationIds = $derived(new Set(iterations.map((n) => n.id)));
	function iterationOf(taskId: string): string {
		return (
			graph.edges.find(
				(e) => e.from === taskId && e.relation === "part_of" && iterationIds.has(e.to),
			)?.to ?? ""
		);
	}
	async function assignIteration(task: TaskMeta, iterationId: string) {
		if (!canEdit) return;
		busyId = task.id;
		error = null;
		try {
			await api.setMembership(vault.id, task.id, {
				type: "iteration",
				target: iterationId || null,
			});
			// Reflect it locally; the next graph refresh brings the server's view.
			graph = {
				...graph,
				edges: [
					...graph.edges.filter(
						(e) => !(e.from === task.id && e.relation === "part_of" && iterationIds.has(e.to)),
					),
					...(iterationId ? [{ from: task.id, to: iterationId, relation: "part_of" }] : []),
				],
			};
		} catch (err) {
			error = err instanceof ApiError ? err.message : "Could not change the iteration.";
		} finally {
			busyId = null;
		}
	}

	// ------------------------------------------------------------ epic move
	const epicOptions = $derived(
		graph.nodes
			.filter((n) => n.type === "epic" && !n.pending)
			.sort((a, b) => a.title.localeCompare(b.title)),
	);
	// Dropping a card on another epic's lane re-parents it in ONE atomic
	// server-side membership change (POST /concepts/:id/membership, relation
	// "any", type "epic"): the server drops every epic link it has STORED and
	// refuses "No epic" (409) while an epic is still inherited, so a link an
	// agent added since this page fetched its graph can't be left behind.
	// planEpicReparent refuses the same case from the cached graph first.
	/** Resolves true when the task is now in the target epic lane. */
	async function moveToEpic(task: TaskMeta, target: string | null): Promise<boolean> {
		if (!canEdit) return false;
		const epics = epicIdsIn(graph);
		const plan = planEpicReparent(graph, task.id, target, epics);
		if (!plan.ok) {
			error = plan.reason;
			return false;
		}
		if (!plan.call) return true;
		busyId = task.id;
		error = null;
		const snapshot = graph;
		graph = withEpicReparent(graph, task.id, target, epics);
		try {
			await api.setMembership(vault.id, task.id, { ...plan.call, type: "epic" });
			void refreshGraph();
			return true;
		} catch (err) {
			graph = snapshot; // roll back: the server wrote nothing
			error = err instanceof ApiError ? err.message : "Could not move the task to that epic.";
			void refreshGraph(); // the stored links may differ from this page's graph
			return false;
		} finally {
			busyId = null;
		}
	}

	// ------------------------------------------------------- drag and drop
	let dragId = $state<string | null>(null);
	function onDrop(target: TaskStatus) {
		const id = dragId;
		dragId = null;
		if (!id) return;
		const task = tasks.find((t) => t.id === id);
		if (task) void moveTo(task, target);
	}
	/** A drop on one status cell of an epic lane: re-parent, then move status. */
	async function onEpicDrop(laneId: string, target: TaskStatus) {
		const id = dragId;
		dragId = null;
		if (!id) return;
		const task = tasks.find((t) => t.id === id);
		if (!task) return;
		const epic = laneId === NO_EPIC ? null : laneId;
		if ((nearestEpicOf(graph, task.id) ?? null) !== epic && !(await moveToEpic(task, epic))) return;
		await moveTo(task, target);
	}

	// --------------------------------------------------------- card detail
	let selectedId = $state<string | null>(null);
	let concept = $state<ApiConcept | null>(null);
	let conceptLoading = $state(false);
	let conceptError = $state<string | null>(null);

	const selectedNode = $derived.by((): GraphNode | null => {
		if (!selectedId) return null;
		const t = tasks.find((x) => x.id === selectedId);
		const g = graph.nodes.find((n) => n.id === selectedId);
		if (g) return g;
		if (!t) return null;
		return { id: t.id, title: t.title, type: "task", tags: t.tags, degree: 0 };
	});
	const selectedEdges = $derived({
		outgoing: selectedId ? graph.edges.filter((e) => e.from === selectedId) : [],
		incoming: selectedId ? graph.edges.filter((e) => e.to === selectedId) : [],
	});

	async function openCard(id: string) {
		selectedId = id;
		concept = null;
		decisions = null;
		conceptError = null;
		conceptLoading = true;
		void loadDecisions(id);
		try {
			const loaded = await api.getConcept(vault.id, id);
			if (selectedId === id) concept = loaded;
		} catch (err) {
			if (selectedId === id)
				conceptError = err instanceof ApiError ? err.message : "Failed to load task.";
		} finally {
			if (selectedId === id) conceptLoading = false;
		}
	}
	function closePanel() {
		selectedId = null;
		concept = null;
		decisions = null;
	}

	// The open task's inherited decisions (SPEC.md "Decision flow"); best-effort.
	let decisions = $state<TaskDecisionsResponse | null>(null);
	async function loadDecisions(id: string) {
		try {
			const loaded = await api.taskDecisions(vault.id, id);
			if (selectedId === id) decisions = loaded;
		} catch {
			if (selectedId === id) decisions = null;
		}
	}
	async function ackDecisions(id: string) {
		try {
			await api.ackDecisions(vault.id, id);
		} catch {
			/* the next poll shows the truth */
		}
		await loadDecisions(id);
		tasks = tasks.map((t) => (t.id === id ? { ...t, newDecisionCount: undefined } : t));
	}
	function gotoGraph(id: string) {
		window.location.href = `/v/${data.vaultRef}?focus=${encodeURIComponent(id)}`;
	}

	const nextStatus: Record<TaskStatus, TaskStatus | null> = { open: "taken", taken: "done", done: null };
	const prevStatus: Record<TaskStatus, TaskStatus | null> = { open: null, taken: "open", done: "taken" };
</script>

{#snippet taskCard(task: TaskMeta)}
	{@const st = statusOf(task)}
	{@const badge = laneBadgeOf(task)}
	<div
		class="card task-card status-{st}"
		class:busy={busyId === task.id}
		draggable={canEdit}
		ondragstart={() => canEdit && (dragId = task.id)}
		ondragend={() => (dragId = null)}
		role="button"
		tabindex="0"
		onclick={() => openCard(task.id)}
		onkeydown={(e) => (e.key === "Enter" ? openCard(task.id) : null)}
	>
		<div class="card-top">
			<span class="dot" style="background:{TYPE_PAINT.task}"></span>
			<h3>{task.title}</h3>
		</div>
		<div class="card-tags">
			{#each cardTags(task) as tag (tag)}<span class="tag">#{tag}</span>{/each}
		</div>
		<div class="card-foot">
			{#if (st === "taken" && task.takenBy) || badge}
				<!-- One lane pill (brand .lane-badge): the pulse only for a live claim, then who, then the lane state. -->
				<span
					class="owner lane-badge"
					class:stale={st === "taken" && task.staleClaim}
					title={lanePillTitle(task, badge)}
					data-lane-state={badge?.state ?? null}
					data-live={isLiveClaim(task) ? "true" : "false"}
				>
					{#if isLiveClaim(task)}<span class="live-dot"></span>{/if}
					{#if st === "taken" && task.takenBy}<span class="who">{task.takenBy}</span>{/if}
					{#if badge}<span class="lane-state lane-{badge.state}">{badge.label}</span>{/if}
					{#if customFlow && groupBy !== "status"}<span class="wf-state">{customFlow.states.find((x) => x.id === stateOf(task, customFlow))?.label ?? stateOf(task, customFlow)}</span>{/if}
					{#if st === "taken" && task.staleClaim}<span class="stale-mark">stale</span>{/if}
				</span>
			{/if}
			{#if task.codeAreas && task.codeAreas.length > 0}
				<span class="areas" title={task.codeAreas.join('\n')}>
					{task.codeAreas.length} code {task.codeAreas.length === 1 ? "area" : "areas"}
				</span>
			{/if}
			{#if task.estimate !== undefined}
				<span class="areas" title="Estimate">{task.estimate} pts</span>
			{/if}
			{#if task.decisionCount}
				<!-- Inherited decisions (SPEC.md "Decision flow"); the dot marks unread ones. -->
				<span
					class="areas decisions-count"
					data-testid="decision-count"
					title="{task.decisionCount} inherited {task.decisionCount === 1 ? 'decision' : 'decisions'}{task.newDecisionCount ? `, ${task.newDecisionCount} new since taken` : ''}"
				>
					{#if task.newDecisionCount}<span class="new-decision-dot" data-testid="new-decision-dot"></span>{/if}
					{task.decisionCount} {task.decisionCount === 1 ? "decision" : "decisions"}
				</span>
			{/if}
		</div>
		{#if canEdit && iterations.length > 0}
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events -->
			<label
				class="iter-pick"
				onclick={(e) => e.stopPropagation()}
				onkeydown={(e) => e.stopPropagation()}
			>
				<span class="sr-only">Iteration for {task.title}</span>
				<select
					value={iterationOf(task.id)}
					disabled={!hydrated || busyId === task.id}
					onchange={(e) => void assignIteration(task, e.currentTarget.value)}
				>
					<option value="">No iteration</option>
					{#each iterations as it (it.id)}
						<option value={it.id}>{it.title}</option>
					{/each}
				</select>
			</label>
		{/if}
		{#if canEdit && groupBy === "epic" && epicOptions.length > 0}
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events -->
			<label
				class="iter-pick epic-pick"
				onclick={(e) => e.stopPropagation()}
				onkeydown={(e) => e.stopPropagation()}
			>
				<span class="sr-only">Epic for {task.title}</span>
				<select
					value={nearestEpicOf(graph, task.id) ?? ""}
					disabled={!hydrated || busyId === task.id}
					onchange={async (e) => {
						const sel = e.currentTarget;
						const ok = await moveToEpic(task, sel.value || null);
						if (!ok) sel.value = nearestEpicOf(graph, task.id) ?? "";
					}}
				>
					<option value="">No epic</option>
					{#each epicOptions as ep (ep.id)}
						<option value={ep.id}>{ep.title}</option>
					{/each}
				</select>
			</label>
		{/if}
		{#if canEdit && customFlow}
		<div class="card-moves">
			{#each cardMoves(task, customFlow) as mv (mv.id)}
				<button
					type="button"
					class="move-btn"
					onclick={(e) => {
						e.stopPropagation();
						void moveToState(task, mv.id);
					}}
					title="Move to {mv.label}"
				>
					{mv.label}<Icon name="arrow-right" size={11} />
				</button>
			{/each}
		</div>
		{:else if canEdit}
		<div class="card-moves">
			{#if prevStatus[st]}
				<button
					type="button"
					class="move-btn"
					onclick={(e) => {
						e.stopPropagation();
						void moveTo(task, prevStatus[st]!);
					}}
					title="Move to {prevStatus[st]}"
				>
					<Icon name="arrow-left" size={11} />{prevStatus[st]}
				</button>
			{/if}
			{#if nextStatus[st]}
				<button
					type="button"
					class="move-btn"
					onclick={(e) => {
						e.stopPropagation();
						void moveTo(task, nextStatus[st]!);
					}}
					title="Move to {nextStatus[st]}"
				>
					{nextStatus[st]}<Icon name="arrow-right" size={11} />
				</button>
			{/if}
		</div>
		{/if}
	</div>
{/snippet}

<svelte:head><title>Board — {vault.name} — Brainz</title></svelte:head>

<div class="board-page">
	<div class="toolbar">
		<div class="left">
			<h1 class="visually-hidden">{vault.name} · Board</h1>
		</div>
		{#if scope}
			<span class="scope-chip" data-scope={scope}>
				Showing <strong>{titleFor(scope)}</strong>
				<a href="/v/{data.vaultRef}/board?group={groupBy}" aria-label="Show the whole board"><Icon name="close" size={12} /></a>
			</span>
		{/if}
		<div class="group-control" role="group" aria-label="Group by">
			<span class="glabel">Group by</span>
			{#each GROUPS as [val, label] (val)}
				<button
					type="button"
					class="chip"
					class:on={groupBy === val}
					aria-pressed={groupBy === val}
					onclick={() => chooseGroup(val)}
				>
					{label}
				</button>
			{/each}
		</div>
		<div class="group-control" role="group" aria-label="Not accessed in">
			<span class="glabel">Not accessed in</span>
			{#each [null, ...NOT_ACCESSED_DAY_OPTIONS] as days (days ?? "any")}
				<button
					type="button"
					class="chip"
					class:on={notAccessedDays === days}
					aria-pressed={notAccessedDays === days}
					data-not-accessed={days ?? "any"}
					onclick={() => (notAccessedDays = days)}
				>
					{days === null ? "Any" : `${days}d`}
				</button>
			{/each}
		</div>
		<div class="group-control" role="group" aria-label="Show">
			<button
				type="button"
				class="chip"
				class:on={showDone}
				aria-pressed={showDone}
				onclick={toggleDone}
				title="Show done tasks and the Done column (hidden by default)"
				data-testid="show-done-toggle"
			>
				Show done
			</button>
			<button
				type="button"
				class="chip"
				class:on={showOrphans}
				aria-pressed={showOrphans}
				onclick={() => (showOrphans = !showOrphans)}
				title="Show only orphan tasks: linked to nothing else"
				data-testid="orphans-toggle"
			>
				Show orphans
			</button>
		</div>
		<div class="right">
			<span class="count">{shownCards.length} {shownCards.length === 1 ? "task" : "tasks"}</span>
			<span class="live" class:on={polling} title="Live — polling every 4s"><span class="live-dot" class:idle={!polling}></span>live</span>
		</div>
	</div>

	{#if error}<p class="error-text banner" role="alert">{error}</p>{/if}

	{#if tasks.length === 0}
		<div class="empty">
			<div class="mark" aria-hidden="true"><Mark size={40} /></div>
			<h2>No tasks yet</h2>
			<p class="muted">
				Tasks appear here when an agent files them (create_task over MCP) or takes work off the pile.
				Give your fleet the vault's MCP key and watch the board fill up.
			</p>
		</div>
	{:else if groupBy === "epic"}
		<div class="epic-lanes">
			{#each epicLanes as lane (lane.id)}
				{@const open = !collapsed.has(lane.id)}
				<section class="epic-lane" class:none={lane.id === NO_EPIC} aria-label="Epic: {lane.label}">
					<header class="epic-head">
						<button
							type="button"
							class="epic-toggle"
							aria-expanded={open}
							aria-controls="epic-body-{lane.id}"
							onclick={() => toggleLane(lane.id)}
						>
							<span class="chev" aria-hidden="true"><Icon name={open ? "chevron-down" : "chevron-right"} size={12} /></span>
							{#if lane.id !== NO_EPIC}
								<span class="dot" style="background:{TYPE_PAINT.epic}"></span>
							{/if}
							<span class="epic-title">{lane.label}</span>
						</button>
						<div
							class="epic-progress"
							role="progressbar"
							aria-label="{lane.label} progress"
							aria-valuemin={0}
							aria-valuemax={lane.rollup.total}
							aria-valuenow={lane.rollup.done}
						>
							<span class="bar done" style="width:{lane.rollup.total ? (lane.rollup.done / lane.rollup.total) * 100 : 0}%"></span>
							<span class="bar taken" style="width:{lane.rollup.total ? (lane.rollup.taken / lane.rollup.total) * 100 : 0}%"></span>
						</div>
						<span class="epic-rollup">
							<strong>{lane.rollup.done}/{lane.rollup.total}</strong> done
							{#if lane.rollup.taken > 0}· <span class="status-taken">{lane.rollup.taken} taken</span>{/if}
							· {lane.rollup.pct}%
						</span>
					</header>
					{#if open}
						<div class="columns epic-columns" id="epic-body-{lane.id}" style:--cols={columns.length}>
							{#each columns as st (st)}
								<div
									class="column epic-cell"
									role="group"
									aria-label="{lane.label} · {st}"
									data-epic={lane.id}
									data-status={st}
									ondragover={(e) => dragId !== null && e.preventDefault()}
									ondrop={() => void onEpicDrop(lane.id, st)}
									class:drop-target={dragId !== null}
								>
									<header class="col-head">
										<span class="col-title status-{st}">{st}</span>
										<span class="col-count">{lane.columns[st].length}</span>
									</header>
									<div class="cards">
										{#each lane.columns[st] as task (task.id)}
											{@render taskCard(task)}
										{/each}
										{#if lane.columns[st].length === 0}
											<p class="lane-empty muted">—</p>
										{/if}
									</div>
								</div>
							{/each}
						</div>
					{/if}
				</section>
			{/each}
		</div>
	{:else}
		<div class="columns" class:swimlanes={groupBy !== "status"} style:--cols={columns.length}>
			{#each lanes as lane (lane.id)}
				<section
					class="column"
					role="group"
					aria-label={lane.label}
					ondragover={(e) => lane.status && e.preventDefault()}
					ondrop={() => {
						if (lane.state && customFlow) {
							const id = dragId;
							dragId = null;
							const task = id ? tasks.find((t) => t.id === id) : undefined;
							if (task) void moveToState(task, lane.state);
						} else if (lane.status) onDrop(lane.status);
					}}
					class:drop-target={lane.status && dragId !== null}
				>
					<header class="col-head">
						<span class="col-title status-{lane.status ?? 'group'}">{lane.label}</span>
						<span class="col-count">{lane.tasks.length}</span>
					</header>
					<div class="cards">
						{#each lane.tasks as task (task.id)}
							{@render taskCard(task)}
						{/each}
						{#if lane.tasks.length === 0}
							<p class="lane-empty muted">—</p>
						{/if}
					</div>
				</section>
			{/each}
		</div>
	{/if}
</div>

{#if selectedNode}
	<div class="panel-overlay" role="dialog" aria-modal="true">
		<button class="panel-scrim" aria-label="Close" onclick={closePanel}></button>
		<div class="panel-host">
			<ConceptPanel
				node={selectedNode}
				concept={withPolledTask(concept, tasks)}
				loading={conceptLoading}
				error={conceptError}
				edges={selectedEdges}
				{titleFor}
				colors={typeColors}
				readonly={!canEdit}
				{decisions}
				onackdecisions={canEdit ? () => void ackDecisions(selectedNode.id) : undefined}
				focused={false}
				onfocustoggle={() => {}}
				onnavigate={gotoGraph}
				onedit={() => gotoGraph(selectedNode.id)}
				ondelete={() => {}}
				onclose={closePanel}
			/>
		</div>
	</div>
{/if}

<style>
	.board-page {
		display: flex;
		flex-direction: column;
		height: 100%;
		padding: 16px 16px 20px;
		/* The page scrolls as one sheet: columns grow with their cards rather
		   than clipping them in fixed-height scroll boxes. */
		overflow-y: auto;
	}
	.toolbar {
		display: flex;
		align-items: center;
		gap: 16px;
		flex-wrap: wrap;
		margin-bottom: 14px;
	}
	.left {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.left h1 {
		font-size: 30px;
		margin: 0 6px 0 0;
	}
	.group-control {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		max-width: 100%;
		overflow-x: auto;
		scrollbar-width: none;
	}
	.group-control .chip,
	.glabel {
		flex: none;
		white-space: nowrap;
	}
	.glabel {
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.07em;
		color: var(--text-dim);
		margin-right: 4px;
	}
	.chip {
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		padding: 7px 9px;
		border-radius: var(--radius);
		border: 1px solid var(--border);
		background: var(--bg-deep);
		color: var(--text-dim);
		cursor: pointer;
	}
	.chip:hover {
		color: var(--text);
		border-color: var(--text);
	}
	.chip.on {
		color: var(--on-accent);
		border-color: var(--accent-strong);
		background: var(--accent-strong);
	}
	.right {
		margin-left: auto;
		display: flex;
		align-items: center;
		gap: 12px;
		font-size: 12.5px;
		color: var(--text-dim);
	}
	.live {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--text-dim);
	}
	.live .live-dot.idle {
		background: var(--text-faint);
		animation: none;
	}
	.scope-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 4px 8px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-dim);
	}
	.scope-chip strong {
		color: var(--text);
		font-weight: 600;
	}
	.scope-chip a {
		color: var(--text-dim);
		text-decoration: none;
	}
	.scope-chip a:hover {
		color: var(--text);
	}
	.live.on {
		color: var(--live);
	}
	.banner {
		margin: 0 0 10px;
	}
	.columns {
		display: grid;
		/* Three status columns, two while Done is hidden. */
		grid-template-columns: repeat(var(--cols, 3), 1fr);
		gap: 0;
		border: 1px solid var(--border);
		background: var(--bg-raised);
		flex: none;
	}
	.columns.swimlanes {
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
	}
	/* Columns share hairlines like a specimen tray. */
	.column {
		background: var(--bg-raised);
		border-right: 1px solid var(--border);
		padding: 12px;
		display: flex;
		flex-direction: column;
		min-height: 120px;
		min-width: 0;
	}
	.column:last-child {
		border-right: none;
	}
	.columns.swimlanes .column {
		border-bottom: 1px solid var(--border);
	}
	.column.drop-target {
		background: var(--accent-soft);
	}
	.col-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 10px;
		padding: 0 2px 10px;
		border-bottom: 1px solid var(--border);
	}
	.col-title {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-family: var(--font-display);
		font-stretch: 78%;
		font-size: 17px;
		text-transform: uppercase;
		font-weight: 800;
		color: var(--text);
	}
	.col-title.status-open::before,
	.col-title.status-taken::before,
	.col-title.status-done::before {
		content: "";
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: currentColor;
	}
	.col-title.status-open::before {
		background: var(--st-open);
	}
	.col-title.status-taken::before {
		background: var(--st-taken);
	}
	.col-title.status-done::before {
		background: var(--st-done);
	}
	.col-count {
		font: 500 12px/1 var(--font-mono);
		font-stretch: 85%;
		font-variant-numeric: tabular-nums;
		color: var(--text-dim);
	}
	.cards {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.task-card {
		background: var(--bg-deep);
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		padding: 11px 12px;
		cursor: pointer;
		transition:
			border-color var(--dur) var(--ease),
			background var(--dur) var(--ease);
	}
	.task-card:hover {
		border-color: var(--text);
	}
	/* Done reads from the struck-through title alone: fading the whole card took
	   its tags and actions below 4.5:1 contrast. */
	.task-card.status-done h3 {
		text-decoration: line-through;
		text-decoration-color: var(--text-faint);
	}
	.task-card.busy {
		opacity: 0.5;
		pointer-events: none;
	}
	.card-top {
		display: flex;
		align-items: baseline;
		gap: 7px;
	}
	.card-top h3 {
		font: 600 14px/1.3 var(--font-sans);
		text-transform: none;
		margin: 0;
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex: none;
		display: inline-block;
		transform: translateY(-1px);
	}
	.card-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		margin-top: 6px;
	}
	.tag {
		font: 500 10.5px/1.2 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-dim);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 2px 5px;
	}
	.decisions-count {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}
	.new-decision-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--accent);
	}
	/* The pill itself is brand's global .lane-badge; only the lane state inside it is styled here. */
	.lane-badge .who,
	.lane-badge .lane-state {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.lane-badge .lane-state {
		font-weight: 600;
	}
	.lane-badge.stale {
		background: var(--bg-overlay);
		color: var(--text-dim);
	}
	.lane-badge .stale-mark {
		color: var(--warn);
	}
	.lane-running {
		color: var(--live);
	}
	.lane-review {
		color: var(--accent);
	}
	.lane-stuck {
		color: var(--danger);
	}
	.lane-pr {
		color: var(--live);
	}
	.lane-lane {
		color: var(--text-dim);
	}
	.card-foot {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		margin-top: 8px;
		font: 500 10.5px/1.2 var(--font-mono);
		font-stretch: 85%;
		color: var(--text-dim);
	}
	.card-moves {
		display: flex;
		justify-content: space-between;
		gap: 6px;
		margin-top: 8px;
	}
	.move-btn {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font: 700 10px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--text-dim);
		background: none;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 5px 7px;
		cursor: pointer;
	}
	.move-btn:hover {
		color: var(--text);
		border-color: var(--text);
	}
	.lane-empty {
		text-align: center;
		font-size: 12px;
		padding: 8px 0;
	}
	.empty {
		text-align: center;
		max-width: 460px;
		margin: 48px auto;
	}
	.empty .mark {
		display: flex;
		justify-content: center;
		margin-bottom: 10px;
	}
	.empty h2 {
		font-size: 30px;
		margin-top: 8px;
	}
	.panel-overlay {
		position: fixed;
		inset: 0;
		z-index: 40;
		display: flex;
		justify-content: flex-end;
	}
	.panel-scrim {
		position: absolute;
		inset: 0;
		background: var(--scrim);
		border: none;
		cursor: pointer;
	}
	.panel-host {
		position: relative;
		width: min(420px, 92vw);
		height: 100%;
	}
	.iter-pick {
		display: block;
		margin-top: 6px;
	}
	.iter-pick select {
		width: 100%;
		font: 400 12px/1.3 var(--font-sans);
		padding: 4px 6px;
		background: var(--bg-raised);
		color: var(--text);
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}
	.epic-lanes {
		display: flex;
		flex-direction: column;
		gap: 12px;
		flex: none;
	}
	.epic-lane {
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		padding: 10px 12px 12px;
		background: var(--bg-raised);
	}
	.epic-lane.none {
		border-style: dashed;
	}
	.epic-head {
		display: flex;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
	}
	.epic-toggle {
		display: flex;
		align-items: center;
		gap: 7px;
		background: none;
		border: none;
		color: var(--text);
		font-family: var(--font-display);
		font-stretch: 80%;
		font-size: 17px;
		font-weight: 800;
		text-transform: uppercase;
		cursor: pointer;
		padding: 2px 0;
	}
	.chev {
		width: 12px;
		color: var(--text-dim);
	}
	.epic-progress {
		display: flex;
		width: 140px;
		height: 6px;
		border-radius: 1px;
		background: var(--bg);
		border: 1px solid var(--border);
		overflow: hidden;
	}
	.epic-progress .bar.done {
		background: var(--st-done);
	}
	.epic-progress .bar.taken {
		background: var(--st-taken);
	}
	.epic-rollup {
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		font-variant-numeric: tabular-nums;
		color: var(--text-dim);
	}
	.epic-columns {
		margin-top: 8px;
		flex: none;
		overflow: visible;
	}
	.epic-cell {
		min-height: 80px;
	}
	@media (max-width: 720px) {
		.epic-columns,
		.columns {
			grid-template-columns: 1fr;
		}
		.column {
			border-right: none;
			border-bottom: 1px solid var(--border);
		}
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
	}
	.wf-state {
		font-size: 10px;
		padding: 0 6px;
		border-radius: 999px;
		background: var(--bg-overlay);
		color: var(--text-dim);
	}
</style>
