/** Small helpers shared by the REST routes: JSON errors `{error}` + zod boundaries. */
import { json, type RequestEvent } from "@sveltejs/kit";
import type { z } from "zod";
import { VaultDoError } from "./vault-client";

export class HttpError extends Error {
  status: number;
  /** Extra keys of the error body, e.g. a refusal's `code`. */
  details?: Record<string, unknown>;
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    if (details) this.details = details;
  }
}

export function apiError(status: number, message: string): Response {
  return json({ error: message }, { status });
}

/** Wrap a route handler: HttpError/VaultDoError → `{error}` with status (a typed-schema refusal → 422 with its fieldErrors); anything else → 500. */
export function guarded(
  fn: (event: RequestEvent) => Promise<Response>,
): (event: RequestEvent) => Promise<Response> {
  return async (event) => {
    try {
      return await fn(event);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...err.details }, { status: err.status });
      if (err instanceof VaultDoError) {
        // Typed refusals keep their details (fieldErrors; from/to/allowed).
        if (err.details) return json({ error: err.message, ...err.details }, { status: err.status });
        return apiError(err.status, err.message);
      }
      console.error("api error:", err);
      return apiError(500, "internal error");
    }
  };
}

/** Parse a JSON request body against a contract schema (400 on failure, with `details` in the error body). */
export async function parseBody<S extends z.ZodTypeAny>(
  event: RequestEvent,
  schema: S,
  details?: Record<string, unknown>,
): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await event.request.json();
  } catch {
    throw new HttpError(400, "invalid JSON body", details);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, `invalid request: ${parsed.error.issues[0]?.message ?? "bad body"}`, details);
  }
  return parsed.data;
}

/** Parse URL search params against a contract schema (400 on failure, with `details` in the error body). */
export function parseQuery<S extends z.ZodTypeAny>(event: RequestEvent, schema: S, details?: Record<string, unknown>): z.infer<S> {
  const raw: Record<string, string> = {};
  for (const [k, v] of event.url.searchParams) raw[k] = v;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, `invalid query: ${parsed.error.issues[0]?.message ?? "bad params"}`, details);
  }
  return parsed.data;
}

/** The request's platform (absent only during prerender — treat as a 500). */
export function requirePlatform(event: RequestEvent): App.Platform {
  if (!event.platform?.env) throw new HttpError(500, "platform bindings unavailable");
  return event.platform;
}
