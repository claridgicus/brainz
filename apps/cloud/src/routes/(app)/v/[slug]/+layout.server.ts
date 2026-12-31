import { error } from "@sveltejs/kit";
import { createApi, vaultByRef, vaultRefOf } from "#lib/api.ts";
import type { LayoutServerLoad } from "./$types";

/**
 * Map the URL's slug or vault id to the vault (REST routes take the *id*).
 * `vaultRef` is what the pages below put in their own `/v/<ref>` links.
 */
export const load: LayoutServerLoad = async ({ fetch, params }) => {
  const api = createApi(fetch);
  const vaults = await api.listVaults();
  const vault = vaultByRef(vaults, params.slug);
  if (!vault) error(404, `No vault named "${params.slug}"`);
  return { vault, vaultRef: vaultRefOf(vaults, vault) };
};
