<script lang="ts">
	import type { InboxItem, InboxVault } from "@brainz/contracts";
	import { ApiError, type Api } from "#lib/api.ts";
	import Icon from "#lib/components/Icon.svelte";
	import { ageOf, laterChoices, placeOf, recommendedOf, vaultLinks } from "#lib/inbox.ts";
	import { renderMarkdown } from "#lib/markdown.ts";

	/** One pending decision request in the inbox (SPEC-CLOUD.md "Decision inbox"). */
	let {
		item,
		vault,
		api,
		now,
		busy = false,
		error = null,
		highlighted = false,
		selected = false,
		text = "",
		ontext,
		note = "",
		onnote,
		onanswer,
		onlater,
		onselect,
	}: {
		item: InboxItem;
		vault: InboxVault | undefined;
		api: Api;
		now: number;
		busy?: boolean;
		error?: string | null;
		/** Opened from a notification. */
		highlighted?: boolean;
		selected?: boolean;
		/** The unsent answer. Kept by the page, as the note is: a card can go and come back with a failed read of its vault. */
		text?: string;
		ontext: (text: string) => void;
		/** Approving several sends it too. */
		note?: string;
		onnote: (note: string) => void;
		onanswer: (answer: { option?: string; text?: string; note?: string }) => void;
		/** A time, "release" to hold it, or null to show it again. */
		onlater: (until: Date | "release" | null) => void;
		onselect: (on: boolean) => void;
	} = $props();

	const d = $derived(item.decision);
	const uid = $props.id();
	const recommended = $derived(recommendedOf(item));
	const place = $derived(placeOf(item, now));
	const ref = $derived(vault?.ref ?? item.vaultId);
	const from = $derived([d.lane, d.repo, d.askedBy].filter((x, i, all) => x && all.indexOf(x) === i) as string[]);

	let choosingLater = $state(false);
	// svelte-ignore state_referenced_locally
	let noteOpen = $state(note !== "");
	let background = $state<string | null>(null);
	let backgroundError = $state<string | null>(null);

	const withNote = <T extends object>(answer: T) => (note.trim() ? { ...answer, note: note.trim() } : answer);

	async function loadBackground(ev: Event) {
		if (!(ev.currentTarget as HTMLDetailsElement).open || background !== null) return;
		backgroundError = null;
		try {
			background = vaultLinks(renderMarkdown((await api.getDecision(item.vaultId, d.id)).body), ref);
		} catch (err) {
			backgroundError = err instanceof ApiError ? err.message : "Couldn't load the note.";
		}
	}
</script>

<article class={["card request", { highlighted }]} aria-labelledby="{uid}-q" aria-busy={busy} data-testid="decision" data-id={d.id} data-vault={item.vaultId}>
	<div class="meta">
		<a class="vault" href="/v/{ref}">{vault?.name ?? "Vault"}</a>
		{#each from as f (f)}<span class="badge">{f}</span>{/each}
		{#if d.urgency === "high"}<span class="badge urgent">Urgent</span>{/if}
		<time class="age mono" datetime={d.askedAt} title={new Date(d.askedAt).toLocaleString()}>{ageOf(d.askedAt, now)}</time>
	</div>

	<h2 id="{uid}-q" class="question">{d.question}</h2>

	{#if d.context.length > 0}
		<ul class="links" aria-label="Read first">
			{#each d.context as c, i (i)}
				<li><a href={c.url} target="_blank" rel="noopener noreferrer">{c.label}</a></li>
			{/each}
		</ul>
	{/if}

	<details ontoggle={loadBackground}>
		<summary>Full note</summary>
		{#if backgroundError}
			<p class="error-text">{backgroundError}</p>
		{:else if background === null}
			<p class="muted"><span class="spinner"></span> Loading…</p>
		{:else}
			<!-- eslint-disable-next-line svelte/no-at-html-tags — renderMarkdown escapes raw HTML and neutralizes unsafe URLs -->
			<div class="md">{@html background}</div>
		{/if}
	</details>

	{#if d.options.length > 0}
		<div class="options" role="group" aria-label="Answers">
			{#each d.options as o (o.id)}
				<button
					type="button"
					class={["option", { recommended: o.id === d.recommended }]}
					disabled={busy}
					data-option={o.id}
					onclick={() => onanswer(withNote({ option: o.id }))}
				>
					<span class="option-label">{o.label}</span>
					{#if o.id === d.recommended}<span class="rec">Recommended</span>{/if}
					{#if o.detail}<span class="detail">{o.detail}</span>{/if}
				</button>
			{/each}
		</div>
	{/if}

	{#if d.allowFreeText}
		<form
			class="free"
			onsubmit={(ev) => {
				ev.preventDefault();
				if (text.trim()) onanswer(withNote({ text: text.trim() }));
			}}
		>
			<textarea
				class="textarea"
				rows="1"
				maxlength="4000"
				value={text}
				oninput={(ev) => ontext(ev.currentTarget.value)}
				placeholder={d.options.length > 0 ? "Or answer in your own words" : "Your answer"}
				aria-label="Answer in your own words"
			></textarea>
			{#if text.trim()}<button type="submit" class="btn btn-primary" disabled={busy}>Send</button>{/if}
		</form>
	{/if}

	{#if noteOpen}
		<label class="note">
			<span class="label">Note with the answer</span>
			<textarea class="textarea" rows="2" maxlength="2000" value={note} oninput={(ev) => onnote(ev.currentTarget.value)}></textarea>
		</label>
	{/if}

	{#if error}<p class="error-text" role="alert">{error}</p>{/if}

	<div class="foot">
		{#if recommended && place === "waiting"}
			<label class="pick">
				<input type="checkbox" checked={selected} disabled={busy} onchange={(ev) => onselect(ev.currentTarget.checked)} />
				Select
			</label>
		{/if}
		{#if busy}<span class="spinner" role="status" aria-label="Sending"></span>{/if}
		<span class="spacer"></span>
		{#if !noteOpen}
			<button type="button" class="btn btn-ghost" onclick={() => (noteOpen = true)}>Add note</button>
		{/if}
		{#if place !== "waiting"}
			<button type="button" class="btn btn-ghost" disabled={busy} data-testid="release" onclick={() => onlater(null)}>
				{place === "held" ? "Release" : "Show now"}
			</button>
		{:else}
			<button
				type="button"
				class="btn btn-ghost"
				disabled={busy}
				aria-expanded={choosingLater}
				data-testid="later"
				onclick={() => (choosingLater = !choosingLater)}
			>
				Ask me later <Icon name="chevron-down" size={12} />
			</button>
			<button type="button" class="btn btn-ghost" disabled={busy} data-testid="hold" onclick={() => onlater("release")}>Hold</button>
		{/if}
	</div>
	{#if choosingLater && place === "waiting"}
		<div class="later" role="group" aria-label="Ask me later">
			{#each laterChoices(new Date(now)) as c (c.label)}
				<button type="button" class="btn" disabled={busy} onclick={() => onlater(c.until)}>{c.label}</button>
			{/each}
		</div>
	{/if}
</article>

<style>
	.request {
		display: flex;
		flex-direction: column;
		gap: 14px;
		scroll-margin-top: 16px;
	}
	.highlighted {
		border-color: var(--accent);
	}
	.meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 8px;
		min-width: 0;
	}
	.vault {
		font-weight: 700;
		color: var(--text);
		overflow-wrap: anywhere;
	}
	.badge {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		display: inline-block;
	}
	.urgent {
		color: var(--danger);
		border-color: var(--danger);
	}
	.age {
		margin-left: auto;
		color: var(--text-dim);
	}
	/* A question is a sentence: the display face without its capitals. */
	.question {
		margin: 0;
		font-size: 20px;
		font-stretch: 88%;
		font-weight: 700;
		line-height: 1.25;
		text-transform: none;
		text-wrap: pretty;
		white-space: pre-line;
		overflow-wrap: anywhere;
	}
	.links {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 16px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.links a {
		display: inline-block;
		padding: 6px 0;
		text-decoration: underline;
		overflow-wrap: anywhere;
	}
	details {
		font-size: 14px;
	}
	summary {
		width: fit-content;
		padding: 6px 0;
		color: var(--text-dim);
		cursor: pointer;
	}
	summary:hover {
		color: var(--text);
	}
	.md {
		padding-top: 8px;
		overflow-wrap: anywhere;
	}
	.options {
		display: grid;
		gap: 8px;
	}
	.option {
		display: grid;
		grid-template-columns: 1fr auto;
		align-items: center;
		gap: 4px 12px;
		min-height: 48px;
		padding: 11px 14px;
		text-align: left;
		font: 600 15px/1.35 var(--font-sans);
		color: var(--text);
		background: var(--bg-deep);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		cursor: pointer;
		touch-action: manipulation;
		transition:
			border-color var(--dur) var(--ease),
			background var(--dur) var(--ease);
	}
	.option:hover:not(:disabled) {
		border-color: var(--text);
		background: var(--bg-overlay);
	}
	.option:disabled {
		opacity: 0.5;
		cursor: default;
	}
	.option.recommended {
		border-color: var(--text);
		box-shadow: inset 0 0 0 1px var(--text);
	}
	.option-label {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.rec {
		font: 500 11px/1.2 var(--font-mono);
		font-stretch: 85%;
		color: var(--accent);
	}
	.detail {
		grid-column: 1 / -1;
		font-weight: 400;
		font-size: 13.5px;
		color: var(--text-dim);
		overflow-wrap: anywhere;
	}
	.free {
		display: flex;
		align-items: flex-end;
		gap: 8px;
	}
	.textarea {
		min-height: 46px;
		/* 16px keeps iOS from zooming into the field */
		font: 400 16px/1.4 var(--font-sans);
		field-sizing: content;
		max-height: 40vh;
	}
	.free .btn {
		min-height: 46px;
	}
	.note {
		display: grid;
		gap: 6px;
	}
	.error-text {
		margin: 0;
	}
	.foot {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 8px;
		margin: 0 -14px -8px 0;
	}
	.spacer {
		flex: 1;
	}
	.foot .btn {
		min-height: 44px;
	}
	.pick {
		display: inline-flex;
		align-items: center;
		gap: 10px;
		min-height: 44px;
		cursor: pointer;
	}
	.pick input {
		width: 20px;
		height: 20px;
		margin: 0;
	}
	.later {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
		gap: 8px;
	}
	.later .btn {
		min-height: 44px;
	}
</style>
