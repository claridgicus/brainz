/**
 * Web Push message encryption (RFC 8291, `aes128gcm` from RFC 8188) and VAPID
 * authentication (RFC 8292) over WebCrypto: the `web-push` package needs
 * node's crypto and http. Pure apart from randomness, which tests can fix.
 */

type Bytes = Uint8Array<ArrayBuffer>;

const utf8 = (s: string): Bytes => new TextEncoder().encode(s) as Bytes;

export function fromBase64Url(s: string): Bytes {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, ""));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0)) as Bytes;
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out as Bytes;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8)) as Bytes;
}

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;

/** A P-256 key pair as base64url: the 65-byte point and the 32-byte scalar. */
export interface EcKeys {
  publicKey: string;
  privateKey: string;
}

/** The private JWK of a base64url key pair. Throws when the point is not 65 uncompressed bytes. */
function privateJwk(keys: EcKeys): JsonWebKey {
  const point = fromBase64Url(keys.publicKey);
  if (point.length !== 65 || point[0] !== 4) throw new Error("not an uncompressed P-256 public key");
  return {
    kty: "EC",
    crv: "P-256",
    x: toBase64Url(point.slice(1, 33)),
    y: toBase64Url(point.slice(33)),
    d: keys.privateKey.replace(/=+$/, ""),
  };
}

/** Largest plaintext that fits one 4096-byte record, which every push service accepts. */
export const PUSH_PLAINTEXT_MAX = 3993;

/** Encrypt `plaintext` for a subscription: the request body, with the `aes128gcm` header block. */
export async function encryptPush(
  plaintext: Uint8Array,
  sub: { p256dh: string; auth: string },
  /** Tests only: the RFC's example salt and sender keys. */
  fixed?: { salt: string; keys: EcKeys },
): Promise<Bytes> {
  if (plaintext.length > PUSH_PLAINTEXT_MAX) throw new Error("push payload too large");
  const receiver = fromBase64Url(sub.p256dh);
  const auth = fromBase64Url(sub.auth);
  let senderPrivate: CryptoKey;
  let senderPublic: Bytes;
  if (fixed) {
    senderPrivate = await crypto.subtle.importKey("jwk", privateJwk(fixed.keys), P256, false, ["deriveBits"]);
    senderPublic = fromBase64Url(fixed.keys.publicKey);
  } else {
    const pair = (await crypto.subtle.generateKey(P256, true, ["deriveBits"])) as CryptoKeyPair;
    senderPrivate = pair.privateKey;
    senderPublic = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer) as Bytes;
  }
  const receiverKey = await crypto.subtle.importKey("raw", receiver, P256, false, []);
  const shared = new Uint8Array(
    // workers-types names the peer key `$public`; the runtime takes the standard `public`.
    await crypto.subtle.deriveBits({ name: "ECDH", public: receiverKey } as unknown as Parameters<SubtleCrypto["deriveBits"]>[0], senderPrivate, 256),
  ) as Bytes;
  const ikm = await hkdf(auth, shared, concat(utf8("WebPush: info\0"), receiver, senderPublic), 32);
  const salt = fixed ? fromBase64Url(fixed.salt) : (crypto.getRandomValues(new Uint8Array(16)) as Bytes);
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // One record, so the padding delimiter is 2 (the last record's).
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plaintext, new Uint8Array([2]))),
  );
  const recordSize = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return concat(salt, recordSize, new Uint8Array([senderPublic.length]), senderPublic, sealed);
}

/** The `Authorization` header for a push to `endpoint`: an ES256 JWT for its origin, valid 12 hours. */
export async function vapidAuthorization(endpoint: string, keys: EcKeys, subject: string, now: Date): Promise<string> {
  const part = (v: unknown): string => toBase64Url(utf8(JSON.stringify(v)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now.getTime() / 1000) + 12 * 3600,
    sub: subject,
  })}`;
  const key = await crypto.subtle.importKey("jwk", privateJwk(keys), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(unsigned)));
  return `vapid t=${unsigned}.${toBase64Url(signature)}, k=${keys.publicKey.replace(/=+$/, "")}`;
}
