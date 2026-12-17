import { describe, expect, it } from "vitest";
import { memberLayout, type MemberLayoutInput } from "./member-layout";

function cluster(n: number): MemberLayoutInput {
	const members = Array.from({ length: n }, (_, i) => `c-${i}`);
	return {
		members,
		head: "c-0",
		R: 60 + 25 * Math.sqrt(n),
		cr: members.map(() => 9),
		degree: members.map((_, i) => (i === 0 ? n : i % 5)),
		fixed: {},
		links: members.slice(1).map((_, i) => [0, i + 1] as [number, number]),
	};
}

describe("memberLayout", () => {
	it("puts a single member at the centre", () => {
		expect(memberLayout({ ...cluster(1) })).toEqual({ ids: ["c-0"], xy: new Float64Array([0, 0]) });
	});

	it("pins the head at the centre and keeps members about inside the disc (containment is a soft force)", () => {
		const input = cluster(60);
		const { ids, xy } = memberLayout(input);
		expect(ids).toHaveLength(60);
		expect(new Set(ids)).toEqual(new Set(input.members));
		const head = ids.indexOf("c-0");
		expect([xy[head * 2], xy[head * 2 + 1]]).toEqual([0, 0]);
		for (let i = 0; i < ids.length; i++) expect(Math.hypot(xy[i * 2]!, xy[i * 2 + 1]!)).toBeLessThanOrEqual(input.R * 1.1);
	});

	it("is deterministic, so the worker and the main-thread fallback agree", () => {
		const a = memberLayout(cluster(120));
		const b = memberLayout(cluster(120));
		expect(a.ids).toEqual(b.ids);
		expect(Array.from(a.xy)).toEqual(Array.from(b.xy));
	});

	it("holds a user anchor where it was dropped", () => {
		const input = { ...cluster(20), fixed: { "c-7": { x: 12, y: -8 } } };
		const { ids, xy } = memberLayout(input);
		const i = ids.indexOf("c-7");
		expect([xy[i * 2], xy[i * 2 + 1]]).toEqual([12, -8]);
	});
});
