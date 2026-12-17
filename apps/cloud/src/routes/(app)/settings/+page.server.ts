import type { ServiceKey } from "@brainz/contracts";
import { createApi } from "$lib/api";
import type { PageServerLoad } from "./$types";

/** Account settings: the signed-in account's `bzs_` service keys (best-effort: null renders an inline error). */
export const load: PageServerLoad = async ({ fetch }) => {
  const api = createApi(fetch);
  const serviceKeys = await api.listServiceKeys().catch(() => null as ServiceKey[] | null);
  return { serviceKeys };
};
