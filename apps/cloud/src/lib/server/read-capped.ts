/**
 * Read a request or response body with a size limit, for bodies someone else
 * controls (a buffered `.text()` would let them exhaust isolate memory).
 *
 * The marketing Worker can't import from this app, so
 * `apps/marketing/worker/page-views.js` has its own `readCapped` with the same
 * rules. Change the two together.
 */

/** A `Request` or a `Response`. */
type Message = Pick<Request, "headers" | "body">;

/**
 * The body's bytes (empty when there is none), or null when it is over
 * `maxBytes`. A declared size over the limit is refused without reading; it
 * can be absent, malformed or wrong, so the read itself also stops at the
 * limit and cancels the stream.
 */
export async function readCappedBytes(message: Message, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(message.headers.get("content-length")) > maxBytes) return null;
  if (!message.body) return new Uint8Array(0);
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** `readCappedBytes`, decoded as UTF-8 text. */
export async function readCapped(message: Message, maxBytes: number): Promise<string | null> {
  const bytes = await readCappedBytes(message, maxBytes);
  return bytes && new TextDecoder().decode(bytes);
}
