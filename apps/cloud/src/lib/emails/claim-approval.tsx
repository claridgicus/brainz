/** An agent-provisioned workspace asks to attach to this email (`Mailer.sendClaimApproval`). */
import { BrainzEmail } from "./_components/brainz-email";

export interface ClaimApprovalEmailProps {
  url: string;
  vaultName: string;
  keyName: string;
  keyPrefix: string;
}

export const claimApprovalSubject = (): string =>
  "An agent set up a Brainz workspace for you — review and approve";

export default function ClaimApprovalEmail({ url, vaultName, keyName, keyPrefix }: ClaimApprovalEmailProps) {
  return (
    <BrainzEmail
      preview="Approve attaching an agent-created Brainz workspace to your email."
      heading="An agent set up a Brainz workspace"
      button={{ label: "Review and approve", url }}
      footnote="This link expires in 24 hours and works once. If you didn't expect this, you can ignore it — nothing was attached to your email."
    >
      An AI agent created a Brainz workspace (vault "{vaultName}") and wants to attach it to your email. The agent
      keeps access through its API key "{keyName}" ({keyPrefix}). If you approve, the workspace becomes yours and
      stays; if you do nothing, it expires on its own. Review the details and decide below.
    </BrainzEmail>
  );
}

ClaimApprovalEmail.PreviewProps = {
  url: "https://brainz.brownmatter.ai/claim/preview-token",
  vaultName: "Agent Vault",
  keyName: "agent-signup",
  keyPrefix: "bz_a1B2c…",
} satisfies ClaimApprovalEmailProps;
