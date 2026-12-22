import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    // SvelteKit 3 takes its config here (a svelte.config.js is refused);
    // `#lib` resolves through the "imports" map in package.json.
    sveltekit({
      preprocess: vitePreprocess(),
      adapter: adapter({
        pages: "build",
        assets: "build",
        // Served by Cloudflare assets `not_found_handling: "404-page"` — renders +error.svelte client-side.
        fallback: "404.html",
        precompress: false,
        strict: true,
      }),
    }),
  ],
});
