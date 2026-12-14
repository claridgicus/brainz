/** Vault invite, sent on create and on resend (`Mailer.sendInvite`). */
import { BrainzEmail } from "./_components/brainz-email";

export interface InviteEmailProps {
  url: string;
  vaultName: string;
  role: string;
}

export const inviteSubject = ({ vaultName, role }: InviteEmailProps): string =>
  `You've been invited to ${vaultName} on Brainz as ${role}`;

export default function InviteEmail({ url, vaultName, role }: InviteEmailProps) {
  return (
    <BrainzEmail
      preview={`Join ${vaultName} on Brainz as ${role}.`}
      heading={`Join ${vaultName}`}
      button={{ label: "Accept invite", url }}
      footnote="If you weren't expecting this, you can ignore it — nothing happens without accepting."
    >
      You've been invited to the {vaultName} knowledge graph on Brainz as {role}. Click below to accept and sign in —
      no password needed. This link works once and expires in 14 days.
    </BrainzEmail>
  );
}

InviteEmail.PreviewProps = {
  url: "https://brainz.brownmatter.ai/invite/preview-token",
  vaultName: "Acme Brain",
  role: "editor",
} satisfies InviteEmailProps;
