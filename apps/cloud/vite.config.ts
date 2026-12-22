import { fileURLToPath } from "node:url";
import adapter from "@sveltejs/adapter-cloudflare";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

const noPrettier = fileURLToPath(new URL("./src/lib/server/no-prettier.ts", import.meta.url));

export default defineConfig({
  plugins: [
    // SvelteKit 3 takes its config here (a svelte.config.js is refused);
    // `#lib` resolves through the "imports" map in package.json.
    sveltekit({
      preprocess: vitePreprocess(),
      adapter: adapter({
        config: "wrangler.jsonc",
        platformProxy: {
          // vite dev emulates bindings from a dev-only config WITHOUT the
          // Workers AI binding — AI is remote-only and would require a
          // Cloudflare login just to boot vite (see wrangler.dev.jsonc).
          configPath: "wrangler.dev.jsonc",
        },
      }),
      csrf: {
        // SvelteKit's origin check runs BEFORE hooks and can't exempt a path,
        // but the OAuth token/revoke endpoints take cross-origin form POSTs
        // (RFC 6749) with no Origin. hooks.server.ts re-applies the identical
        // check to every other path (isCrossSiteFormPost in #lib/server/oauth).
        trustedOrigins: ["*"],
      },
    }),
  ],
  // React Email templates (src/lib/emails/*.tsx) use the automatic JSX runtime.
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    // Same stubs as `alias` in wrangler.jsonc (why: see there). The adapter has
    // vite bundle the app's server code, where wrangler's aliases don't apply;
    // wrangler's still cover what scripts/patch-worker.mjs appends.
    alias: { "prettier/standalone": noPrettier, "prettier/plugins/html": noPrettier },
  },
  ssr: {
    // Bundle these with vite (per-importer resolution) instead of leaving
    // them external for wrangler's flat resolve: better-auth depends on
    // zod v4 (nested install) while @brainz/contracts + the MCP SDK use the
    // hoisted zod v3 — wrangler would otherwise resolve both to v3.
    noExternal: ["better-auth", /^@better-auth\//, "zod", "better-call"],
  },
  environments: {
    ssr: {
      // The adapter turns on dependency pre-bundling for the server in `vite
      // dev`. Pre-bundled, kit is a second copy whose redirect()/error() the
      // running kit doesn't recognize, so both came back as a 500.
      optimizeDeps: { exclude: ["@sveltejs/kit"] },
    },
  },
  build: {
    rolldownOptions: {
      // `cloudflare:email` is a workerd built-in module (provides EmailMessage
      // for the send_email binding). It has no npm package to resolve — leave
      // it external so the runtime supplies it at execution time.
      external: [/^cloudflare:/],
    },
  },
});
