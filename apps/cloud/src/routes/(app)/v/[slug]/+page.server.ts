import { createApi } from "#lib/api.ts";
import type { PageServerLoad } from "./$types";

/**
 * First paint gets the graph + stats server-side (no client loading flash).
 * `?focus=<concept id>` (the feature tree's "Open in graph") opens the
 * workspace with that concept selected, focused and centred. Done tasks are
 * in the graph only when the account's "Show done" pref is on for this vault.
 */
export const load: PageServerLoad = async ({ fetch, parent, url }) => {
  const { vault, prefs } = await parent();
  const api = createApi(fetch);
  const includeDone = prefs?.[`vault:${vault.id}:graph.showDone`] === true;
  const [graph, stats] = await Promise.all([api.graph(vault.id, { includeDone }), api.stats(vault.id)]);
  return { graph, stats, focus: url.searchParams.get("focus") };
};
