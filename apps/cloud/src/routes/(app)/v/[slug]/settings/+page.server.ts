import type {
  AccountDreaming,
  ConceptTypeEntry,
  ConnectedApp,
  VaultDreaming,
  VaultInvite,
  VaultMember,
} from "@brainz/contracts";
import { createApi, roleOf } from "#lib/api.ts";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ fetch, parent }) => {
  const { vault } = await parent();
  const api = createApi(fetch);
  const isOwner = roleOf(vault) === "owner";

  // Keys + invites + public status are owner-only surfaces (the API 404s them
  // for everyone else); members is visible to every member. Members/invites load
  // best-effort — `null` renders an inline error instead of a 500 page.
  // Concept types are visible to every member (viewer+); best-effort so the
  // page still renders if a fetch hiccups.
  // Dreaming is about the signed-in user's own account (BYOK key + spend), so
  // every member sees it; best-effort like the rest. The vault's own dreaming
  // settings + diary are visible to every member (editable by editor+).
  // Connected apps are the user's own OAuth grants; the page filters them to
  // this vault (the full list is on /account).
  const [keys, members, invites, publicStatus, types, dreaming, vaultDreaming, connectedApps] = await Promise.all([
    isOwner ? api.listKeys(vault.id) : Promise.resolve([]),
    api.listMembers(vault.id).catch(() => null as VaultMember[] | null),
    isOwner
      ? api.listInvites(vault.id).catch(() => null as VaultInvite[] | null)
      : Promise.resolve([] as VaultInvite[]),
    isOwner
      ? api.getPublicStatus(vault.id).catch(() => null)
      : Promise.resolve(null),
    api.listTypes(vault.id).catch(() => null as ConceptTypeEntry[] | null),
    api.getAccountDreaming().catch(() => null as AccountDreaming | null),
    api.getVaultDreaming(vault.id).catch(() => null as VaultDreaming | null),
    api.listConnectedApps().catch(() => null as ConnectedApp[] | null),
  ]);
  return { keys, members, invites, publicStatus, types, dreaming, vaultDreaming, connectedApps };
};
