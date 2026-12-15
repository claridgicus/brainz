/**
 * zlib (RFC 1950) through the platform's `CompressionStream("deflate")`,
 * available on Workers and Node alike. Git loose objects are the zlib of
 * the framed object (`<type> <size>\0<data>`).
 */

import { concatBytes } from "./bytes.js";
import { frameObject, unframeObject, type RawObject } from "./objects.js";

async function pipe(bytes: Uint8Array, stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const written = writer.write(bytes).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await written;
  return concatBytes(chunks);
}

/** zlib-compress bytes. */
export function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new CompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>);
}

/** zlib-decompress bytes. Rejects on corrupt input. */
export function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new DecompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>);
}

/** The bytes of a loose object file (`.git/objects/xx/yyyy…`). */
export function encodeLooseObject(obj: RawObject): Promise<Uint8Array> {
  return deflate(frameObject(obj));
}

/** Read a loose object file's bytes back into type and data. */
export async function decodeLooseObject(bytes: Uint8Array): Promise<RawObject> {
  return unframeObject(await inflate(bytes));
}
