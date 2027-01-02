import { describe, expect, it } from "vitest";
import { encryptPush, fromBase64Url, PUSH_PLAINTEXT_MAX, toBase64Url, vapidAuthorization } from "./push-crypto";

// RFC 8291, Appendix A.
const RFC = {
  keys: {
    publicKey: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    privateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  },
  sub: {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  },
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("push encryption (RFC 8291)", () => {
  it("reproduces the RFC's example message", async () => {
    const body = await encryptPush(utf8("When I grow up, I want to be a watermelon"), RFC.sub, { salt: RFC.salt, keys: RFC.keys });
    expect(toBase64Url(body)).toBe(RFC.body);
  });

  it("uses a fresh salt and key each time, and keeps the largest payload within one 4096-byte record", async () => {
    const [a, b] = await Promise.all([encryptPush(utf8("x"), RFC.sub), encryptPush(utf8("x"), RFC.sub)]);
    expect(toBase64Url(a.slice(0, 86))).not.toBe(toBase64Url(b.slice(0, 86)));
    expect((await encryptPush(new Uint8Array(PUSH_PLAINTEXT_MAX), RFC.sub)).length).toBeLessThanOrEqual(4096);
    await expect(encryptPush(new Uint8Array(PUSH_PLAINTEXT_MAX + 1), RFC.sub)).rejects.toThrow("too large");
  });
});

describe("VAPID", () => {
  it("signs a JWT for the push service's origin that verifies with the public key", async () => {
    const header = await vapidAuthorization("https://push.example/a/b", RFC.keys, "mailto:x@example.com", new Date(1_000_000));
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
    expect(k).toBe(RFC.keys.publicKey);
    const [h, p, s] = jwt!.split(".") as [string, string, string];
    expect(JSON.parse(atob(p))).toEqual({ aud: "https://push.example", exp: 1000 + 12 * 3600, sub: "mailto:x@example.com" });
    const key = await crypto.subtle.importKey("raw", fromBase64Url(k!), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64Url(s), utf8(`${h}.${p}`))).toBe(true);
  });
});
