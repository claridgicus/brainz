/**
 * The project favicon behind the graph's centre node (decision-vault-core-
 * favicon-or-name; SPEC-CLOUD "Vault settings — project website"). A vault's
 * optional `website` names its project; the server finds that site's icon
 * (`<link rel=icon>` / apple-touch-icon, else `/favicon.ico`), checks it
 * (size-capped, content sniffed, SVG sanitised) and caches it in D1
 * `vault_icon`, refreshed weekly (a failed fetch is retried after a day).
 * Without a website, or when nothing usable is found, the centre shows the
 * vault name. The pure parts are exported for tests; `fetchFn` is injectable.
 */
import { eq } from "drizzle-orm";
import type { createDb } from "./db";
import { schema } from "./db";

/** Largest icon accepted (bytes). */
export const MAX_ICON_BYTES = 100_000;
/** Most of the website's HTML read while looking for icon links (bytes). */
export const MAX_HTML_BYTES = 512_000;
/** A cached icon is refetched after a week; a failed fetch after a day. */
export const ICON_TTL_MS = 7 * 24 * 3_600_000;
export const ICON_RETRY_MS = 24 * 3_600_000;
const FETCH_TIMEOUT_MS = 5_000;
/** Candidate icon URLs tried per fetch. */
const MAX_TRIES = 4;

export type IconType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/x-icon" | "image/svg+xml";

export interface Icon {
  contentType: IconType;
  bytes: Uint8Array<ArrayBuffer>;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------ website

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i;

/** Is this hostname a private or loopback address (refused: the server never fetches inward)? */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (PRIVATE_HOST.test(h)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(":")) return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:");
  // A single label (no dot) only resolves on a private network.
  return !h.includes(".");
}

/**
 * The website as stored: trimmed, `https://` added to a bare host, http(s)
 * only, no credentials, no private hosts, the fragment dropped. "" / null
 * clears it.
 */
export function normalizeWebsite(raw: string | null | undefined): { website: string | null } | { error: string } {
  const s = (raw ?? "").trim();
  if (!s) return { website: null };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return { error: "the project website must be a web address, like example.com" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "the project website must be an http or https address" };
  if (url.username || url.password) return { error: "the project website can't carry a username or password" };
  if (isPrivateHost(url.hostname)) return { error: "the project website must be a public address" };
  url.hash = "";
  return { website: url.toString() };
}

// ------------------------------------------------------------ finding the icon

/** Attributes of a tag (`<link a="b" c=d e>`), lower-cased names. */
function attrs(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const body = tag.replace(/^<\s*link\b/i, "").replace(/\/?>$/, "");
  for (let m = re.exec(body); m; m = re.exec(body)) out.set(m[1]!.toLowerCase(), (m[2] ?? m[3] ?? m[4] ?? "").trim());
  return out;
}

const decodeEntities = (s: string): string => s.replace(/&amp;/g, "&").replace(/&#x2f;/gi, "/").replace(/&#47;/g, "/");

/**
 * The page's icon URLs, best first: an SVG icon, then the largest raster up
 * to 512px (apple-touch-icon counts as 180), then `/favicon.ico`. Mask icons
 * (monochrome) are skipped.
 */
export function iconCandidates(html: string, base: string): string[] {
  const found: Array<{ url: string; score: number; order: number }> = [];
  const head = html.slice(0, MAX_HTML_BYTES);
  const tags = head.match(/<link\b[^>]*>/gi) ?? [];
  tags.forEach((tag, order) => {
    const a = attrs(tag);
    const rel = (a.get("rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("icon") && !rel.includes("apple-touch-icon") && !rel.includes("apple-touch-icon-precomposed")) return;
    if (rel.includes("mask-icon")) return;
    const href = decodeEntities(a.get("href") ?? "");
    if (!href || /^(javascript|data|blob):/i.test(href)) return;
    let url: string;
    try {
      url = new URL(href, base).toString();
    } catch {
      return;
    }
    if (!/^https?:/.test(url)) return;
    const type = (a.get("type") ?? "").toLowerCase();
    const svg = type === "image/svg+xml" || /\.svg(\?|$)/i.test(url);
    const sizes = (a.get("sizes") ?? "").toLowerCase();
    const listed = [...sizes.matchAll(/(\d+)x(\d+)/g)].map((m) => Number(m[1]));
    const px = listed.length > 0 ? Math.max(...listed) : rel.some((r) => r.startsWith("apple-touch-icon")) ? 180 : 32;
    // SVG is crisp at any size; rasters: bigger is better up to 512.
    const score = svg ? 1000 : px <= 512 ? px : 512 - (px - 512) / 100;
    found.push({ url, score, order });
  });
  found.sort((a, b) => b.score - a.score || a.order - b.order);
  const out = [...new Set(found.map((f) => f.url))];
  try {
    const ico = new URL("/favicon.ico", base).toString();
    if (!out.includes(ico)) out.push(ico);
  } catch {
    /* no base: no fallback */
  }
  return out;
}

/** What the bytes are (sniffed, never trusting the header), or null when not an accepted image. */
export function sniffIcon(bytes: Uint8Array): IconType | null {
  const b = bytes;
  if (b.length < 4) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return "image/x-icon";
  const head = new TextDecoder().decode(b.subarray(0, 1024)).replace(/^﻿/, "").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}

/**
 * An SVG icon made inert: no scripts, foreign objects, event handlers,
 * external references or entity declarations (refused outright). It is
 * also only ever served with a CSP that blocks everything and shown as an
 * image, so this is a second line of defence. Null when it can't be used.
 */
export function sanitizeSvg(text: string): string | null {
  if (/<!ENTITY/i.test(text) || !/<svg[\s>]/i.test(text)) return null;
  let s = text;
  s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, "").replace(/<script\b[^>]*\/>/gi, "");
  s = s.replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, "").replace(/<foreignObject\b[^>]*\/>/gi, "");
  s = s.replace(/<(iframe|embed|object)\b[\s\S]*?(<\/\1\s*>|\/>)/gi, "");
  s = s.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  s = s.replace(/\s+(?:xlink:)?href\s*=\s*("|')\s*(?!#|data:image\/(?:png|jpeg|gif|webp);)[^"']*\1/gi, "");
  s = s.replace(/url\(\s*(['"]?)\s*(?!#)[^)]*\)/gi, "none");
  s = s.replace(/@import[^;]*;?/gi, "");
  if (/<script|javascript:|<foreignObject/i.test(s)) return null;
  return s;
}

/** Read a response body, at most `cap` bytes (null when it is larger). */
async function readCapped(res: Response, cap: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > cap) return null;
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).subarray(0, cap + 1);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) (out.set(c, at), (at += c.byteLength));
  return out;
}

/** Redirects followed per fetch. */
export const MAX_REDIRECTS = 3;

/**
 * GET with redirects followed by hand (`redirect: "manual"`), so every hop is
 * checked like the website itself: http(s) only and never a private host. At
 * most `MAX_REDIRECTS` hops. Returns the final response and its URL.
 */
async function get(fetchFn: FetchFn, url: string, accept: string): Promise<{ res: Response; url: string }> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const u = new URL(at);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || isPrivateHost(u.hostname)) throw new Error(`refused: ${u.protocol}//${u.hostname}`);
    const res = await fetchFn(at, { headers: { accept, "user-agent": "BrainzIconFetcher/1.0" }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return { res, url: at };
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
    at = new URL(location, at).toString();
  }
}

/** Fetch and check one candidate icon. */
async function fetchOne(fetchFn: FetchFn, url: string): Promise<Icon | null> {
  const { res } = await get(fetchFn, url, "image/svg+xml,image/png,image/*;q=0.8,*/*;q=0.1");
  if (!res.ok) return null;
  const bytes = await readCapped(res, MAX_ICON_BYTES);
  if (!bytes || bytes.length === 0) return null;
  const type = sniffIcon(bytes);
  if (!type) return null;
  if (type !== "image/svg+xml") return { contentType: type, bytes };
  const clean = sanitizeSvg(new TextDecoder().decode(bytes));
  return clean ? { contentType: type, bytes: new TextEncoder().encode(clean) } : null;
}

/** Find the website's icon: its page's icon links, then `/favicon.ico`. Null when nothing usable. */
export async function fetchProjectIcon(website: string, fetchFn: FetchFn = fetch): Promise<Icon | null> {
  let base = website;
  let html = "";
  try {
    const { res, url: final } = await get(fetchFn, website, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1");
    base = final;
    if (res.ok && /html|xml/i.test(res.headers.get("content-type") ?? "")) {
      const page = await readCapped(res, MAX_HTML_BYTES);
      html = page ? new TextDecoder().decode(page) : "";
    }
  } catch {
    /* the page didn't load: /favicon.ico may still */
  }
  for (const url of iconCandidates(html, base).slice(0, MAX_TRIES)) {
    try {
      if (isPrivateHost(new URL(url).hostname)) continue;
      const icon = await fetchOne(fetchFn, url);
      if (icon) return icon;
    } catch {
      /* try the next */
    }
  }
  return null;
}

// ------------------------------------------------------------ cache

const toB64 = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * The vault's cached icon, fetched (and cached) when missing, stale or for a
 * changed website. Null without a website or when nothing usable was found.
 */
export async function vaultIcon(
  db: ReturnType<typeof createDb>,
  vault: { id: string; website: string | null },
  fetchFn: FetchFn = fetch,
  now = Date.now(),
): Promise<Icon | null> {
  if (!vault.website) return null;
  const rows = await db.select().from(schema.vaultIcon).where(eq(schema.vaultIcon.vaultId, vault.id)).limit(1);
  const row = rows[0];
  if (row && row.source === vault.website) {
    const age = now - row.fetchedAt.getTime();
    if (row.data && row.contentType && age < ICON_TTL_MS) return { contentType: row.contentType as IconType, bytes: fromB64(row.data) };
    if (!row.data && age < ICON_RETRY_MS) return null;
  }
  const icon = await fetchProjectIcon(vault.website, fetchFn).catch(() => null);
  const kept = !icon && row?.data && row.contentType && row.source === vault.website ? row : null;
  if (kept) {
    // A refetch that failed keeps serving the last good icon for the same site, and tries again in a day.
    await db
      .update(schema.vaultIcon)
      .set({ fetchedAt: new Date(now - ICON_TTL_MS + ICON_RETRY_MS) })
      .where(eq(schema.vaultIcon.vaultId, vault.id));
    return { contentType: kept.contentType as IconType, bytes: fromB64(kept.data!) };
  }
  const values = {
    vaultId: vault.id,
    source: vault.website,
    contentType: icon?.contentType ?? null,
    data: icon ? toB64(icon.bytes) : null,
    fetchedAt: new Date(now),
  };
  await db
    .insert(schema.vaultIcon)
    .values(values)
    .onConflictDoUpdate({ target: schema.vaultIcon.vaultId, set: { source: values.source, contentType: values.contentType, data: values.data, fetchedAt: values.fetchedAt } });
  return icon;
}

/** Response headers for serving an icon: inert (no scripts, no subresources), never sniffed. */
export function iconHeaders(icon: Icon): Record<string, string> {
  return {
    "content-type": icon.contentType,
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=3600",
  };
}
