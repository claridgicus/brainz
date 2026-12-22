/**
 * Post-build step: append the VaultDO Durable Object export, the cron
 * `scheduled` handler and the support-inbox `email` handler, to the worker
 * adapter-cloudflare generated at
 * .svelte-kit/cloudflare/_worker.js.
 *
 * adapter-cloudflare compiles the SvelteKit app into that file (wrangler's
 * `main`) but has no mechanism for named exports — and Durable Object
 * classes MUST be exported from the Worker entrypoint. The generated worker
 * is not yet bundled (wrangler bundles `main` with esbuild at dev/deploy
 * time), so appending a re-export of the TypeScript source works: esbuild
 * resolves and compiles it along with the rest. The adapter's default export
 * only has `fetch`, so `scheduled` (src/lib/server/scheduled.ts) and `email`
 * (src/lib/server/support-email.ts) are attached to that object; the build
 * fails if it can't be found. adapter-cloudflare 7 ended the file with
 * `export { worker_default as default };`; 8 writes `export default { … }`,
 * which is renamed to a const so the handlers can be attached to it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const workerFile = fileURLToPath(new URL("../.svelte-kit/cloudflare/_worker.js", import.meta.url));
const MARKER = "// brainz-cloud: Durable Object exports + cron and email handlers (appended by scripts/patch-worker.mjs)";

const source = readFileSync(workerFile, "utf8");
if (source.includes(MARKER)) {
  console.log("[patch-worker] _worker.js already exports VaultDO + scheduled + email");
} else {
  let patched = source;
  // adapter-cloudflare 7: `export { worker_default as default };`
  let defaultName = /export\s*\{\s*([A-Za-z_$][\w$]*)\s+as\s+default\s*\}/.exec(source)?.[1];
  if (!defaultName) {
    // adapter-cloudflare 8: one top-level `export default { … }` object literal.
    const literal = /^export default \{/gm;
    const matches = source.match(literal) ?? [];
    if (matches.length === 1) {
      defaultName = "__brainzWorker";
      patched = `${source.replace(literal, `const ${defaultName} = {`)}\nexport default ${defaultName};\n`;
    }
  }
  if (!defaultName) {
    console.error("[patch-worker] can't find the default export in _worker.js; cron/email handlers not attached");
    process.exit(1);
  }
  writeFileSync(
    workerFile,
    `${patched}\n${MARKER}\nexport { VaultDO } from "../../src/lib/server/vault-do.ts";\n` +
      `import { scheduled as __brainzScheduled } from "../../src/lib/server/scheduled.ts";\n` +
      `${defaultName}.scheduled = __brainzScheduled;\n` +
      `import { email as __brainzEmail } from "../../src/lib/server/support-email.ts";\n` +
      `${defaultName}.email = __brainzEmail;\n`,
  );
  console.log(`[patch-worker] appended VaultDO export, ${defaultName}.scheduled and ${defaultName}.email to _worker.js`);
}
