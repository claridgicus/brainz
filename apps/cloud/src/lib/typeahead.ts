/**
 * Search-as-you-type in two steps. Each typing pause runs a keyword search,
 * which costs nothing; only a query left alone for `SETTLED_MS` runs the hybrid
 * search, whose query embedding is a paid model call and counts against the
 * vault's hourly embed cap.
 */
import type { SearchHit } from "./api.ts";

export type TypeaheadSearch = (q: string, mode: "keyword" | "hybrid") => Promise<SearchHit[]>;

export const PAUSE_MS = 140;
export const SETTLED_MS = 600;

/**
 * `show` gets each result list, or null to take the list down; `refines` says
 * the list replaces the keyword hits already shown for the same query. An empty
 * keyword result takes it down rather than reading "no results": keyword search
 * matches whole words only, so a half-typed word finds nothing until the hybrid
 * search has run. A failed hybrid search leaves the keyword result as it is.
 */
export function createTypeahead(search: TypeaheadSearch, show: (hits: SearchHit[] | null, refines: boolean) => void) {
  let run = 0;
  let timers: ReturnType<typeof setTimeout>[] = [];

  /** Drop what is scheduled or in flight. */
  function cancel(): void {
    run++;
    for (const t of timers) clearTimeout(t);
    timers = [];
  }

  function input(query: string): void {
    cancel();
    const q = query.trim();
    if (!q) return show(null, false);
    const mine = run;
    let settled = false;
    let shown = false;
    timers = [
      setTimeout(async () => {
        const hits = await search(q, "keyword").catch(() => []);
        if (mine !== run || settled) return;
        shown = hits.length > 0;
        show(shown ? hits : null, false);
      }, PAUSE_MS),
      setTimeout(async () => {
        const hits = await search(q, "hybrid").catch(() => null);
        if (mine !== run || hits === null) return;
        settled = true;
        show(hits, shown);
      }, SETTLED_MS),
    ];
  }

  return { input, cancel };
}
