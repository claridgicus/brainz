// node --test: the changelog helpers behind /changelog and /changelog.xml
// (src/lib/changelog.ts, run straight from TypeScript by Node's type stripping).
import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogDays, dayUpdated, formatDate, textParts } from "../src/lib/changelog.ts";

const item = (text, sha = "a".repeat(40)) => ({ text, pr: null, breaking: false, sha });

test("changelogDays sorts newest first whatever the file order, and drops empty groups and days", () => {
	const days = changelogDays({
		days: [
			{ date: "2026-12-01", fixed: [item("old fix")] },
			{ date: "2026-12-14", added: [item("new")], fixed: [], improved: [], changed: [] },
			{ date: "2026-12-10", added: [], fixed: [] },
		],
	});
	assert.deepEqual(
		days.map((d) => [d.date, d.groups.map((g) => g.key)]),
		[
			["2026-12-14", ["added"]],
			["2026-12-01", ["fixed"]],
		],
	);
});

test("changelogDays merges a date listed twice into one day, in file order", () => {
	const days = changelogDays({
		days: [
			{ date: "2026-12-14", added: [item("first")] },
			{ date: "2026-12-14", added: [item("second")], fixed: [item("a fix")] },
		],
	});
	assert.equal(days.length, 1);
	assert.deepEqual(
		days[0].groups.map((g) => [g.key, g.items.map((i) => i.text)]),
		[
			["added", ["first", "second"]],
			["fixed", ["a fix"]],
		],
	);
});

test("changelogDays tolerates a file without days", () => {
	assert.deepEqual(changelogDays({}), []);
});

test("formatDate is the UTC day, never shifted by the local zone", () => {
	assert.equal(formatDate("2026-12-13"), "13 Dec 2026");
	assert.equal(formatDate("2026-01-01"), "1 Jan 2026");
});

test("textParts splits code spans, and leaves lone or empty backticks as text", () => {
	assert.deepEqual(textParts("run `brainz validate` now"), [
		{ code: false, text: "run " },
		{ code: true, text: "brainz validate" },
		{ code: false, text: " now" },
	]);
	assert.deepEqual(textParts("`only`"), [{ code: true, text: "only" }]);
	assert.deepEqual(textParts("an `unmatched tick"), [{ code: false, text: "an `unmatched tick" }]);
	assert.deepEqual(textParts("empty `` pair"), [{ code: false, text: "empty `` pair" }]);
	assert.deepEqual(textParts(""), []);
});

test("dayUpdated is the latest landing time of the day, so a second landing updates the entry", () => {
	const [day] = changelogDays({
		days: [{ date: "2026-12-14", added: [item("feat", "1".repeat(40))], fixed: [item("fix", "2".repeat(40))] }],
	});
	const times = { ["1".repeat(40)]: "2026-12-14T09:00:00+11:00", ["2".repeat(40)]: "2026-12-14T15:30:05+11:00" };
	assert.equal(dayUpdated(day, (sha) => times[sha] ?? null), "2026-12-14T04:30:05Z");
});

test("dayUpdated keeps a morning landing east of UTC, before the date's midnight UTC", () => {
	const [day] = changelogDays({ days: [{ date: "2026-12-15", added: [item("feat")] }] });
	assert.equal(dayUpdated(day, () => "2026-12-15T09:00:00+11:00"), "2026-12-14T22:00:00Z");
});

test("dayUpdated falls back to the day's midnight when git can't tell", () => {
	const [day] = changelogDays({ days: [{ date: "2026-12-14", added: [item("feat")] }] });
	assert.equal(dayUpdated(day, () => null), "2026-12-14T00:00:00Z");
	assert.equal(dayUpdated(day, () => "not a date"), "2026-12-14T00:00:00Z");
});
