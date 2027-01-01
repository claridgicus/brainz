/**
 * The Worker version that answered, as a response header, so the deploy smoke
 * check (apps/cloud/scripts/smoke-prod.mjs) can prove the NEW version is
 * serving rather than a previous one still cached at an edge. The id comes
 * from the `CF_VERSION_METADATA` binding (wrangler.jsonc `version_metadata`):
 * the same id `wrangler deploy` reports.
 */
export const VERSION_HEADER = "x-brainz-version";

/** `response` with the version header set (absent locally: no binding, no header). */
export function withVersionHeader(response: Response, versionId: string | undefined): Response {
  // A WebSocket upgrade must go back as it is: a copy could lose its socket.
  if (!versionId || response.status === 101) return response;
  try {
    response.headers.set(VERSION_HEADER, versionId);
    return response;
  } catch {
    // Immutable headers (e.g. a passed-through fetch response): copy.
    const copy = new Response(response.body, response);
    copy.headers.set(VERSION_HEADER, versionId);
    return copy;
  }
}
