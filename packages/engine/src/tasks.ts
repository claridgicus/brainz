/**
 * The `reminder` line on `complete_task` results, single-sourced here so the
 * local stdio server and Brainz Cloud say the same thing.
 */

/**
 * The directive reminder: after a task is done, index what changed. Sent on
 * `bz_` key and local stdio connections, which the user set up themselves.
 */
export const TASK_COMPLETE_REMINDER =
  "Task complete. Now index what changed via upsert_concept so the knowledge graph stays true to the codebase — new/updated features, specs, decisions, and constraints.";

/**
 * The neutral form of {@link TASK_COMPLETE_REMINDER} for directory surfaces
 * (Brainz Cloud OAuth and public-vault connections): states what happened and
 * what didn't, without telling the model to call a tool the user didn't ask
 * for (SPEC-CLOUD.md "Directory policy").
 */
export const TASK_COMPLETE_NOTICE =
  "Task marked done, with the outcome appended to its body. Other concepts in the graph are not updated automatically.";

/** The relation fields of a `create_task` request. */
export interface CreateTaskLinks {
  domain?: string;
  epic?: string;
  realizes?: string[];
  governedBy?: string[];
}

/**
 * The relations map a new task is created with (`create_task`, both MCP
 * servers and the cloud REST POST .../tasks): `part_of` its domain then its
 * epic, `realizes`, `governed_by`. Undefined when there are none.
 */
export function createTaskRelations(links: CreateTaskLinks): Record<string, string[]> | undefined {
  const relations: Record<string, string[]> = {};
  const partOf = [links.domain, links.epic].filter((x): x is string => !!x);
  if (partOf.length > 0) relations.part_of = [...new Set(partOf)];
  if (links.realizes && links.realizes.length > 0) relations.realizes = links.realizes;
  if (links.governedBy && links.governedBy.length > 0) relations.governed_by = links.governedBy;
  return Object.keys(relations).length > 0 ? relations : undefined;
}

/**
 * Done tasks are hidden by default (SPEC.md "Done tasks are hidden"): whether
 * a concept is one.
 */
export function isDoneTask(c: { type: string; taskStatus?: string | null }): boolean {
  return c.type === "task" && c.taskStatus === "done";
}

/**
 * Whether a read surface shows done tasks: only when the caller asks, with
 * `includeDone: true` or by filtering on `taskStatus: "done"`.
 */
export function showsDone(args: { includeDone?: boolean; taskStatus?: string }): boolean {
  return args.includeDone === true || args.taskStatus === "done";
}

/**
 * The take_task request side table both hosts create (SPEC.md "take_task
 * retries"): the claim each `requestId` made, per caller. Read-side
 * bookkeeping like `decision_ack`, never content. `claims` is every claim the
 * request wrote or was about to write on `task` (JSON {@link RequestClaim}
 * list), emptied when that claim ends ({@link END_CLAIM_REQUESTS_SQL});
 * `landed` is 0 while no claim is known to have been stored, so a call that
 * died in between is repeated on the same task.
 */
export const CLAIM_REQUEST_TABLE_SQL = `CREATE TABLE IF NOT EXISTS task_claim_request (
  caller TEXT NOT NULL,
  request_id TEXT NOT NULL,
  task TEXT NOT NULL,
  taken_at TEXT NOT NULL,
  claims TEXT NOT NULL,
  prior_mark TEXT,
  landed INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (caller, request_id)
)`;

/**
 * Run with a task id in the write that ends its claim ({@link claimEnded}):
 * no requestId holds it any more, whatever holder and time are written later.
 * Git vaults don't need it: their claims are commits, judged by what follows.
 */
export const END_CLAIM_REQUESTS_SQL = "UPDATE task_claim_request SET claims = '[]', landed = 1 WHERE task = ?";

/** The claim fields of a concept. */
export interface ClaimFields {
  type: string;
  taskStatus?: string | null;
  takenAt?: string | null;
  takenBy?: string | null;
}

/** Did a write end the claim `before` held: released, completed, passed on, taken again, retyped or deleted? */
export function claimEnded(before: ClaimFields | null | undefined, after: ClaimFields | null | undefined): boolean {
  const claim = (c: ClaimFields | null | undefined) =>
    c?.type === "task" && c.taskStatus === "taken" ? JSON.stringify([c.takenBy ?? null, c.takenAt ?? null]) : null;
  return claim(before) !== null && claim(before) !== claim(after);
}

/** How long a `requestId` is remembered after its last claim. */
export const CLAIM_REQUEST_KEEP_MS = 24 * 60 * 60 * 1000;

/** The oldest `taken_at` still remembered at `now` (ms): older records are deleted before a lookup. */
export function claimRequestCutoff(now: number): string {
  return new Date(now - CLAIM_REQUEST_KEEP_MS).toISOString();
}

/** The claim a `requestId` made. */
export type ClaimRequestRecord = {
  task: string;
  /** The latest of `claims`. */
  taken_at: string;
  claims: string;
  /** The task's decisions mark before the request's first claim (null = none). */
  prior_mark: string | null;
  landed: number;
};

export interface RequestClaim {
  at: string;
  by: string;
  /** Git vaults: the commit that writes the claim. */
  commit?: string;
}

/** The claims a request made or was about to make, oldest first (none once they ended). */
export function requestClaims(record: ClaimRequestRecord): RequestClaim[] {
  return JSON.parse(record.claims) as RequestClaim[];
}

/** The `claims` of `record` (undefined = a new request) with one more. */
export function addClaim(record: ClaimRequestRecord | undefined, claim: RequestClaim): string {
  return JSON.stringify([...(record ? requestClaims(record) : []), claim]);
}

/**
 * The time a claim made at `now` (ms) records: always after `last`, the latest
 * claim a requestId is remembered for on that task, so two claims in one
 * millisecond under one label are still told apart.
 */
export function claimTime(now: number, last: string | null | undefined): string {
  return new Date(last ? Math.max(now, Date.parse(last) + 1) : now).toISOString();
}

/**
 * A take_task repeating a `requestId` that already claimed `record.task`:
 * `held` when that claim still stands, `unlanded` when it was never stored, so
 * the call claims that same task by the usual rules. The task naming the same
 * holder and time is not enough to stand: the host also knows when a claim
 * ended (an emptied `claims`, or `host.stands` from a git vault's history),
 * and may know that one landed though its call died first. Throws when the claim has ended (completed, released or
 * passed to someone else) or the retry names another task. It never falls
 * through to claiming a second task.
 */
export function checkClaimRetry(
  record: ClaimRequestRecord,
  id: string | undefined,
  current: ClaimFields | null,
  host: { landed?: boolean; stands?: (claim: RequestClaim) => boolean } = {},
): "held" | "unlanded" {
  if (id !== undefined && id !== record.task) {
    throw new Error(`this requestId already claimed "${record.task}"; use a new one to take "${id}"`);
  }
  const at = current?.type === "task" && current.taskStatus === "taken" && current.takenAt ? Date.parse(current.takenAt) : Number.NaN;
  if (requestClaims(record).some((c) => Date.parse(c.at) === at && c.by === current?.takenBy && (host.stands?.(c) ?? true))) return "held";
  if (!(host.landed ?? record.landed === 1)) return "unlanded";
  throw claimGone(record.task);
}

/** The refusal of a requestId whose claim has ended. */
export function claimGone(task: string): Error {
  return new Error(`this requestId already claimed "${task}", and that claim is no longer held; use a new one to take another task`);
}
