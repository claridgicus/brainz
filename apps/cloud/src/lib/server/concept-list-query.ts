/**
 * Query-param filter for GET /api/vaults/:vaultId/concepts.
 *
 * Lives in its own module (not the +server.ts route, which may only export
 * handlers) so tests can exercise it directly — see
 * concept-list-query.test.ts.
 */
import { queryBoolSchema, taskStatusSchema } from "@brainz/contracts";
import { z } from "zod";

export const listQuerySchema = z.object({
  product: z.string().optional(),
  // Any string, like upsert / MCP list_concepts / REST search: vaults have
  // custom types too. An unknown type matches nothing.
  type: z.string().min(1).optional(),
  tag: z.string().optional(),
  /** Only concepts not accessed since then (ISO day/date-time or "30d"; SPEC.md "Last accessed"). */
  notAccessedSince: z.string().optional(),
  /** Only tasks in this state ("done" lists the done tasks, hidden otherwise). */
  taskStatus: taskStatusSchema.optional(),
  /** Include done tasks (hidden by default; SPEC.md "Done tasks are hidden"). */
  includeDone: queryBoolSchema.optional(),
});
