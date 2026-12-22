import { execFileSync } from "node:child_process";
import { changelogDays, dayUpdated, formatDate } from "#lib/changelog.ts";
import { GITHUB_URL, SITE_URL } from "#lib/links.ts";

/** Atom feed of the changelog: one entry per landing day, prerendered to build/changelog.xml. */
export const prerender = true;

function esc(s: string): string {
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

/** A commit's committer time (the landing time of a squashed PR), or null when git can't tell. */
function commitTime(sha: string): string | null {
	try {
		return execFileSync("git", ["show", "-s", "--format=%cI", sha], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch {
		return null;
	}
}

export function GET(): Response {
	const days = changelogDays();
	const page = `${SITE_URL}/changelog`;
	const dayTimes = days.map((day) => dayUpdated(day, commitTime));
	const updated = dayTimes.reduce((a, b) => (a > b ? a : b), "2026-01-01T00:00:00Z");
	const entries = days.map((day, i) => {
		// The entry's HTML, escaped once more as Atom `type="html"` content.
		const html = day.groups
			.map(
				(g) =>
					`<h3>${esc(g.label)}</h3><ul>${g.items
						.map(
							(it) =>
								`<li>${it.breaking ? "<strong>Breaking:</strong> " : ""}${esc(it.text)}${
									it.pr ? ` (<a href="${GITHUB_URL}/pull/${it.pr}">#${it.pr}</a>)` : ""
								}</li>`,
						)
						.join("")}</ul>`,
			)
			.join("");
		return `  <entry>
    <title>${esc(formatDate(day.date))}</title>
    <id>tag:brownmatter.ai,2026:changelog/${day.date}</id>
    <link href="${page}#${day.date}"/>
    <updated>${dayTimes[i]}</updated>
    <content type="html">${esc(html)}</content>
  </entry>`;
	});
	const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Brainz changelog</title>
  <subtitle>What shipped in Brainz, newest first.</subtitle>
  <id>${page}</id>
  <link rel="alternate" href="${page}"/>
  <link rel="self" href="${SITE_URL}/changelog.xml"/>
  <updated>${updated}</updated>
  <author><name>Brownmatter</name></author>
${entries.join("\n")}
</feed>
`;
	return new Response(xml, { headers: { "content-type": "application/atom+xml; charset=utf-8" } });
}
