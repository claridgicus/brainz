import { describe, expect, it } from "vitest";
import { readCapped, readCappedBytes } from "./read-capped";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("https://brainz.example/", { method: "POST", headers, body });

describe("readCapped", () => {
  it("reads a request or a response up to the limit, and refuses one byte more", async () => {
    for (const message of [() => post("é123"), () => new Response("é123")]) {
      expect(await readCapped(message(), 5)).toBe("é123");
      expect(await readCapped(message(), 4)).toBeNull();
    }
  });

  it("refuses a declared size over the limit, and ignores one that is not a number", async () => {
    expect(await readCapped(post("ok", { "content-length": "6" }), 5)).toBeNull();
    expect(await readCapped(post("ok", { "content-length": "abc" }), 5)).toBe("ok");
    expect(await readCapped(post("too long", { "content-length": "abc" }), 5)).toBeNull();
  });

  it("reads a missing or empty body as empty, not as over the limit", async () => {
    for (const message of [() => post(null), () => new Response("")]) {
      expect(await readCapped(message(), 5)).toBe("");
      expect(await readCappedBytes(message(), 5)).toEqual(new Uint8Array(0));
    }
  });

  it("joins the chunks in order, with a character split across two", async () => {
    const [a, b] = new TextEncoder().encode("é") as unknown as [number, number];
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array([120, a]));
        ctrl.enqueue(new Uint8Array([b, 121]));
        ctrl.close();
      },
    });
    expect(await readCapped(new Response(body), 5)).toBe("xéy");
  });
});
