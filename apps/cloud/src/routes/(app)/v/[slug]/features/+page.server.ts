import { createApi } from "#lib/api.ts";
import type { PageServerLoad } from "./$types";

/**
 * First paint gets the board's two payloads, the task pile and the concept
 * graph; the tree is derived from them client-side (#lib/feature-tree) and
 * kept live by polling, like the board.
 */
export const load: PageServerLoad = async ({ fetch, parent }) => {
  const { vault } = await parent();
  const api = createApi(fetch);
  // Done tasks included: the roll-ups count them (the page hides done leaves
  // unless "Show done" is on).
  const [tasks, graph] = await Promise.all([
    api.listTasks(vault.id, { includeDone: true }),
    api.graph(vault.id, { includeDone: true }),
  ]);
  return { tasks, graph };
};
