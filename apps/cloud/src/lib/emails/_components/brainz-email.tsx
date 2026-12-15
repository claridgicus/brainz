/**
 * The shared Brainz transactional email: the Autopsy Plate look (DESIGN.md
 * "Transactional Email") built so desktop Outlook's Word engine renders it.
 *
 * Outlook-safe rules this layout keeps:
 *   - Structure is tables only (React Email `Container`/`Row`/`Column` plus a
 *     raw button table). Padding and backgrounds sit on `<td>`s, never on divs
 *     or tables, because Word ignores both there.
 *   - The card is a FIXED 520px table (`width` attribute, which Outlook obeys);
 *     a media query in <head> lets phones shrink it to 100%. No max-width is
 *     relied on.
 *   - The button is React Email's bulletproof `Button` (MSO hair-space padding)
 *     inside an ink-filled cell, so Outlook still shows a solid ink block.
 *   - Archivo is a web font with `mso-font-alt` and system fallback stacks;
 *     condensed width (`font-stretch`) and corner radii are decoration only.
 *   - Light colour scheme only: the brain-pink band is a brand surface and must
 *     not be inverted.
 *
 * Email clients don't render inline SVG, so 🧠 stands in for the zombie-brain
 * mark, on an ink tile as it is everywhere the mark meets the pink field.
 */
import type { CSSProperties, ReactNode } from "react";
import { Body, Button, Column, Container, Head, Heading, Html, Preview, Row, Text } from "@react-email/components";

/** Light-theme Autopsy Plate tokens (apps/cloud/src/app.css). */
export const colors = {
  plate: "#ebebe8",
  card: "#f8f8f6",
  hairline: "#d0cfcb",
  pink: "#e2457a",
  ink: "#111111",
  body: "#3a3936",
  dim: "#53524e",
} as const;

/** Self-hosted Archivo (variable width + weight), served by the cloud app. */
export const ARCHIVO_PATH = "/fonts/archivo-latin.woff2";
/** Production's copy: the font for an email whose link isn't an http(s) URL. */
export const ARCHIVO_URL = `https://brainz.brownmatter.ai${ARCHIVO_PATH}`;

/**
 * The font from the app that sent the email: the origin of its link (the
 * button), so dev and preview emails load their own copy, not production's.
 */
export function archivoUrlFor(link: string): string {
  try {
    const u = new URL(link);
    return u.protocol === "https:" || u.protocol === "http:" ? `${u.origin}${ARCHIVO_PATH}` : ARCHIVO_URL;
  } catch {
    return ARCHIVO_URL;
  }
}

export const SANS = "Archivo, 'Helvetica Neue', Helvetica, Arial, sans-serif";
/** Condensed caps: Archivo narrowed, else the narrow system faces, else plain sans. */
export const CONDENSED =
  "Archivo, 'Archivo Narrow', 'Arial Narrow', 'Helvetica Neue', Helvetica, Arial, sans-serif";
export const MONO = "Menlo, Consolas, 'Courier New', monospace";

/** Card width in px: fixed for Outlook, 100% on phones via the media query. */
export const CARD_WIDTH = 520;

const headCss = (fontUrl: string) => `
@font-face {
  font-family: 'Archivo';
  font-style: normal;
  font-weight: 100 900;
  font-stretch: 62% 125%;
  mso-font-alt: 'Arial';
  src: url(${fontUrl}) format('woff2');
}
@media only screen and (max-width: 600px) {
  .bz-card { width: 100% !important; }
  .bz-pad { padding-left: 20px !important; padding-right: 20px !important; }
}
`;

export interface BrainzEmailProps {
  /** Inbox snippet shown after the subject. */
  preview: string;
  heading: string;
  /** The one call to action. */
  button: { label: string; url: string };
  /** Body copy above the button. */
  children: ReactNode;
  /** Small print under the button. */
  footnote: string;
}

const cell = { cellPadding: 0, cellSpacing: 0, border: 0, role: "presentation" } as const;
/** Outlook honours line-height exactly only with this MSO rule (not in csstype). */
const exactly = { msoLineHeightRule: "exactly" } as CSSProperties;

export function BrainzEmail({ preview, heading, button, children, footnote }: BrainzEmailProps) {
  return (
    <Html lang="en" dir="ltr">
      <Head>
        <meta name="color-scheme" content="light only" />
        <meta name="supported-color-schemes" content="light only" />
        <style dangerouslySetInnerHTML={{ __html: headCss(archivoUrlFor(button.url)) }} />
      </Head>
      <Preview>{preview}</Preview>
      <Body style={{ backgroundColor: colors.plate, margin: 0, padding: "32px 12px", fontFamily: SANS, color: colors.ink }}>
        <Container
          width={CARD_WIDTH}
          className="bz-card"
          style={{ maxWidth: `${CARD_WIDTH}px`, backgroundColor: colors.card, border: `1px solid ${colors.hairline}` }}
        >
          {/* Pink header band: ink tile with the mark, then the BRAINZ wordmark. */}
          <Row>
            <Column className="bz-pad" style={{ backgroundColor: colors.pink, padding: "14px 24px" }}>
              <table {...cell}>
                <tbody>
                  <tr>
                    <td
                      width={30}
                      height={30}
                      align="center"
                      valign="middle"
                      data-skip-in-text="true"
                      style={{ width: 30, height: 30, backgroundColor: colors.ink, borderRadius: 2, fontSize: 17, lineHeight: "30px", ...exactly }}
                    >
                      🧠
                    </td>
                    <td
                      valign="middle"
                      style={{
                        paddingLeft: 10,
                        fontFamily: CONDENSED,
                        fontSize: 21,
                        lineHeight: "30px",
                        ...exactly,
                        fontWeight: 800,
                        fontStretch: "condensed",
                        letterSpacing: "0.02em",
                        textTransform: "uppercase",
                        color: colors.ink,
                      }}
                    >
                      Brainz
                    </td>
                  </tr>
                </tbody>
              </table>
            </Column>
          </Row>
          <Row>
            <Column className="bz-pad" style={{ padding: "28px 24px 26px" }}>
              <Heading
                as="h1"
                style={{
                  margin: "0 0 14px",
                  fontFamily: CONDENSED,
                  fontSize: 26,
                  lineHeight: "30px",
                  ...exactly,
                  fontWeight: 800,
                  fontStretch: "condensed",
                  textTransform: "uppercase",
                  color: colors.ink,
                }}
              >
                {heading}
              </Heading>
              <Text style={{ margin: "0 0 24px", fontSize: 15, lineHeight: "23px", color: colors.body }}>{children}</Text>
              {/* Ink cell behind the bulletproof button: Outlook fills it even when it trims the anchor's box. */}
              <table {...cell}>
                <tbody>
                  <tr>
                    <td style={{ backgroundColor: colors.ink, borderRadius: 2 }}>
                      <Button
                        href={button.url}
                        data-skip-in-text="true"
                        style={{
                          backgroundColor: colors.ink,
                          color: colors.card,
                          fontFamily: SANS,
                          fontSize: 13,
                          fontWeight: 700,
                          letterSpacing: "0.06em",
                          textTransform: "uppercase",
                          padding: "13px 20px",
                          borderRadius: 2,
                        }}
                      >
                        {button.label}
                      </Button>
                    </td>
                  </tr>
                </tbody>
              </table>
              {/* 24px gap as a fixed-height cell: Outlook ignores margins on tables. */}
              <table {...cell} width="100%">
                <tbody>
                  <tr>
                    <td height={24} style={{ height: 24, fontSize: 0, lineHeight: "24px", ...exactly }}>
                      &nbsp;
                    </td>
                  </tr>
                </tbody>
              </table>
              <Text style={{ margin: 0, fontSize: 13, lineHeight: "20px", color: colors.dim }}>{footnote}</Text>
              <table {...cell} width="100%" style={{ marginTop: 16 }}>
                <tbody>
                  <tr>
                    <td style={{ paddingTop: 14, borderTop: `1px solid ${colors.hairline}` }}>
                      <Text
                        style={{
                          margin: 0,
                          fontFamily: MONO,
                          fontSize: 12,
                          lineHeight: "18px",
                          color: colors.dim,
                          wordBreak: "break-all",
                        }}
                      >
                        Or paste this link:
                        <br />
                        {button.url}
                      </Text>
                    </td>
                  </tr>
                </tbody>
              </table>
            </Column>
          </Row>
        </Container>
        <Container width={CARD_WIDTH} className="bz-card" style={{ maxWidth: `${CARD_WIDTH}px` }}>
          <Row>
            <Column style={{ paddingTop: 16 }}>
              <Text style={{ margin: 0, fontSize: 12, lineHeight: "18px", color: colors.dim, textAlign: "center" }}>
                Brainz is a Brownmatter product.
              </Text>
            </Column>
          </Row>
        </Container>
      </Body>
    </Html>
  );
}
