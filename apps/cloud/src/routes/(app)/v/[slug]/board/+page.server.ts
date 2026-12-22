import { createApi } from "#lib/api.ts";
import type { PageServerLoad } from "./$types";

const GROUPS = ["status", "concept", "priority", "takenBy", "epic"];

/**
 * First paint gets the task pile + the graph (for concept titles / lane labels)
 * server-side; the board then polls GET /tasks client-side for real-time updates.
 * Done tasks are loaded when the page will use them: "Show done" is on for this
 * vault (the account's `board.showDone` pref), or the board opens grouped by
 * epic (each epic's progress counts its done tasks).
 */
export const load: PageServerLoad = async ({ fetch, parent, url }) => {
  const { vault, prefs } = await parent();
  const api = createApi(fetch);
  // `?group=epic|concept|priority|takenBy|status` picks the initial grouping
  // (the page ignores anything else), so other views can link to a grouped board.
  // `?scope=<concept id>` narrows the board to that concept's subtree (its
  // burndown closure), as the feature tree's "Show on board" links do.
  const group = url.searchParams.get("group");
  const initialGroup = group && GROUPS.includes(group) ? group : prefs?.["board.groupBy"];
  const includeDone = prefs?.[`vault:${vault.id}:board.showDone`] === true || initialGroup === "epic";
  const [{ tasks, workflow }, graph] = await Promise.all([
    api.taskPile(vault.id, { includeDone }),
    api.graph(vault.id, { includeDone }),
  ]);
  // `workflow`: the vault's task states, the Status grouping's columns (SPEC.md "Task workflows").
  return { tasks, workflow, graph, group, scope: url.searchParams.get("scope") };
};
