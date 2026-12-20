import { describe, expect, it } from "vitest";
import { nearestSegment, VGroup, VPath } from "./virtual-edge.js";

describe("virtual edge paths", () => {
	it("keep classes, d and inline style like an element, and tell their group", () => {
		let changes = 0;
		const g = new VGroup(() => changes++);
		const p = new VPath();
		g.append(p);
		p.classList.add("edge", "agg");
		p.classList.toggle("hl", true);
		p.style.setProperty("--ec", "#123456");
		p.setAttribute("d", "M0,0L1,1");
		expect(p.getAttribute("class")).toBe("edge agg hl");
		expect(p.getAttribute("style")).toBe("--ec: #123456;");
		expect(p.getAttribute("d")).toBe("M0,0L1,1");
		const before = changes;
		p.classList.add("edge");
		p.setAttribute("d", "M0,0L1,1");
		p.style.setProperty("--ec", "#123456");
		expect(changes).toBe(before); // no-op writes don't count
		p.style.strokeWidth = "calc(var(--sw, 1px) * 2)";
		expect(p.style.getPropertyValue("stroke-width")).toBe("calc(var(--sw, 1px) * 2)");
		p.style.removeProperty("stroke-width");
		expect(p.getAttribute("style")).toBe("--ec: #123456;");
	});

	it("keep draw order, raise on append, and leave on remove", () => {
		const g = new VGroup(() => {});
		const [a, b, c] = [new VPath(), new VPath(), new VPath()];
		g.append(a);
		g.append(b);
		g.append(c);
		g.append(a);
		expect([...g]).toEqual([b, c, a]);
		b.remove();
		expect([...g]).toEqual([c, a]);
		expect(b.parent).toBeNull();
	});

	it("dispatch to their listeners", () => {
		const p = new VPath();
		const seen: string[] = [];
		p.addEventListener("pointerenter", () => seen.push("in"));
		p.addEventListener("pointerleave", () => seen.push("out"));
		p.dispatch("pointerenter", new Event("x") as PointerEvent);
		p.dispatch("pointerleave", new Event("x") as PointerEvent);
		expect(seen).toEqual(["in", "out"]);
	});
});

describe("nearestSegment", () => {
	it("finds the closest segment within the tolerance", () => {
		// Two segments, stride 4: (0,0)-(10,0) and (0,5)-(10,5).
		const segs = new Float32Array([0, 0, 10, 0, 0, 5, 10, 5]);
		expect(nearestSegment(segs, 2, 4, 5, 1, 2)).toBe(0);
		expect(nearestSegment(segs, 2, 4, 5, 4, 2)).toBe(1);
		expect(nearestSegment(segs, 2, 4, 5, 2.5, 1)).toBe(-1);
		expect(nearestSegment(segs, 2, 4, 20, 0, 2)).toBe(-1);
	});
});
