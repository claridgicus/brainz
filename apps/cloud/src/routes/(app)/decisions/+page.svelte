<script lang="ts">
	import type { InboxItem, InboxResponse } from "@brainz/contracts";
	import { onMount, tick } from "svelte";
	import { SvelteMap, SvelteSet } from "svelte/reactivity";
	import { page } from "$app/state";
	import { ApiError, createApi } from "#lib/api.ts";
	import DecisionCard from "#lib/components/DecisionCard.svelte";
	import { useInboxBadge } from "#lib/inbox-badge.svelte.ts";
	import { InboxLive } from "#lib/inbox-live.ts";
	import { itemKey, recommendedOf, splitInbox } from "#lib/inbox.ts";
	import { pushSupport, thisDeviceId } from "#lib/push-client.ts";

	let { data } = $props();
	const api = createApi(fetch);
	const badge = useInboxBadge();

	/** While not every vault has a live socket. */
	const POLL_MS = 60_000;
	/** Even then every so often: a vault joined elsewhere has no socket here yet. */
	const LIVE_POLL_EVERY = 5;
	/** Answers sent at once by "Approve". */
	const BATCH = 4;

	// svelte-ignore state_referenced_locally
	let inbox = $state.raw<InboxResponse | null>(data.inbox);
	// svelte-ignore state_referenced_locally
	let now = $state(data.now);
	let hydrated = $state(false);
	let live = $state(false);
	let failed = $state(false);
	let said = $state("");
	let offerPush = $state(false);
	let opened = $state<string | null>(null);
	const busy = new SvelteSet<string>();
	const selected = new SvelteSet<string>();
	const errors = new SvelteMap<string, { question: string; message: string }>();
	// What was typed outlives its card: one failed read of a vault takes its cards away for a moment.
	const notes = new SvelteMap<string, string>();
	const texts = new SvelteMap<string, string>();

	const split = $derived(splitInbox(inbox?.items ?? [], now));
	const vaults = $derived(new Map(inbox?.vaults.map((v) => [v.id, v])));
	const approvable = $derived(split.waiting.filter((i) => recommendedOf(i)));
	const picked = $derived(approvable.filter((i) => selected.has(itemKey(i))));
	const shown = $derived(new Set(inbox?.items.map(itemKey)));
	/** Refusals whose card has gone, such as an answer someone else beat. */
	const lost = $derived([...errors].filter(([key]) => !shown.has(key)));
	const openedMissing = $derived(
		opened !== null && inbox !== null && !shown.has(opened) && !inbox.unavailable.includes(opened.split(":")[0]!),
	);

	let connection: InboxLive | null = null;
	let latest = 0;
	/** Vaults that said they changed: read them even if the index has nothing for them yet. */
	const spoke = new Set<string>();

	/** The badge follows the list, unless a vault is missing from it. */
	function countWaiting(): void {
		if (!inbox) return;
		if (inbox.unavailable.length > 0) void badge.refresh();
		else badge.count = split.waiting.length + inbox.more;
	}

	async function refresh(): Promise<void> {
		const mine = ++latest;
		try {
			const next = await api.inbox(spoke);
			if (mine !== latest) return; // a newer read is on its way
			inbox = next;
			now = Date.now();
			failed = false;
			countWaiting();
			connection?.follow(next.vaults.map((v) => v.id));
		} catch {
			if (mine === latest) failed = true;
		}
	}

	/** Take an item out at once; the refetch that follows is the truth. */
	function remove(key: string): void {
		if (inbox) inbox = { ...inbox, items: inbox.items.filter((i) => itemKey(i) !== key) };
		selected.delete(key);
		notes.delete(key);
		texts.delete(key);
		if (opened === key) opened = null;
	}

	async function act(item: InboxItem, run: () => Promise<unknown>): Promise<boolean> {
		const key = itemKey(item);
		if (busy.has(key)) return false;
		busy.add(key);
		errors.delete(key);
		try {
			await run();
			return true;
		} catch (err) {
			const message = err instanceof ApiError ? err.message : "Couldn't confirm that went through. Check your connection and try again.";
			errors.set(key, { question: item.decision.question, message });
			return false;
		} finally {
			busy.delete(key);
		}
	}

	async function answer(item: InboxItem, body: { option?: string; text?: string; note?: string }): Promise<boolean> {
		const ok = await act(item, () => api.answerDecision(item.vaultId, item.decision.id, body));
		if (ok) remove(itemKey(item));
		return ok;
	}

	async function answerOne(item: InboxItem, body: { option?: string; text?: string; note?: string }) {
		if (await answer(item, body)) {
			said = `Answered: ${item.decision.options.find((o) => o.id === body.option)?.label ?? body.text}`;
		}
		await refresh();
	}

	async function later(item: InboxItem, until: Date | "release" | null) {
		if (await act(item, () => api.decisionLater(item.vaultId, item.decision.id, until))) {
			selected.delete(itemKey(item));
			said = until === null ? "Back in the list." : until === "release" ? "On hold." : "Put off for later.";
		}
		await refresh();
	}

	async function approve() {
		const queue = [...picked];
		const total = queue.length;
		let done = 0;
		const work = async () => {
			for (let i = queue.shift(); i; i = queue.shift()) {
				const note = notes.get(itemKey(i))?.trim();
				if (await answer(i, { option: recommendedOf(i)!.id, ...(note ? { note } : {}) })) done++;
			}
		};
		await Promise.all(Array.from({ length: BATCH }, work));
		said = done === total ? `Approved ${done}.` : `Approved ${done} of ${total}. The others say why below.`;
		await refresh();
	}

	async function show(key: string | null) {
		opened = key;
		if (!key) return;
		await tick();
		[...document.querySelectorAll<HTMLElement>('[data-testid="decision"]')]
			.find((el) => `${el.dataset["vault"]}:${el.dataset["id"]}` === key)
			?.scrollIntoView({ block: "start" });
	}

	onMount(() => {
		let pending: ReturnType<typeof setTimeout> | undefined;
		/** One refetch for a burst of changes. */
		const changed = (vaultId?: string) => {
			if (vaultId !== undefined) spoke.add(vaultId);
			clearTimeout(pending);
			pending = setTimeout(() => void refresh(), 150);
		};
		connection = new InboxLive({ onChange: changed, onStatus: (on) => (live = on) });
		connection.follow(inbox?.vaults.map((v) => v.id) ?? []);
		let ticks = 0;
		const poll = setInterval(() => {
			now = Date.now();
			countWaiting();
			if ((!live || ++ticks % LIVE_POLL_EVERY === 0) && document.visibilityState === "visible") changed();
		}, POLL_MS);
		const visible = () => {
			if (document.visibilityState === "visible") changed();
		};
		const fromWorker = (ev: MessageEvent) => {
			if (ev.data === "decisions-changed") changed();
			else if (typeof ev.data?.open === "string") void refresh().then(() => show(ev.data.open));
		};
		document.addEventListener("visibilitychange", visible);
		navigator.serviceWorker?.addEventListener("message", fromWorker);
		void show(page.url.searchParams.get("d"));
		const support = pushSupport();
		if (support === "ok" || support === "install") void thisDeviceId().then((id) => (offerPush = id === null), () => {});
		hydrated = true;
		return () => {
			clearTimeout(pending);
			clearInterval(poll);
			connection?.stop();
			document.removeEventListener("visibilitychange", visible);
			navigator.serviceWorker?.removeEventListener("message", fromWorker);
		};
	});
</script>

<svelte:head><title>{split.waiting.length > 0 ? `(${split.waiting.length}) ` : ""}Decisions — Brainz</title></svelte:head>

{#snippet card(item: InboxItem)}
	{@const key = itemKey(item)}
	<li>
		<DecisionCard
			{item}
			{api}
			{now}
			vault={vaults.get(item.vaultId)}
			busy={busy.has(key)}
			error={errors.get(key)?.message ?? null}
			highlighted={opened === key}
			selected={selected.has(key)}
			text={texts.get(key) ?? ""}
			ontext={(t) => texts.set(key, t)}
			note={notes.get(key) ?? ""}
			onnote={(n) => notes.set(key, n)}
			onanswer={(a) => void answerOne(item, a)}
			onlater={(until) => void later(item, until)}
			onselect={(on) => (on ? selected.add(key) : selected.delete(key))}
		/>
	</li>
{/snippet}

<main class="page" data-hydrated={hydrated ? "true" : "false"} data-live={live ? "true" : "false"}>
	<div class="head">
		<h1>Decisions</h1>
		{#if approvable.length > 1}
			<button
				type="button"
				class="btn"
				onclick={() => {
					const all = picked.length === approvable.length;
					for (const i of approvable) all ? selected.delete(itemKey(i)) : selected.add(itemKey(i));
				}}
			>
				{picked.length === approvable.length ? "Clear selection" : `Select ${approvable.length} recommended`}
			</button>
		{/if}
	</div>
	<p class="visually-hidden" role="status">{said}</p>

	{#if failed || inbox === null}
		<p class="error-text" role="alert">
			Couldn't load your decisions. <button type="button" class="btn btn-sm" onclick={() => void refresh()}>Try again</button>
		</p>
	{/if}
	{#if inbox && inbox.unavailable.length > 0}
		<p class="error-text" role="alert">
			Couldn't read {inbox.unavailable.map((id) => vaults.get(id)?.name ?? "a vault").join(", ")}. Its requests are missing below.
		</p>
	{/if}
	{#if lost.length > 0}
		<div class="lost">
			{#each lost as [key, e] (key)}
				<p class="error-text" role="alert" data-testid="lost">
					“{e.question}” is no longer in this list. {e.message}
					<button type="button" class="btn btn-sm" onclick={() => errors.delete(key)}>Dismiss</button>
				</p>
			{/each}
		</div>
	{/if}
	{#if openedMissing && inbox}
		<p class="muted" role="status">
			{inbox.more > 0
				? "That request isn't in the list below. If it is still waiting, it will show as you answer these."
				: "That request is no longer waiting for you: someone answered or removed it, or you can't answer in its vault any more."}
		</p>
	{/if}

	{#if inbox}
		{#if split.waiting.length === 0}
			<div class="empty">
				<p><strong>Nothing is waiting on you.</strong></p>
				<p class="muted">
					When an agent asks for a decision in a vault you own or edit, it shows up here.
				</p>
			</div>
		{:else}
			<ul class="list" aria-label="Waiting for an answer">
				{#each split.waiting as item (itemKey(item))}{@render card(item)}{/each}
			</ul>
		{/if}
		{#if inbox.more > 0}
			<p class="muted">{inbox.more} more will show as you answer these.</p>
		{/if}
		{#if split.later.length > 0}
			<details class="put-off" data-testid="later-list">
				<summary>Later ({split.later.length})</summary>
				<ul class="list">
					{#each split.later as item (itemKey(item))}{@render card(item)}{/each}
				</ul>
			</details>
		{/if}
		{#if split.held.length > 0}
			<details class="put-off" data-testid="held-list">
				<summary>Held ({split.held.length})</summary>
				<ul class="list">
					{#each split.held as item (itemKey(item))}{@render card(item)}{/each}
				</ul>
			</details>
		{/if}
	{/if}

	{#if offerPush}
		<p class="muted push-hint"><a href="/account#notifications">Get a notification on this device</a> when an agent asks.</p>
	{/if}

	{#if picked.length > 0}
		<div class="bar">
			<button type="button" class="btn btn-primary" disabled={busy.size > 0} data-testid="approve" onclick={approve}>
				Approve {picked.length} as recommended
			</button>
		</div>
	{/if}
</main>

<style>
	.page {
		max-width: 720px;
		margin: 0 auto;
		padding: 36px 24px 60px;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 16px;
		margin-bottom: 20px;
	}
	h1 {
		font-size: clamp(40px, 7vw, 64px);
		margin: 0;
	}
	.head .btn {
		min-height: 44px;
	}
	.list {
		display: grid;
		gap: 14px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.list li {
		min-width: 0;
	}
	.empty {
		padding: 28px 0;
	}
	.empty p {
		margin: 0 0 4px;
	}
	.put-off {
		margin-top: 28px;
	}
	.put-off summary {
		padding: 12px 0;
		font-weight: 700;
		cursor: pointer;
	}
	.push-hint {
		margin: 28px 0 0;
	}
	/* In thumb reach, and clear of a phone's home indicator. */
	.bar {
		position: sticky;
		bottom: 0;
		margin: 16px -24px -60px;
		padding: 12px 24px calc(12px + env(safe-area-inset-bottom));
		background: var(--bg);
		border-top: 1px solid var(--border);
	}
	.bar .btn {
		width: 100%;
		min-height: 48px;
	}
	/* The card was wherever the user had scrolled to: stay in view there, without moving the page. */
	.lost {
		position: sticky;
		top: 0;
		z-index: 1;
		max-height: 40vh;
		margin-bottom: 14px;
		padding-top: 12px;
		overflow-y: auto;
		background: var(--bg);
		border-bottom: 1px solid var(--border);
	}
	.visually-hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: 0;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		.page {
			padding: 22px 16px 40px;
		}
		.bar {
			margin: 16px -16px -40px;
			padding-inline: 16px;
		}
	}
</style>
