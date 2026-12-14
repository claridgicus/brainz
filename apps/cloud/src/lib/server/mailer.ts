/**
 * Outbound email — magic links and (future) invites.
 *
 * Two implementations behind one `Mailer` interface, selected by whether the
 * Cloudflare `send_email` binding is present:
 *   - `MailChannelsMailer` — production. Sends through the `SEND_EMAIL`
 *     Worker binding, FROM `no-reply@brownmatter.ai`, DKIM-signed. Requires
 *     the DNS/DKIM records the deploy runbook sets up. (Name is historical:
 *     Cloudflare retired the MailChannels transport in Aug 2024; the binding
 *     now sends through Cloudflare's native Email Service — same binding, same
 *     DKIM setup.)
 *   - `DevMailer` — local dev / tests / any deploy without the binding. Logs
 *     the link URL to stderr instead of sending, and records it in-memory so a
 *     harness can capture it (see `lastLink`). NEVER used when the binding
 *     exists, so tokens are never console-logged in production.
 *
 * Templates are React Email components in src/lib/emails (Outlook-safe,
 * table-based, one clear button), rendered here to HTML plus a plain-text part
 * derived from it. Email clients don't render inline SVG, so the layout uses
 * the closest robust emoji, 🧠, for the zombie-brain mark. Nothing here logs
 * the token in prod.
 */
import { createMimeMessage } from "mimetext";
import type { SendEmail } from "@cloudflare/workers-types";
import { createElement, type ReactElement } from "react";
import { render, toPlainText } from "@react-email/render";
import ClaimApprovalEmail, { claimApprovalSubject } from "../emails/claim-approval";
import ClaimNoticeEmail, { claimNoticeSubject } from "../emails/claim-notice";
import InviteEmail, { inviteSubject } from "../emails/invite";
import MagicLinkEmail, { magicLinkSubject } from "../emails/magic-link";

// `cloudflare:email` (provides `EmailMessage` for the send_email binding) is a
// workerd-only built-in with no Node implementation. A STATIC top-level import
// breaks the SvelteKit build, because adapter-cloudflare evaluates the SSR
// bundle in Node to prerender/emit the worker. Import it LAZILY at runtime
// (inside send()) so the module scheme is only resolved by workerd, never by
// Node during the build. The unit test stubs this same module via vi.mock.
async function loadEmailMessageCtor(): Promise<
  new (from: string, to: string, raw: string) => unknown
> {
  const mod = (await import("cloudflare:email")) as {
    EmailMessage: new (from: string, to: string, raw: string) => unknown;
  };
  return mod.EmailMessage;
}

export interface Mailer {
  /** Deliver a magic sign-in link to `to`. */
  sendMagicLink(args: { to: string; url: string }): Promise<void>;
  /**
   * Deliver a vault-invite link (Wave M): `url` is the one-time
   * `/invite/<token>` link, `role` the role the invite grants.
   */
  sendInvite?(args: { to: string; url: string; vaultName: string; role: string }): Promise<void>;
  /**
   * Deliver a claim-approval link (Wave G): an agent provisioned a workspace
   * and wants to attach it to this email — the human reviews and approves at
   * `url`. Email is the ONLY channel this URL ever travels on.
   */
  sendClaimApproval?(args: {
    to: string;
    url: string;
    vaultName: string;
    keyName: string;
    keyPrefix: string;
  }): Promise<void>;
  /**
   * Notice to an ALREADY-REGISTERED address an agent tried to claim: no token,
   * no link to act on — just "sign in to review".
   */
  sendClaimNotice?(args: { to: string }): Promise<void>;
}

/** Sender identity — must be an address on the DKIM-configured sending domain. */
export const FROM_ADDRESS = "no-reply@brownmatter.ai";
export const FROM_NAME = "Brainz";

// ----------------------------------------------------------------- templates

interface Template {
  subject: string;
  text: string;
  html: string;
}

/**
 * Render one React Email template to the HTML part, and derive the plain-text
 * part from that same HTML so the two can never drift. The components live in
 * src/lib/emails (one file per email, previewed with `npm run email:preview`).
 */
async function renderTemplate(subject: string, element: ReactElement): Promise<Template> {
  const html = await render(element);
  // Table cells each become a block in text; drop the blank ones they leave.
  const text = toPlainText(html)
    .replace(/^[ \t\u00a0]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { subject, html, text };
}

export function magicLinkTemplate(url: string): Promise<Template> {
  return renderTemplate(magicLinkSubject(), createElement(MagicLinkEmail, { url }));
}

export function claimApprovalTemplate(args: {
  url: string;
  vaultName: string;
  keyName: string;
  keyPrefix: string;
}): Promise<Template> {
  return renderTemplate(claimApprovalSubject(), createElement(ClaimApprovalEmail, args));
}

export function claimNoticeTemplate(): Promise<Template> {
  return renderTemplate(claimNoticeSubject(), createElement(ClaimNoticeEmail));
}

export function inviteTemplate(args: { url: string; vaultName: string; role: string }): Promise<Template> {
  return renderTemplate(inviteSubject(args), createElement(InviteEmail, args));
}

// ------------------------------------------------------------ implementations

/** Production mailer over the Cloudflare `send_email` binding. */
export class MailChannelsMailer implements Mailer {
  constructor(private readonly binding: SendEmail) {}

  private async send(to: string, build: () => Promise<Template>): Promise<void> {
    // Cloudflare's `send_email` binding accepts a raw-MIME `EmailMessage`:
    //   new EmailMessage(fromAddr, toAddr, rawMimeString)  →  binding.send(msg)
    // We build the MIME with `mimetext` (pure-JS, Workers-safe): sender,
    // recipient, subject, then BOTH a text/plain and a text/html part so
    // clients render the branded HTML with a plain-text fallback. This is the
    // authoritative, universally-supported API — the older object/builder
    // overload was NOT delivering (send() effectively no-op/threw), which is
    // why 200s were returned but no email arrived.
    //
    // GRACEFUL DEGRADATION (intentional): the real `send_email` binding THROWS
    // when it cannot deliver — e.g. the sending domain is not onboarded for
    // Email Sending, the sender identity is unverified, or the recipient is a
    // non-verified address on an Email-Routing-only setup. Letting that throw
    // propagate would 500 the sign-in request even though Better Auth already
    // minted a valid token. Instead we swallow the error and log it LOUDLY
    // (name + message + stack + cause) so the real Cloudflare error is
    // unmissable in `wrangler tail`. The magic-link token still exists; only
    // DELIVERY failed. On success this method is silent (no log line).
    try {
      // Rendering sits inside the try too: a template failure is a delivery
      // failure, logged the same way, never a 500 on the auth request.
      const tpl = await build();
      const mime = createMimeMessage();
      mime.setSender({ name: FROM_NAME, addr: FROM_ADDRESS });
      mime.setRecipient(to);
      mime.setSubject(tpl.subject);
      // text/plain first (fallback), then text/html (preferred by clients).
      mime.addMessage({ contentType: "text/plain", data: tpl.text });
      mime.addMessage({ contentType: "text/html", data: tpl.html });

      const EmailMessage = await loadEmailMessageCtor();
      const message = new EmailMessage(FROM_ADDRESS, to, mime.asRaw());
      // The first SendEmail.send overload takes a raw-MIME EmailMessage.
      await this.binding.send(message as Parameters<SendEmail["send"]>[0]);
    } catch (err) {
      logSendFailure(to, err);
      // Deliberately not rethrown: a delivery failure must not fail the
      // (already-successful) auth request or leak that send failed to the user.
    }
  }

  async sendMagicLink({ to, url }: { to: string; url: string }): Promise<void> {
    await this.send(to, () => magicLinkTemplate(url));
  }

  async sendInvite(args: { to: string; url: string; vaultName: string; role: string }): Promise<void> {
    await this.send(args.to, () => inviteTemplate(args));
  }

  async sendClaimApproval(args: {
    to: string;
    url: string;
    vaultName: string;
    keyName: string;
    keyPrefix: string;
  }): Promise<void> {
    await this.send(args.to, () => claimApprovalTemplate(args));
  }

  async sendClaimNotice({ to }: { to: string }): Promise<void> {
    await this.send(to, () => claimNoticeTemplate());
  }
}

/**
 * Log an email-send failure loudly (name + message + stack + any nested cause)
 * so the real Cloudflare error is unmissable in `wrangler tail`. A real send
 * failure must never be silent. Never includes the token/URL.
 */
function logSendFailure(to: string, err: unknown): void {
  const name = err instanceof Error ? err.name : "NonError";
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error && err.stack ? ` stack=${err.stack}` : "";
  const cause =
    err instanceof Error && err.cause
      ? ` cause=${String((err.cause as Error)?.message ?? err.cause)}`
      : "";
  // eslint-disable-next-line no-console
  console.error(`[mailer] email send FAILED to ${to}: ${name}: ${message}${cause}${stack}`);
}

/**
 * Dev/test mailer: logs the link to stderr and remembers the last one so a
 * harness can follow it. Only selected when the `send_email` binding is
 * absent, so this never runs (and never logs a token) in production.
 */
export class DevMailer implements Mailer {
  /** The most recent magic-link URL "sent" — for e2e capture. */
  lastLink: { to: string; url: string } | null = null;

  async sendMagicLink({ to, url }: { to: string; url: string }): Promise<void> {
    this.lastLink = { to, url };
    // eslint-disable-next-line no-console
    console.error(`[DevMailer] magic link for ${to}: ${url}`);
  }

  async sendInvite({
    to,
    url,
    vaultName,
    role,
  }: {
    to: string;
    url: string;
    vaultName: string;
    role: string;
  }): Promise<void> {
    this.lastLink = { to, url };
    // eslint-disable-next-line no-console
    console.error(`[DevMailer] invite for ${to} to ${vaultName} as ${role}: ${url}`);
  }

  async sendClaimApproval({
    to,
    url,
  }: {
    to: string;
    url: string;
    vaultName: string;
    keyName: string;
    keyPrefix: string;
  }): Promise<void> {
    this.lastLink = { to, url };
    // eslint-disable-next-line no-console
    console.error(`[DevMailer] claim approval for ${to}: ${url}`);
  }

  async sendClaimNotice({ to }: { to: string }): Promise<void> {
    // No token URL exists for a notice; capture the sign-in destination so
    // harnesses can still observe the send.
    this.lastLink = { to, url: "/login" };
    // eslint-disable-next-line no-console
    console.error(`[DevMailer] claim notice for ${to} (already registered — no token)`);
  }
}

/**
 * Pick a mailer: MailChannels when the `send_email` binding exists, else the
 * dev logger. In production the binding is always present (wrangler.jsonc), so
 * links are only ever emailed — never console-logged.
 */
export function createMailer(env: { SEND_EMAIL?: SendEmail }): Mailer {
  return env.SEND_EMAIL ? new MailChannelsMailer(env.SEND_EMAIL) : new DevMailer();
}
