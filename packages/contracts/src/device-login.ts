/**
 * Terminal device login (SPEC-CLOUD.md "Terminal device login"): the CLI asks
 * for a code, a person approves it at `/device` on a device where they are
 * signed in, and the CLI receives an account token (`bzd_…`). The flow and its
 * error codes follow RFC 8628 (device authorization grant); requests are JSON.
 */
import { z } from "zod";

/**
 * The name the requesting client gives itself, shown on the approval screen.
 * No control, format (bidi, zero-width) or unassigned characters, so it can't
 * disguise what the screen says, and at least one character that shows.
 */
export const deviceClientNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^(?=.*[^\s\p{M}\p{DI}])[^\p{C}\p{Zl}\p{Zp}]+$/u, "clientName must be plain text on one line");

/** POST /api/device/code (no auth). */
export const deviceCodeRequestSchema = z.object({ clientName: deviceClientNameSchema }).strict();
export type DeviceCodeRequest = z.infer<typeof deviceCodeRequestSchema>;

/** RFC 8628 §3.2 device authorization response. */
export const deviceCodeResponseSchema = z.object({
  /** The secret the client polls with; never shown to the person. */
  device_code: z.string().regex(/^bzdc_[A-Za-z0-9]{40}$/),
  /** What the person types at `verification_uri`, e.g. `BCDF-GHJK`. */
  user_code: z.string().regex(/^[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}$/),
  verification_uri: z.string().url(),
  /** The same page with the code filled in; it still asks for approval. */
  verification_uri_complete: z.string().url(),
  /** Seconds until both codes expire. */
  expires_in: z.number().int().positive(),
  /** Seconds to wait between polls. */
  interval: z.number().int().positive(),
});
export type DeviceCodeResponse = z.infer<typeof deviceCodeResponseSchema>;

/** POST /api/device/token (no auth): poll with the device code. */
export const deviceTokenRequestSchema = z.object({ device_code: z.string().min(1).max(200) }).strict();
export type DeviceTokenRequest = z.infer<typeof deviceTokenRequestSchema>;

/** The approved poll's answer: the only time the plaintext token appears. */
export const deviceTokenResponseSchema = z.object({
  access_token: z.string().regex(/^bzd_[A-Za-z0-9]{40}$/),
  token_type: z.literal("Bearer"),
  token_id: z.string(),
  /** The account that approved it. */
  account_email: z.string(),
});
export type DeviceTokenResponse = z.infer<typeof deviceTokenResponseSchema>;

/** RFC 8628 §3.5 poll errors (400). `invalid_grant`: unknown or already used code. */
export const deviceTokenErrorSchema = z.object({
  error: z.enum(["authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_grant"]),
  error_description: z.string(),
});
export type DeviceTokenError = z.infer<typeof deviceTokenErrorSchema>;

/** One signed-in device as listed on the account page (never the token). */
export const deviceTokenSchema = z
  .object({
    id: z.string(),
    /** The client's own name for itself at login. */
    name: z.string(),
    /** The token's first characters, to tell tokens apart. */
    tokenPrefix: z.string(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
    /** Approved, but the device hasn't collected its token yet. Revoking it stops that. */
    pending: z.boolean(),
  })
  .strict();
export type DeviceToken = z.infer<typeof deviceTokenSchema>;

/** GET /api/account/device-tokens (session only), newest first. */
export const deviceTokenListResponseSchema = z.object({ tokens: z.array(deviceTokenSchema) }).strict();
export type DeviceTokenListResponse = z.infer<typeof deviceTokenListResponseSchema>;
