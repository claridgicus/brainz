import type { PageServerLoad } from "./$types";
// Bundled at build time. The canonical file is still `static/skill.md` (also
// served raw at /skill.md); the page used to fetch it at request time, but on
// the Cloudflare worker that self-fetch never reached the static asset, so
// production showed "coming soon" while /skill.md itself served fine.
import markdown from "../../../static/skill.md?raw";

/** Public page (no session) that renders the self-onboard skill prompt. */
export const load: PageServerLoad = () => ({ markdown: markdown.trim() ? markdown : null });
