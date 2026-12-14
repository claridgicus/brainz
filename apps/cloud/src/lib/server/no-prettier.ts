/**
 * Stand-in for `prettier/standalone` and `prettier/plugins/html` in the Worker
 * bundle (wrangler.jsonc "alias"). @react-email/render imports prettier lazily
 * for `render(…, { pretty: true })`, which the mailer never uses, but the
 * bundler would still ship ~250 KB of prettier chunks. Calling it is a bug.
 */
export function format(): never {
  throw new Error("prettier is not bundled in the Worker: render emails without { pretty: true }");
}

export default {};
