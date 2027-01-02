#!/usr/bin/env node
/**
 * Print a new VAPID key pair for decision notifications (SPEC-CLOUD.md
 * "Decision inbox"). Nothing is stored: put each value with
 * `npx wrangler secret put <NAME>`, or in .dev.vars locally.
 */
import { createECDH } from "node:crypto";

const keys = createECDH("prime256v1");
keys.generateKeys();
console.log(`VAPID_PUBLIC_KEY=${keys.getPublicKey("base64url")}`);
// The scalar is 32 bytes; node drops leading zeros.
console.log(`VAPID_PRIVATE_KEY=${Buffer.concat([Buffer.alloc(32), keys.getPrivateKey()]).subarray(-32).toString("base64url")}`);
