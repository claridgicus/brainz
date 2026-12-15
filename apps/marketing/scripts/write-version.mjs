#!/usr/bin/env node
/**
 * Writes build/version.json = {"sha": "<the commit this site was built from>"}.
 * Runs as part of `npm run build`. The deploy smoke check
 * (apps/cloud/scripts/smoke-prod.mjs --marketing-sha) reads it to prove the
 * NEW static site is serving, not the previous one. The sha is null when git
 * can't tell (a source tarball).
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

let sha = null;
try {
	sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
} catch {
	// no git: leave it null
}
writeFileSync(fileURLToPath(new URL("../build/version.json", import.meta.url)), `${JSON.stringify({ sha })}\n`);
console.log(`write-version: build/version.json sha ${sha ?? "(unknown)"}`);
