// Edge "paths" without SVG elements, for the force layout's GPU-drawn edges
// (decision-graph-60fps stage 5). The graph keeps ~1k edge objects in Force; as
// SVG paths, unpainted but hit-tested, every screen-unit restyle, route write and
// LOD reconcile touched them (a far jump's long tasks right after a load). These
// implement the slice of the element API the graph uses (class list, `d`, inline
// style, dataset, listeners, remove, raise-by-append); the edge layer draws them,
// their look is read from one real probe path per class/style key, and hover is a
// hit-test over the layer's segments.

type Listener = (ev: PointerEvent) => void;

/** An inline style: the properties the graph sets (custom properties, stroke-width). */
export class VStyle {
	private readonly props = new Map<string, string>();
	constructor(private readonly changed: () => void) {}
	getPropertyValue(name: string): string {
		return this.props.get(name) ?? "";
	}
	setProperty(name: string, value: string): void {
		if (!value) {
			this.removeProperty(name);
			return;
		}
		if (this.props.get(name) === value) return;
		this.props.set(name, value);
		this.changed();
	}
	removeProperty(name: string): string {
		const old = this.props.get(name) ?? "";
		if (this.props.delete(name)) this.changed();
		return old;
	}
	get strokeWidth(): string {
		return this.getPropertyValue("stroke-width");
	}
	set strokeWidth(value: string) {
		this.setProperty("stroke-width", value);
	}
	/** As a `style` attribute (insertion order, like the DOM's). */
	get cssText(): string {
		return [...this.props].map(([k, v]) => `${k}: ${v};`).join(" ");
	}
}

/** A class list in insertion order, like the DOM's. */
export class VClassList {
	private readonly names = new Set<string>();
	constructor(private readonly changed: () => void) {}
	add(...names: string[]): void {
		let any = false;
		for (const n of names) if (!this.names.has(n)) (this.names.add(n), (any = true));
		if (any) this.changed();
	}
	remove(...names: string[]): void {
		let any = false;
		for (const n of names) if (this.names.delete(n)) any = true;
		if (any) this.changed();
	}
	toggle(name: string, force?: boolean): boolean {
		const on = force ?? !this.names.has(name);
		if (on) this.add(name);
		else this.remove(name);
		return on;
	}
	contains(name: string): boolean {
		return this.names.has(name);
	}
	get value(): string {
		return [...this.names].join(" ");
	}
}

/** One edge path the GPU layer draws. */
export class VPath {
	readonly virtual = true;
	readonly classList: VClassList;
	readonly style: VStyle;
	readonly dataset: Record<string, string> = {};
	d: string | null = null;
	parent: VGroup | null = null;
	/** Bumped on every append (a raise): the layer moves it to the top of its draw order. */
	seq = 0;
	private readonly listeners = new Map<string, Listener[]>();
	constructor() {
		const changed = (): void => this.parent?.changed();
		this.classList = new VClassList(changed);
		this.style = new VStyle(changed);
	}
	getAttribute(name: string): string | null {
		if (name === "d") return this.d;
		if (name === "class") return this.classList.value;
		if (name === "style") return this.style.cssText || null;
		return null;
	}
	setAttribute(name: string, value: string): void {
		if (name !== "d" || this.d === value) return;
		this.d = value;
		this.parent?.changed();
	}
	remove(): void {
		this.parent?.delete(this);
	}
	addEventListener(type: string, fn: Listener): void {
		const l = this.listeners.get(type) ?? [];
		l.push(fn);
		this.listeners.set(type, l);
	}
	/** Fire this edge's listeners (the hit-test's hover). */
	dispatch(type: string, ev: PointerEvent): void {
		for (const fn of this.listeners.get(type) ?? []) fn(ev);
	}
}

/** The edges, in draw order (append moves one to the top, like the DOM). */
export class VGroup {
	private readonly items = new Set<VPath>();
	constructor(readonly changed: () => void) {}
	append(p: VPath): void {
		if (p.parent && p.parent !== this) p.parent.delete(p);
		this.items.delete(p);
		this.items.add(p);
		p.parent = this;
		p.seq++;
		this.changed();
	}
	delete(p: VPath): void {
		if (!this.items.delete(p)) return;
		p.parent = null;
		this.changed();
	}
	clear(): void {
		for (const p of this.items) p.parent = null;
		this.items.clear();
		this.changed();
	}
	get size(): number {
		return this.items.size;
	}
	[Symbol.iterator](): IterableIterator<VPath> {
		return this.items.values();
	}
}

/**
 * The nearest segment to (x, y) within `tol` (graph units): its index in `segs`
 * (x0, y0, x1, y1 every `stride` floats), or -1. With `alphaAt`, segments whose
 * alpha there is 0 are skipped.
 */
export function nearestSegment(segs: Float32Array, count: number, stride: number, x: number, y: number, tol: number, alphaAt = -1, skip?: (j: number) => boolean): number {
	let best = -1;
	let bestD = tol * tol;
	for (let j = 0; j < count; j++) {
		const o = j * stride;
		// A freed slot's segments (alpha 0) are not there; `skip` ones aren't pickable.
		if (alphaAt >= 0 && segs[o + alphaAt] === 0) continue;
		if (skip?.(j)) continue;
		const ax = segs[o]!, ay = segs[o + 1]!, bx = segs[o + 2]!, by = segs[o + 3]!;
		// Quick reject on the segment's box.
		if (x < Math.min(ax, bx) - tol || x > Math.max(ax, bx) + tol || y < Math.min(ay, by) - tol || y > Math.max(ay, by) + tol) continue;
		const dx = bx - ax, dy = by - ay;
		const len2 = dx * dx + dy * dy;
		const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
		const px = ax + t * dx - x, py = ay + t * dy - y;
		const d2 = px * px + py * py;
		if (d2 <= bestD) {
			bestD = d2;
			best = j;
		}
	}
	return best;
}
