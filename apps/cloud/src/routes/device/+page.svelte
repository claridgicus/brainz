<script lang="ts">
	import AuthCard from "#lib/components/AuthCard.svelte";

	/**
	 * Approve a terminal login (see +page.server.ts). Plain forms, so it works
	 * without JS: the code entry is a GET to this page, Approve and Deny are
	 * POSTs that carry the code and the account shown.
	 */
	let { data, form } = $props();

	const fmtTime = (iso: string) =>
		new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

	// A double click would send the decision twice, and the second answer ("no such code") would hide the first.
	let sent = false;
	const once = (e: SubmitEvent) => {
		if (sent) e.preventDefault();
		sent = true;
	};
</script>

<!-- Coming back with the browser's Back button may restore the page as it was left. -->
<svelte:window onpageshow={() => (sent = false)} />

<svelte:head><title>Sign in a device — Brainz</title></svelte:head>

{#if form?.decided === "approved"}
	<AuthCard heading="Device signed in">
		<p class="intro" role="status">
			<strong>{form.clientName}</strong> is now signed in to your account. Go back to your terminal; it
			carries on by itself.
		</p>
		<p class="intro muted">You can revoke it at any time under Signed-in devices on your account page.</p>
		<a href="/account" class="btn wide">Go to your account</a>
	</AuthCard>
{:else if form?.decided === "denied"}
	<AuthCard heading="Request denied">
		<p class="intro" role="status"><strong>{form.clientName}</strong> was not signed in.</p>
		<a href="/dashboard" class="btn wide">Go to your dashboard</a>
	</AuthCard>
{:else if data.status === "review" && !form?.error}
	<AuthCard heading="Sign in this device?">
		<p class="intro muted">
			A program calling itself <strong>{data.request.clientName}</strong> wants to use Brainz as
			<strong>{data.userEmail}</strong>.
		</p>
		<dl class="details">
			<div>
				<dt>Code</dt>
				<dd><code class="code">{data.userCode}</code></dd>
			</div>
			<div>
				<dt>Asked from</dt>
				<dd>{data.request.ip ? `IP address ${data.request.ip}` : "An unknown IP address"}</dd>
			</div>
			<div>
				<dt>Asked at</dt>
				<dd>{fmtTime(data.request.createdAt)}</dd>
			</div>
			<div>
				<dt>It will be able to</dt>
				<dd>
					List and create vaults, create and revoke API keys for the vaults you own (a key can read and
					change its vault), and create and rotate service keys, until you revoke it
				</dd>
			</div>
		</dl>
		<p class="warn" role="note">
			Only approve if you just ran <code>brainz login</code> yourself and your terminal shows this same
			code. If someone sent you this link or code, deny it.
		</p>
		<form method="POST" action="?/approve" onsubmit={once}>
			<input type="hidden" name="code" value={data.userCode} />
			<input type="hidden" name="account" value={data.userId} />
			<button type="submit" class="btn btn-primary wide">Approve</button>
		</form>
		<form method="POST" action="?/deny" onsubmit={once}>
			<input type="hidden" name="code" value={data.userCode} />
			<input type="hidden" name="account" value={data.userId} />
			<button type="submit" class="btn btn-ghost wide">Deny</button>
		</form>
	</AuthCard>
{:else}
	{@const error = form?.error ?? (data.status === "enter" ? data.error : null)}
	<AuthCard heading="Sign in a device">
		<p class="intro muted">
			Enter the code your terminal shows after <code>brainz login</code>. You'll see who is asking before
			you approve.
		</p>
		<form method="GET" action="/device">
			<div class="field">
				<label for="device-code">Code</label>
				<input
					id="device-code"
					class="input code"
					name="code"
					value={data.status === "enter" ? data.typed : ""}
					placeholder="BCDF-GHJK"
					autocomplete="off"
					autocapitalize="characters"
					spellcheck="false"
					maxlength="20"
					required
					aria-invalid={error ? "true" : undefined}
					aria-describedby={error ? "device-error" : undefined}
				/>
			</div>
			{#if error}<p id="device-error" class="error-text" role="alert">{error}</p>{/if}
			<button type="submit" class="btn btn-primary wide">Continue</button>
		</form>
	</AuthCard>
{/if}

<style>
	.intro {
		font-size: 13.5px;
		margin: 0 0 16px;
		overflow-wrap: anywhere;
	}
	.intro strong {
		color: var(--text);
	}
	.details {
		margin: 0 0 16px;
		padding: 12px 14px;
		background: var(--bg-deep);
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.details dt {
		font-size: 11.5px;
		font-weight: 600;
		color: var(--text-dim);
		text-transform: uppercase;
		letter-spacing: 0.06em;
	}
	.details dd {
		margin: 2px 0 0;
		font-size: 13.5px;
		overflow-wrap: anywhere;
	}
	.code {
		letter-spacing: 0.08em;
	}
	dd .code {
		font-size: 18px;
	}
	.warn {
		font-size: 12.5px;
		margin: 0 0 16px;
		padding: 10px 12px;
		border: 1px solid var(--warn);
		background: color-mix(in srgb, var(--warn) 9%, transparent);
		border-radius: var(--radius);
	}
	.wide {
		width: 100%;
		margin-top: 8px;
	}
</style>
