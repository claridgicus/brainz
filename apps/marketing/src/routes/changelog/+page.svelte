<script lang="ts">
	import Seo from "#lib/components/Seo.svelte";
	import { changelogDays, formatDate, textParts } from "#lib/changelog.ts";
	import { GITHUB_URL } from "#lib/links.ts";

	const title = "Changelog — Brainz";
	const description =
		"What changed in Brainz: new features, fixes and improvements, by the day they shipped.";
	const days = changelogDays();
</script>

<Seo {title} {description} path="/changelog" />
<svelte:head>
	<link rel="alternate" type="application/atom+xml" title="Brainz changelog" href="/changelog.xml" />
</svelte:head>

<div class="container changelog">
	<header class="head">
		<h1>Changelog</h1>
		<p class="lede">
			What shipped in Brainz, newest first. Written from each landing's commits.
			<a href="/changelog.xml" data-sveltekit-reload>Atom feed</a>
		</p>
	</header>

	{#if days.length === 0}
		<p class="empty">Nothing has shipped yet.</p>
	{/if}

	{#each days as day (day.date)}
		<section class="day" id={day.date} aria-labelledby="d-{day.date}">
			<h2 id="d-{day.date}" class="date">
				<a href="#{day.date}"><time datetime={day.date}>{formatDate(day.date)}</time></a>
			</h2>
			<div class="groups">
				{#each day.groups as group (group.key)}
					<div class="group" data-group={group.key}>
						<h3>{group.label}</h3>
						<ul>
							{#each group.items as item (item.sha + item.text)}
								<li>
									{#if item.breaking}<span class="breaking">Breaking</span>{/if}
									{#each textParts(item.text) as part}{#if part.code}<code>{part.text}</code
											>{:else}{part.text}{/if}{/each}
									{#if item.pr}
										<a class="pr" href="{GITHUB_URL}/pull/{item.pr}" rel="noopener">#{item.pr}</a>
									{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/each}
			</div>
		</section>
	{/each}
</div>

<style>
	.changelog {
		padding-top: 56px;
		padding-bottom: 96px;
		max-width: 960px;
	}
	.head h1 {
		font-size: clamp(48px, 9vw, 112px);
	}
	.lede {
		color: var(--text-dim);
		font-size: 18px;
		max-width: 60ch;
		margin-bottom: 48px;
	}
	.lede a {
		font: 700 12px/1 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		margin-left: 8px;
		white-space: nowrap;
	}
	.empty {
		color: var(--text-dim);
	}
	.day {
		display: grid;
		grid-template-columns: 200px 1fr;
		gap: 32px;
		padding: 32px 0;
		border-top: 1px solid var(--rule);
	}
	.date {
		font-size: 32px;
		margin: 0;
	}
	.date a {
		color: inherit;
		text-decoration: none;
	}
	.date a:hover {
		color: var(--accent);
	}
	.groups {
		display: flex;
		flex-direction: column;
		gap: 24px;
		min-width: 0;
	}
	.group h3 {
		font: 700 12px/1 var(--font-mono);
		font-stretch: 85%;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--text-dim);
		margin: 0 0 12px;
		padding-bottom: 8px;
		border-bottom: 1px solid var(--border);
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	li {
		position: relative;
		padding-left: 18px;
		max-width: 72ch;
		overflow-wrap: anywhere;
	}
	li::before {
		content: "";
		position: absolute;
		left: 0;
		top: 0.68em;
		width: 8px;
		height: 2px;
		background: var(--shell);
	}
	.breaking {
		display: inline-block;
		margin-right: 8px;
		padding: 2px 6px;
		border-radius: var(--radius-btn);
		background: var(--shell);
		color: var(--shell-ink);
		font: 700 10.5px/1.4 var(--font-sans);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		vertical-align: 1px;
	}
	.pr {
		margin-left: 6px;
		font: 500 12px/1 var(--font-mono);
		font-stretch: 85%;
		white-space: nowrap;
	}
	@media (max-width: 720px) {
		.day {
			grid-template-columns: 1fr;
			gap: 16px;
		}
		.date {
			font-size: 28px;
		}
	}
</style>
