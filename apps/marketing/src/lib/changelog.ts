/**
 * The public changelog. `changelog.json` is written by the merge orchestrator's
 * `mchangelog` (format: json) after every landing on main: one day per landing
 * date, newest first, each with `added` / `fixed` / `improved` / `changed`
 * groups built from the landed Conventional Commits (feat / fix / perf; a
 * breaking commit of another type is listed under `changed`). `mchangelog`
 * is the marker of the last commit it read. Edit entries by hand only to fix
 * wording; keep the shape.
 */
import raw from "./changelog.json" with { type: "json" };

export interface ChangelogItem {
	text: string;
	/** The pull request number, when the landing commit names one. */
	pr: number | null;
	breaking: boolean;
	sha: string;
}

export const GROUPS = [
	["added", "Added"],
	["fixed", "Fixed"],
	["improved", "Improved"],
	["changed", "Changed"],
] as const;

export type GroupKey = (typeof GROUPS)[number][0];

export interface ChangelogDay {
	/** YYYY-MM-DD, the landing date. */
	date: string;
	groups: { key: GroupKey; label: string; items: ChangelogItem[] }[];
}

interface RawDay extends Partial<Record<GroupKey, ChangelogItem[]>> {
	date: string;
}

/**
 * Days newest first, each with only its non-empty groups; days with no items
 * are dropped. A date listed twice (a hand edit, a replayed landing) becomes
 * one day with both lists, in file order, so the page and the feed each show
 * it once (one anchor, one feed entry).
 */
export function changelogDays(data: { days?: RawDay[] } = raw as { days?: RawDay[] }): ChangelogDay[] {
	const byDate = new Map<string, Record<GroupKey, ChangelogItem[]>>();
	for (const day of data.days ?? []) {
		const into = byDate.get(day.date) ?? { added: [], fixed: [], improved: [], changed: [] };
		for (const [key] of GROUPS) into[key].push(...(day[key] ?? []));
		byDate.set(day.date, into);
	}
	return [...byDate]
		.map(([date, items]) => ({
			date,
			groups: GROUPS.map(([key, label]) => ({ key, label, items: items[key] })).filter((g) => g.items.length > 0),
		}))
		.filter((day) => day.groups.length > 0)
		.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * The Atom `<updated>` of a day: the latest commit time of its items, so a
 * second landing on the same day (mchangelog appends it to that day) shows as
 * an update in feed readers. `commitTime` maps a sha to its ISO time, or null
 * when it can't tell (a shallow clone); with no time known, the day's midnight UTC.
 */
export function dayUpdated(day: ChangelogDay, commitTime: (sha: string) => string | null): string {
	// Not clamped to the date's midnight UTC: the date is the landing's local day,
	// which can start before it (a morning landing east of UTC).
	let latest = Number.NEGATIVE_INFINITY;
	for (const g of day.groups) {
		for (const it of g.items) {
			const t = Date.parse(commitTime(it.sha) ?? "");
			if (Number.isFinite(t) && t > latest) latest = t;
		}
	}
	if (!Number.isFinite(latest)) latest = Date.parse(`${day.date}T00:00:00Z`);
	return new Date(latest).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** "2026-12-13" → "13 Dec 2026" (UTC, so prerendering never shifts the day). */
export function formatDate(date: string): string {
	return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", {
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
}

/** Splits entry text on `code` spans so they can render as <code> without {@html}. */
export function textParts(text: string): { code: boolean; text: string }[] {
	return text
		.split(/(`[^`]+`)/)
		.filter(Boolean)
		.map((part) =>
			part.length > 1 && part.startsWith("`") && part.endsWith("`")
				? { code: true, text: part.slice(1, -1) }
				: { code: false, text: part },
		);
}
