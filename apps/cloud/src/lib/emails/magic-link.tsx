/** Magic sign-in link (Better Auth `magicLink` plugin → `Mailer.sendMagicLink`). */
import { BrainzEmail } from "./_components/brainz-email";

export interface MagicLinkEmailProps {
  url: string;
}

export const magicLinkSubject = (): string => "Sign in to Brainz";

export default function MagicLinkEmail({ url }: MagicLinkEmailProps) {
  return (
    <BrainzEmail
      preview="Your one-time sign-in link for Brainz."
      heading="Sign in to Brainz"
      button={{ label: "Sign in to Brainz", url }}
      footnote="This link works once. Requesting a new one invalidates older links."
    >
      Click the button below to sign in. This link is single-use and expires in about 15 minutes. If you didn't
      request it, you can safely ignore this email.
    </BrainzEmail>
  );
}

MagicLinkEmail.PreviewProps = {
  url: "https://brainz.brownmatter.ai/api/auth/magic-link/verify?token=preview-token",
} satisfies MagicLinkEmailProps;
