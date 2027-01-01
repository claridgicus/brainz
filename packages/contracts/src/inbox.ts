/**
 * The decision inbox (SPEC-CLOUD.md "Decision inbox"): one account-level list
 * of the pending decision requests in every vault the signed-in user owns or
 * edits, and the devices they get Web Push notifications on. Cloud REST only
 * (session), no MCP tool.
 */
import { z } from "zod";
import { decisionRequestSchema } from "./decision-requests.js";

/** A vault whose requests the user may answer. */
export const inboxVaultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    /** What `/v/<ref>` links use: the slug, or the id when the slug is ambiguous. */
    ref: z.string(),
  })
  .strict();
export type InboxVault = z.infer<typeof inboxVaultSchema>;

export const inboxItemSchema = z
  .object({
    vaultId: z.string(),
    decision: decisionRequestSchema,
    /** The user asked to see it again at this time (ISO); absent once it passed. */
    laterUntil: z.string().optional(),
    /** The user put it on hold: out of their list and badge until they release it. */
    held: z.literal(true).optional(),
  })
  .strict();
export type InboxItem = z.infer<typeof inboxItemSchema>;

/** GET /api/decisions. */
export const inboxResponseSchema = z
  .object({
    /** Every vault the user owns or edits, those with pending requests first. */
    vaults: z.array(inboxVaultSchema),
    /** Pending requests, oldest first across vaults. */
    items: z.array(inboxItemSchema),
    /** Ids of vaults whose requests could not be read this time. */
    unavailable: z.array(z.string()),
    /** Pending requests left out because one vault holds more than the list limit. */
    more: z.number().int().min(0),
  })
  .strict();
export type InboxResponse = z.infer<typeof inboxResponseSchema>;

/** GET /api/decisions/count: what the badge shows ("ask me later" and held ones left out). */
export const inboxCountSchema = z.object({ pending: z.number().int().min(0) }).strict();

/** The furthest "ask me later" may reach. */
export const INBOX_LATER_MAX_DAYS = 30;

/**
 * PUT /api/decisions/later: hide a request from the caller's own inbox until
 * then, or on hold until they release it (`"release"`). Null shows it again.
 */
export const inboxLaterRequestSchema = z
  .object({
    vaultId: z.string().min(1).max(200),
    decisionId: z.string().min(1).max(300),
    until: z.union([z.string().datetime(), z.literal("release")]).nullable(),
  })
  .strict();
export type InboxLaterRequest = z.infer<typeof inboxLaterRequestSchema>;

const base64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+=*$/, "must be base64url");

/** POST /api/push: the browser's PushSubscription, and a name for the device. */
export const pushSubscribeRequestSchema = z
  .object({
    endpoint: z.string().url().max(2000),
    keys: z.object({ p256dh: base64url(200), auth: base64url(100) }).strict(),
    label: z.string().trim().min(1).max(80),
    /** A renewal: the endpoint this one replaces. Refused (404) unless that device is still on. */
    replaces: z.string().url().max(2000).optional(),
  })
  .strict();
export type PushSubscribeRequest = z.infer<typeof pushSubscribeRequestSchema>;

/** A subscribed device. `id` is the SHA-256 (hex) of its push endpoint, so a browser can find itself in the list. */
export const pushDeviceSchema = z.object({ id: z.string(), label: z.string(), createdAt: z.string() }).strict();
export type PushDevice = z.infer<typeof pushDeviceSchema>;

/** GET /api/push. `publicKey` is the VAPID key to subscribe with; null when push isn't configured. */
export const pushDevicesResponseSchema = z
  .object({ publicKey: z.string().nullable(), devices: z.array(pushDeviceSchema) })
  .strict();
export type PushDevicesResponse = z.infer<typeof pushDevicesResponseSchema>;
