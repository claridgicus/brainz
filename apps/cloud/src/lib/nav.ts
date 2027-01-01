/** Sanitize a ?next= redirect target: same-origin relative paths only. */
export function safeNextPath(raw: string | null, fallback = "/dashboard"): string {
  if (!raw) return fallback;
  // URL parsers drop tab/CR/LF, so "/\t/evil" would resolve as "//evil".
  return /^\/(?![/\\])[^\t\r\n]*$/.test(raw) ? raw : fallback;
}

/**
 * The `callbackURL` to hand Better Auth for a ?next= target: the sanitized
 * path made absolute on this page's origin. Better Auth only accepts a
 * *relative* callbackURL whose query is plain `[\w-.+/=&%@]`, so a decoded
 * next like `/oauth/authorize?...&redirect_uri=https://claude.ai/...` (the
 * MCP consent bounce) failed with INVALID_CALLBACK_URL. Absolute URLs are
 * checked by origin only, and our own origin is in trustedOrigins.
 */
export function authCallbackURL(rawNext: string | null, origin: string, fallback = "/dashboard"): string {
  const url = new URL(safeNextPath(rawNext, fallback), origin);
  // The URL parser drops tabs/newlines ("/\t/evil" → "//evil"): re-check the origin.
  return url.origin === new URL(origin).origin ? url.href : new URL(fallback, origin).href;
}

/** The vault workspace's views, in nav order (the pink shell bar in (app)/+layout.svelte). */
export const VAULT_TABS = [
  { id: "graph", label: "Graph", path: "" },
  { id: "board", label: "Board", path: "/board" },
  { id: "features", label: "Features", path: "/features" },
  { id: "burndown", label: "Burndown", path: "/burndown" },
  { id: "settings", label: "Settings", path: "/settings" },
] as const;
export type VaultTab = (typeof VAULT_TABS)[number]["id"];

/** Which workspace view a pathname is on (null outside /v/<ref>; `ref` is the URL's slug or id). */
export function vaultTabOf(pathname: string, ref: string): VaultTab | null {
  const base = `/v/${ref}`;
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  const rest = pathname.slice(base.length).replace(/\/$/, "");
  return VAULT_TABS.find((t) => t.path === rest)?.id ?? null;
}
