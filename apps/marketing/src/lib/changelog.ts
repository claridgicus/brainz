/**
 * The public changelog. `changelog.json` is written by the merge orchestrator's
 * `mchangelog` (format: json) after every landing on main: one day per landing
 * date, newest first, each with `added` / `fixed` / `improved` / `changed`
 * groups built from the landed Conventional Commits (feat / fix / perf; a
 * breaking commit of another type is listed under `changed`). `mchangelog`
 * is the marker of the last commit it read. Edit entries by hand only to fix
 * wording; keep the shape.
 */
import raw from "./changelog.json";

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

/** Days newest first, each with only its non-empty groups; days with no items are dropped. */
export function changelogDays(data: { days?: RawDay[] } = raw as { days?: RawDay[] }): ChangelogDay[] {
	return (data.days ?? [])
		.map((day) => ({
			date: day.date,
			groups: GROUPS.map(([key, label]) => ({ key, label, items: day[key] ?? [] })).filter(
				(g) => g.items.length > 0,
			),
		}))
		.filter((day) => day.groups.length > 0)
		.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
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
