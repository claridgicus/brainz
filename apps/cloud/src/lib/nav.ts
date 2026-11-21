/** Sanitize a ?next= redirect target: same-origin relative paths only. */
export function safeNextPath(raw: string | null, fallback = "/dashboard"): string {
  if (!raw) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return fallback;
  return raw;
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

/** Which workspace view a pathname is on (null outside /v/<slug>). */
export function vaultTabOf(pathname: string, slug: string): VaultTab | null {
  const base = `/v/${slug}`;
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  const rest = pathname.slice(base.length).replace(/\/$/, "");
  return VAULT_TABS.find((t) => t.path === rest)?.id ?? null;
}
