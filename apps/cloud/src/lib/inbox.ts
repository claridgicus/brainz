/** Decision inbox helpers (SPEC-CLOUD.md "Decision inbox"): pure, unit-tested. */
import type { InboxItem } from "@brainz/contracts";

/** An item's identity across vaults, and the `?d=` of a notification's link. */
export const itemKey = (i: Pick<InboxItem, "vaultId"> & { decision: { id: string } }): string => `${i.vaultId}:${i.decision.id}`;

/** How long ago, short: "now", "12m", "5h", "3d". */
export function ageOf(iso: string, now: number): string {
  const min = Math.floor((now - Date.parse(iso)) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.floor(min / 60)}h`;
  return `${Math.floor(min / 1440)}d`;
}

export interface LaterChoice {
  label: string;
  until: Date;
}

/** The "Ask me later" times: an hour, this evening (while it is still over an hour off) and tomorrow at 9:00. */
export function laterChoices(now: Date): LaterChoice[] {
  const at = (days: number, hour: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const hour = new Date(now.getTime() + 3_600_000);
  const evening = at(0, 18);
  return [
    { label: "In 1 hour", until: hour },
    ...(evening > hour ? [{ label: "This evening", until: evening }] : []),
    { label: "Tomorrow", until: at(1, 9) },
  ];
}

/** Where an item shows: "later" until its time passes, "held" until the user releases it. */
export function placeOf(i: InboxItem, now: number): "waiting" | "later" | "held" {
  if (i.held) return "held";
  return i.laterUntil !== undefined && Date.parse(i.laterUntil) > now ? "later" : "waiting";
}

export function splitInbox(items: readonly InboxItem[], now: number): Record<"waiting" | "later" | "held", InboxItem[]> {
  const at = (place: string): InboxItem[] => items.filter((i) => placeOf(i, now) === place);
  return { waiting: at("waiting"), later: at("later"), held: at("held") };
}

/** Whether "approve" means something for it: the asker recommended one of its options. */
export const recommendedOf = (i: InboxItem) => i.decision.options.find((o) => o.id === i.decision.recommended);

/** The note's `#concept:<id>` anchors (see markdown.ts) as links into the vault. */
export function vaultLinks(html: string, vaultRef: string): string {
  return html.replace(/href="#concept:([^"]*)"/g, (_m, id: string) => {
    let raw = id;
    try {
      raw = decodeURIComponent(id);
    } catch {
      /* already plain */
    }
    return `href="/v/${encodeURIComponent(vaultRef)}?focus=${encodeURIComponent(raw)}"`;
  });
}
