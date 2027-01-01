<script lang="ts">
	import { onMount } from "svelte";
	import { browser } from "$app/env";
	import { page } from "$app/state";
	import { createApi } from "#lib/api.ts";
	import { authClient } from "#lib/auth-client.ts";
	import { InboxBadge, setInboxBadge } from "#lib/inbox-badge.svelte.ts";
	import { dropStrayPush, forgetPush } from "#lib/push-client.ts";
	import { VAULT_TABS, vaultTabOf } from "#lib/nav.ts";
	import { PrefsStore, safeLocalStorage, setPrefsContext } from "#lib/prefs.ts";
	import ThemeToggle from "#lib/components/ThemeToggle.svelte";
	import Wordmark from "#lib/components/Wordmark.svelte";

	let { data, children } = $props();
	let signingOut = $state(false);

	// The account's view preferences (theme, graph filters, board grouping, …),
	// shared with every page below through context. See #lib/prefs.
	const api = createApi(fetch);
	// svelte-ignore state_referenced_locally
	const prefs = setPrefsContext(
		new PrefsStore({
			account: {
				userId: data.user.id,
				prefs: data.prefs,
				transport: { put: (k, v) => api.putPref(k, v), remove: (k) => api.deletePref(k) },
			},
			storage: browser ? safeLocalStorage() : null,
		}),
	);

	// Decision requests waiting for this user, in every vault they can answer in.
	// svelte-ignore state_referenced_locally
	const inbox = setInboxBadge(new InboxBadge(data.pendingDecisions, () => api.inboxCount()));
	const BADGE_POLL_MS = 60_000;

	$effect(() => {
		// The installed app's icon carries the count too, where the OS shows one.
		const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void> };
		nav.setAppBadge?.(inbox.count).catch(() => {});
	});

	onMount(() => {
		// The inbox page keeps the count itself.
		const recount = (): void => {
			if (document.visibilityState === "visible" && page.url.pathname !== "/decisions") void inbox.refresh();
		};
		const poll = setInterval(recount, BADGE_POLL_MS);
		void dropStrayPush(api).catch(() => {});
		document.addEventListener("visibilitychange", recount);
		navigator.serviceWorker?.addEventListener("message", recount);
		return () => {
			clearInterval(poll);
			document.removeEventListener("visibilitychange", recount);
			navigator.serviceWorker?.removeEventListener("message", recount);
		};
	});

	onMount(() => {
		// The account's theme wins over this browser's pre-paint guess.
		const unsubscribe = prefs.subscribe((p) => {
			const theme = p.get("theme");
			const root = document.documentElement;
			if (theme) root.dataset["theme"] = theme;
			else delete root.dataset["theme"];
		});
		const flush = (): void => void prefs.flush();
		const onHide = (): void => {
			if (document.visibilityState === "hidden") flush();
		};
		window.addEventListener("online", flush);
		document.addEventListener("visibilitychange", onHide);
		return () => {
			unsubscribe();
			window.removeEventListener("online", flush);
			document.removeEventListener("visibilitychange", onHide);
		};
	});

	/** Inside /v/<slug or id>: the vault and its ref for links (from that route's layout load), and its current view. */
	const inVault = $derived(page.data as { vault?: { name: string }; vaultRef?: string });
	const vault = $derived(inVault.vault ?? null);
	const current = $derived(vault ? vaultTabOf(page.url.pathname, page.params.slug ?? "") : null);

	async function signOut() {
		signingOut = true;
		// Send queued prefs first, but never hold sign-out on a slow network
		// (anything unsent stays queued in this browser for the next sign-in).
		// This browser's notifications go with the session: the next person here must not see them.
		await Promise.all([Promise.race([prefs.flush(), new Promise((r) => setTimeout(r, 2000))]), forgetPush(api)]);
		await authClient.signOut();
		window.location.href = "/";
	}
</script>

<div class="shell">
	<header>
		<a href="/dashboard" class="home" aria-label="Brainz dashboard"><Wordmark /></a>
		{#if vault}
			<a class="crumb" href="/v/{inVault.vaultRef}" title={vault.name}>{vault.name}</a>
			<nav class="vnav" aria-label="Vault views">
				{#each VAULT_TABS as t (t.id)}
					<a
						href="/v/{inVault.vaultRef}{t.path}"
						class:on={current === t.id}
						aria-current={current === t.id ? "page" : undefined}>{t.label}</a
					>
				{/each}
			</nav>
		{/if}
		<div class="right">
			<a
				href="/decisions"
				class="support decisions"
				class:on={page.url.pathname === "/decisions"}
				title="Decisions"
				aria-current={page.url.pathname === "/decisions" ? "page" : undefined}
				aria-label={inbox.count > 0 ? `Decisions, ${inbox.count} waiting` : "Decisions"}
			>
				<svg class="ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<path d="M2 9.5V13h12V9.5M2 9.5 4 3h8l2 6.5M2 9.5h3.5l1 1.75h3l1-1.75H14" fill="none" stroke="currentColor" stroke-width="1.5" />
				</svg>
				<span class="lbl">Decisions</span>
				{#if inbox.count > 0}<span class="count" data-testid="inbox-count">{inbox.count > 99 ? "99+" : inbox.count}</span>{/if}
			</a>
			<!-- On phones Decisions, Support and Account drop to icons (the label stays for screen readers), so the vault name keeps its room. -->
			<a href="https://brownmatter.ai/support" class="support" rel="noopener" title="Support">
				<svg class="ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5" />
					<path d="M6.1 6.2a2 2 0 1 1 2.6 1.9c-.5.2-.7.5-.7 1v.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
					<circle cx="8" cy="11.6" r="0.9" fill="currentColor" />
				</svg>
				<span class="lbl">Support</span>
			</a>
			<a
				href="/account"
				class="support"
				class:on={page.url.pathname === "/account"}
				title="Account"
				aria-current={page.url.pathname === "/account" ? "page" : undefined}
			>
				<svg class="ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
					<circle cx="8" cy="5.2" r="2.9" fill="currentColor" />
					<path d="M2.4 14.5a5.6 5.6 0 0 1 11.2 0Z" fill="currentColor" />
				</svg>
				<span class="lbl">Account</span>
			</a>
			<span class="who" title={data.user.email}>{data.user.email}</span>
			<ThemeToggle />
			<button type="button" class="out" onclick={signOut} disabled={signingOut}>Sign out</button>
		</div>
	</header>
	<div class="content">
		{@render children()}
	</div>
</div>

<style>
	.shell {
		display: flex;
		flex-direction: column;
		height: 100vh;
		height: 100dvh;
	}
	/* The pink field: the one loud surface in the app. Ink on pink only. */
	header {
		flex: none;
		display: flex;
		align-items: center;
		gap: 4px 14px;
		padding: 0 16px 0 12px;
		min-height: 52px;
		background: var(--shell);
		color: var(--shell-ink);
		--focus-ring: var(--shell-ink);
	}
	.crumb {
		position: relative;
		padding-left: 16px;
		max-width: 22ch;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-family: var(--font-display);
		font-stretch: 78%;
		font-weight: 800;
		font-size: 19px;
		line-height: 1;
		text-transform: uppercase;
		color: inherit;
	}
	.crumb::before {
		content: "";
		position: absolute;
		left: 0;
		top: 50%;
		width: 1px;
		height: 22px;
		transform: translateY(-50%) rotate(18deg);
		background: var(--shell-ink);
	}
	.crumb:hover {
		text-decoration: none;
	}
	/* The vault's views: ink tabs on the pink field, the current one solid ink. */
	.vnav {
		display: flex;
		align-items: center;
		gap: 2px;
		min-width: 0;
	}
	.vnav a {
		font: 700 11.5px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--shell-ink);
		padding: 9px 10px;
		border-radius: var(--radius);
		white-space: nowrap;
	}
	.vnav a:hover {
		background: rgb(17 17 17 / 0.1);
		text-decoration: none;
	}
	.vnav a.on {
		background: var(--shell-tab);
		color: var(--shell-tab-ink);
	}
	.home {
		color: inherit;
	}
	.home:hover {
		text-decoration: none;
	}
	.right {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		margin-left: auto;
	}
	.support,
	.out {
		font: 700 11px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: inherit;
		padding: 7px 8px;
		border-radius: var(--radius);
		border: 1px solid transparent;
		background: transparent;
		cursor: pointer;
	}
	.support {
		display: inline-flex;
		align-items: center;
	}
	.support:hover,
	.out:hover:not(:disabled) {
		background: rgb(17 17 17 / 0.1);
		text-decoration: none;
	}
	/* The current page's header link is marked like the current vault tab. */
	.support.on,
	.support.on:hover {
		background: var(--shell-tab);
		color: var(--shell-tab-ink);
	}
	.decisions {
		gap: 6px;
	}
	.count {
		min-width: 18px;
		padding: 3px 5px;
		margin: -4px 0;
		border-radius: var(--radius);
		text-align: center;
		font: 700 11px/1 var(--font-mono);
		font-stretch: 85%;
		letter-spacing: 0;
		background: var(--shell-tab);
		color: var(--shell-tab-ink);
	}
	.on .count {
		background: var(--shell-tab-ink);
		color: var(--shell-tab);
	}
	.ico {
		display: none;
	}
	.out {
		border-color: var(--shell-ink);
	}
	.out:disabled {
		opacity: 0.6;
		cursor: default;
	}
	.who {
		font: 500 11px/1 var(--font-mono);
		font-stretch: 85%;
		color: var(--shell-dim);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		padding: 0 6px;
	}
	.content {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
	}
	@media (max-width: 1100px) {
		.who {
			display: none;
		}
	}
	/* Narrow: the views drop to a second pink row that scrolls sideways. */
	@media (max-width: 860px) {
		header {
			flex-wrap: wrap;
			padding-top: 8px;
		}
		.vnav {
			order: 3;
			flex: 1 0 100%;
			overflow-x: auto;
			padding-bottom: 8px;
			scrollbar-width: none;
			/* the row scrolls: fade its trailing edge so the cut reads as more */
			mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent);
			padding-right: 28px;
		}
	}
	@media (max-width: 640px) {
		/* Support stays reachable on phones (SPEC-CLOUD: signed-in header). */
		.support,
		.out {
			padding: 7px 6px;
		}
		header {
			gap: 4px 10px;
		}
		.crumb {
			flex: 1 1 0;
			min-width: 0;
			max-width: none;
			font-size: 17px;
		}
		.right :global(.theme span) {
			display: none;
		}
		.ico {
			display: block;
		}
		.lbl {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip: rect(0 0 0 0);
			white-space: nowrap;
		}
	}
	/* Narrowest phones: the mark's tile alone carries the brand. */
	@media (max-width: 440px) {
		.home :global(.name) {
			display: none;
		}
	}
</style>
