import { describe, expect, it } from "vitest";
import { VERSION_HEADER, withVersionHeader } from "./version-header";

describe("withVersionHeader", () => {
  it("names the Worker version that answered", () => {
    const res = withVersionHeader(new Response("ok"), "v-123");
    expect(res.headers.get(VERSION_HEADER)).toBe("v-123");
  });

  it("leaves the response alone without a version binding (local dev, tests)", () => {
    const res = new Response("ok");
    expect(withVersionHeader(res, undefined)).toBe(res);
    expect(res.headers.has(VERSION_HEADER)).toBe(false);
  });

  it("copies a response whose headers are immutable", async () => {
    const frozen = Response.redirect("https://example.com/", 302);
    const res = withVersionHeader(frozen, "v-9");
    expect(res.status).toBe(302);
    expect(res.headers.get(VERSION_HEADER)).toBe("v-9");
  });
});
