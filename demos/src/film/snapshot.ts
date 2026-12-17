/**
 * The film's data: a read-only snapshot of one Brainz Cloud vault, taken
 * once, written to a JSON file outside the repository, and filmed from
 * there — the Gource shots in the bench harness (`apps/cloud/bench/graph`,
 * `?snapshot=<url>`), the board, briefing and burndown shots on a local
 * compose stack seeded from it. The real vault is never written to.
 *
 * Read-only by construction: the only network call here is `get`, which
 * always sends GET, refuses any path outside the one vault's API, and
 * never follows a redirect (so the key cannot travel to another host). It
 * reads only endpoints that record nothing (no per-concept GET, which
 * stamps "last accessed"). The key comes from the environment and is never
 * printed, nor are request headers; errors name the path and status only.
 */

/** A graph node as `GET /graph` sends it (contracts `graphNodeSchema`), loosely. */
export interface SnapshotNode {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly degree: number;
  readonly createdAt?: string;
  readonly taskStatus?: string;
  readonly takenBy?: string;
  readonly [key: string]: unknown;
}

export interface SnapshotEdge {
  readonly source: string;
  readonly target: string;
  readonly relation?: string;
  readonly [key: string]: unknown;
}

/** A task-feed event (contracts `taskFeedEventSchema`), loosely. */
export interface SnapshotEvent {
  readonly at: string;
  readonly task: string;
  readonly kind: string;
  readonly by?: string;
  readonly concept?: string;
  readonly [key: string]: unknown;
}

export interface Snapshot {
  readonly takenAt: string;
  readonly vault: { readonly id: string; readonly name: string; readonly slug?: string };
  /** `GET /graph?includeDone=true`: every concept, done tasks included, and every edge. */
  readonly graph: { readonly nodes: ReadonlyArray<SnapshotNode>; readonly edges: ReadonlyArray<SnapshotEdge>; readonly [key: string]: unknown };
  /** `GET /concepts?includeDone=true`: every concept's metadata (tags, task fields, dates). */
  readonly concepts: ReadonlyArray<Record<string, unknown>>;
  /** `GET /types`: the vault's type registry. */
  readonly types: unknown;
  /** `GET /task-events`, every page: the history the replay plays. */
  readonly events: ReadonlyArray<SnapshotEvent>;
  /** `GET /burndown?scope=<id>` for each iteration and milestone, and the vault-wide one under "". */
  readonly burndowns: Readonly<Record<string, unknown>>;
}

/** Pages of task events to read at most (500 each), like the Gource scene's own reader. */
export const MAX_EVENT_PAGES = 200;

/**
 * A GET-only reader for one vault's API. `path` is relative to
 * `/api/vaults/<vaultId>` and may carry a query; anything that would leave
 * that prefix is refused.
 */
export const vaultReader = (base: string, vaultId: string, key: string, fetcher: typeof fetch = fetch) => {
  if (!/^[A-Za-z0-9_-]+$/.test(vaultId)) throw new Error("the vault id must be a plain id");
  const origin = new URL(base).origin;
  const prefix = `/api/vaults/${vaultId}`;
  return async <T>(path: string): Promise<T> => {
    // A sub-path or a query of the vault, nothing that could climb out of it.
    if (!(path === "" || path.startsWith("/") || path.startsWith("?")) || path.includes("..") || path.includes("//")) {
      throw new Error(`refusing to read outside the vault: ${path}`);
    }
    const url = new URL(`${prefix}${path}`, origin);
    if (url.origin !== origin || (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))) {
      throw new Error(`refusing to read outside the vault: ${path}`);
    }
    const response = await fetcher(url, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
    });
    if (!response.ok) throw new Error(`GET ${url.pathname}${url.search} → ${response.status}`);
    return (await response.json()) as T;
  };
};

/** Read the whole snapshot through `get` (see `vaultReader`). */
export const takeSnapshot = async (
  get: <T>(path: string) => Promise<T>,
  vaultId: string,
  now: () => Date = () => new Date(),
): Promise<Snapshot> => {
  const vault = await get<{ id: string; name: string; slug?: string }>("");
  const graph = await get<Snapshot["graph"]>("/graph?includeDone=true");
  const listed = await get<{ concepts?: Record<string, unknown>[] } | Record<string, unknown>[]>("/concepts?includeDone=true");
  const concepts = Array.isArray(listed) ? listed : (listed.concepts ?? []);
  const types = await get<unknown>("/types");
  const events: SnapshotEvent[] = [];
  let since: string | undefined;
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const query = new URLSearchParams({ limit: "500" });
    if (since !== undefined) query.set("since", since);
    const result = await get<{ events: SnapshotEvent[]; cursor: string; hasMore: boolean }>(`/task-events?${query}`);
    events.push(...result.events);
    since = result.cursor;
    if (!result.hasMore) break;
  }
  const burndowns: Record<string, unknown> = { "": await get<unknown>("/burndown") };
  for (const concept of concepts) {
    if (concept.type !== "iteration" && concept.type !== "milestone") continue;
    const id = String(concept.id);
    burndowns[id] = await get<unknown>(`/burndown?scope=${encodeURIComponent(id)}`);
  }
  return {
    takenAt: now().toISOString(),
    vault: { id: vaultId, name: vault.name, ...(vault.slug ? { slug: vault.slug } : {}) },
    graph,
    concepts,
    types,
    events,
    burndowns,
  };
};

const DAY = 86_400_000;

/** The `days`-long window holding the most events (the latest such window on a tie). */
export const densestWindow = (
  events: ReadonlyArray<{ readonly at: string }>,
  days: number,
): { readonly from: string; readonly to: string; readonly count: number } | null => {
  const times = events.map((e) => Date.parse(e.at)).filter(Number.isFinite).sort((a, b) => a - b);
  if (times.length === 0) return null;
  const span = days * DAY;
  let best = { end: times[0]!, count: 0 };
  let start = 0;
  for (let end = 0; end < times.length; end++) {
    while (times[end]! - times[start]! > span) start++;
    const count = end - start + 1;
    if (count >= best.count) best = { end: times[end]!, count };
  }
  return { from: new Date(best.end - span).toISOString(), to: new Date(best.end).toISOString(), count: best.count };
};

/** The best-connected concepts of the types a hub can be (feature, decision, epic, spec), most links first. */
export const hubCandidates = (
  nodes: ReadonlyArray<SnapshotNode>,
  k = 8,
): ReadonlyArray<SnapshotNode> =>
  nodes
    .filter((n) => ["feature", "decision", "epic", "spec"].includes(n.type))
    .sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
    .slice(0, k);

/** Distinct actors (agent lanes and people) in the history. */
export const actorsOf = (events: ReadonlyArray<SnapshotEvent>): ReadonlyArray<string> =>
  [...new Set(events.flatMap((e) => (e.by ? [e.by] : [])))].sort();
