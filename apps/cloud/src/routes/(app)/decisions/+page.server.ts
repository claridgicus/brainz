/** /decisions — the cross-vault decision inbox (SPEC-CLOUD.md "Decision inbox"). */
import { createApi } from "#lib/api.ts";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ fetch }) => {
  // Best effort: null renders an inline error, and the page keeps retrying.
  const inbox = await createApi(fetch)
    .inbox()
    .catch((err: unknown) => {
      console.error("inbox load failed:", err);
      return null;
    });
  return { inbox, now: Date.now() };
};
