/**
 * Notice to an already-registered address an agent tried to claim
 * (`Mailer.sendClaimNotice`): no token, the button only opens the sign-in page.
 */
import { BrainzEmail } from "./_components/brainz-email";

/** Sign-in page linked from the claim notice (no token — informational only). */
export const NOTICE_SIGN_IN_URL = "https://brainz.brownmatter.ai/login";

export const claimNoticeSubject = (): string => "An agent tried to attach a Brainz workspace to your email";

export default function ClaimNoticeEmail() {
  return (
    <BrainzEmail
      preview="You already have a Brainz account — sign in to review."
      heading="A workspace claim named your email"
      button={{ label: "Sign in to review", url: NOTICE_SIGN_IN_URL }}
      footnote="If this wasn't your agent, you can safely ignore this email."
    >
      An AI agent tried to attach a newly created Brainz workspace to your address — but you already have an account,
      so nothing was attached and no action is needed. If this was your agent, sign in and create an API key from your
      own vault's settings instead.
    </BrainzEmail>
  );
}
