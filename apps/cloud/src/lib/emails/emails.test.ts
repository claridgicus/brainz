/**
 * Snapshot + Outlook-safety tests for every transactional email.
 *
 * Each template is rendered through the mailer (the exact HTML and plain-text
 * parts production sends) with its preview props, and both parts are kept as
 * readable files under __snapshots__/ (open the .html in a browser to eyeball
 * a change; `npm run email:preview` gives the live preview).
 */
import { describe, expect, it } from "vitest";
import {
  claimApprovalTemplate,
  claimNoticeTemplate,
  inviteTemplate,
  magicLinkTemplate,
} from "../server/mailer";
import { ARCHIVO_URL, archivoUrlFor, CARD_WIDTH } from "./_components/brainz-email";
import ClaimApprovalEmail from "./claim-approval";
import { NOTICE_SIGN_IN_URL } from "./claim-notice";
import InviteEmail from "./invite";
import MagicLinkEmail from "./magic-link";

const cases = [
  {
    name: "magic-link",
    url: MagicLinkEmail.PreviewProps.url,
    heading: "Sign in to Brainz",
    build: () => magicLinkTemplate(MagicLinkEmail.PreviewProps.url),
  },
  {
    name: "invite",
    url: InviteEmail.PreviewProps.url,
    heading: "Join Acme Brain",
    build: () => inviteTemplate(InviteEmail.PreviewProps),
  },
  {
    name: "claim-approval",
    url: ClaimApprovalEmail.PreviewProps.url,
    heading: "An agent set up a Brainz workspace",
    build: () => claimApprovalTemplate(ClaimApprovalEmail.PreviewProps),
  },
  {
    name: "claim-notice",
    url: NOTICE_SIGN_IN_URL,
    heading: "A workspace claim named your email",
    build: () => claimNoticeTemplate(),
  },
];

describe.each(cases)("$name email", ({ name, url, heading, build }) => {
  it("matches the HTML and plain-text snapshots", async () => {
    const tpl = await build();
    await expect(tpl.html).toMatchFileSnapshot(`./__snapshots__/${name}.html`);
    await expect(`Subject: ${tpl.subject}\n\n${tpl.text}\n`).toMatchFileSnapshot(`./__snapshots__/${name}.txt`);
  });

  it("is laid out for Outlook's Word engine: fixed-width tables, no div structure", async () => {
    const { html } = await build();
    // The card is a fixed-width table (Outlook ignores max-width), shrunk on phones by the media query.
    expect(html).toContain(`width="${CARD_WIDTH}" class="bz-card"`);
    expect(html).toMatch(/@media only screen and \(max-width: 600px\)[^}]*\.bz-card \{ width: 100% !important; \}/);
    // Only the hidden preheader uses divs; everything visible is tables. (No
    // exact div count: how React Email's Preview pads the preheader is its own.)
    const firstDiv = html.indexOf("<div");
    expect(html.slice(firstDiv, html.indexOf(">", firstDiv))).toMatch(/display:none/);
    expect(html.slice(html.indexOf("<table"))).not.toContain("<div");
    expect(html).not.toMatch(/display:\s*flex|display:\s*grid/);
    // Padding and backgrounds live on cells, never on the tables Word ignores them on.
    expect(html).not.toMatch(/<table[^>]*style="[^"]*padding/);
    // Bulletproof button: MSO hair-space padding inside an ink-filled cell.
    expect(html).toMatch(/<td style="background-color:#111111[^"]*"><a /);
    expect(html).toContain("mso-padding-alt:0px");
    expect(html).toContain("<!--[if mso]>");
    // Web font with an Outlook alternate and a system fallback stack.
    expect(html).toContain("mso-font-alt: 'Arial'");
    expect(html).toContain("Archivo, &#x27;Archivo Narrow&#x27;, &#x27;Arial Narrow&#x27;");
    // Pink brand band must not be colour-inverted.
    expect(html).toContain('<meta name="color-scheme" content="light only"/>');
  });

  it("has one button to the link and a plain-text part that carries it", async () => {
    const tpl = await build();
    const hrefs = [...tpl.html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    expect(hrefs).toEqual([url]);
    expect(tpl.html).toContain(heading);
    // Text: heading, the link on its own (no button label glued to it), the footer.
    expect(tpl.text).toContain(heading.toUpperCase());
    expect(tpl.text).toContain(url);
    expect(tpl.text).not.toMatch(/<[a-z]/i);
    expect(tpl.text).toContain("Brainz is a Brownmatter product.");
  });
});

describe("the Archivo font", () => {
  it("comes from the app that sent the email, so dev and preview never load production's", async () => {
    const { html } = await magicLinkTemplate("http://localhost:5173/api/auth/magic-link/verify?token=t");
    expect(html).toContain("src: url(http://localhost:5173/fonts/archivo-latin.woff2)");
    expect(html).not.toContain(ARCHIVO_URL);
  });

  it("falls back to production's copy for a link that isn't an http(s) URL", () => {
    expect(archivoUrlFor("https://brainz-preview.example.dev/invite/x")).toBe(
      "https://brainz-preview.example.dev/fonts/archivo-latin.woff2",
    );
    expect(archivoUrlFor("not a url")).toBe(ARCHIVO_URL);
    expect(archivoUrlFor("mailto:x@example.com")).toBe(ARCHIVO_URL);
  });
});
