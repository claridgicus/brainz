// The edge-bundle job's wire format between the graph and its worker
// (member-layout.worker.ts; decision-graph-60fps stage 4). Posting ~1.5k nested
// input objects and receiving their routes as Maps of objects was a 10-25ms
// structured clone on the main thread of a 4-core box (a far-cluster jump's long
// task), so both directions travel as flat typed arrays (transferred, not copied)
// plus string arrays, and are unpacked into the usual shapes on the other side.

import type { BundleEnd, BundleInput, BundleResult } from "./graph-bundle";

/** Floats per packed input: two ends of 8 (x, y, r, gx, gy, gR, hub, group) + strands, flags, weight. */
const IN = 19;

export interface PackedInputs {
	keys: string[];
	/** interned group ids (an end's `group` is an index into this) */
	groups: string[];
	nums: Float64Array;
}

export function packInputs(inputs: readonly BundleInput[]): PackedInputs {
	const groups: string[] = [];
	const groupAt = new Map<string, number>();
	const g = (id: string): number => {
		let i = groupAt.get(id);
		if (i === undefined) {
			i = groups.length;
			groups.push(id);
			groupAt.set(id, i);
		}
		return i;
	};
	const nums = new Float64Array(inputs.length * IN);
	const keys: string[] = new Array(inputs.length);
	inputs.forEach((inp, k) => {
		keys[k] = inp.key;
		let o = k * IN;
		for (const e of [inp.a, inp.b]) {
			nums[o++] = e.x;
			nums[o++] = e.y;
			nums[o++] = e.r;
			nums[o++] = e.gx;
			nums[o++] = e.gy;
			nums[o++] = e.gR;
			nums[o++] = e.hub ?? -1;
			nums[o++] = g(e.group);
		}
		nums[o++] = inp.strands;
		nums[o++] = (inp.arrow ? 1 : 0) | (inp.viaHub ? 2 : 0) | (inp.weight !== undefined ? 4 : 0);
		nums[o] = inp.weight ?? 0;
	});
	return { keys, groups, nums };
}

export function unpackInputs(p: PackedInputs): BundleInput[] {
	const out: BundleInput[] = new Array(p.keys.length);
	for (let k = 0; k < p.keys.length; k++) {
		let o = k * IN;
		const end = (): BundleEnd => {
			const e: BundleEnd = { x: p.nums[o]!, y: p.nums[o + 1]!, r: p.nums[o + 2]!, gx: p.nums[o + 3]!, gy: p.nums[o + 4]!, gR: p.nums[o + 5]!, group: p.groups[p.nums[o + 7]!]! };
			if (p.nums[o + 6]! >= 0) e.hub = p.nums[o + 6]!;
			o += 8;
			return e;
		};
		const a = end();
		const b = end();
		const flags = p.nums[o + 1]!;
		const inp: BundleInput = { key: p.keys[k]!, a, b, strands: p.nums[o]! };
		if (flags & 1) inp.arrow = true;
		if (flags & 2) inp.viaHub = true;
		if (flags & 4) inp.weight = p.nums[o + 2]!;
		out[k] = inp;
	}
	return out;
}

export interface PackedResult {
	keys: string[];
	paths: string[];
	/** per key: mid x, y (NaN: none) */
	mids: Float64Array;
	/** per tie: x1, y1, x2, y2 */
	ties: Float64Array;
	/** per trunk: x, y, count */
	trunks: Float64Array;
	bundles: number;
}

export function packResult(res: BundleResult): PackedResult {
	const keys = [...new Set([...res.paths.keys(), ...res.mids.keys()])];
	const mids = new Float64Array(keys.length * 2).fill(Number.NaN);
	keys.forEach((k, i) => {
		const m = res.mids.get(k);
		if (m) {
			mids[i * 2] = m.x;
			mids[i * 2 + 1] = m.y;
		}
	});
	const ties = new Float64Array(res.ties.length * 4);
	res.ties.forEach((t, i) => ties.set([t.x1, t.y1, t.x2, t.y2], i * 4));
	const trunks = new Float64Array(res.trunks.length * 3);
	res.trunks.forEach((t, i) => trunks.set([t.x, t.y, t.count], i * 3));
	return { keys, paths: keys.map((k) => res.paths.get(k) ?? ""), mids, ties, trunks, bundles: res.bundles };
}

export function unpackResult(p: PackedResult): BundleResult {
	const paths = new Map<string, string>();
	const mids = new Map<string, { x: number; y: number }>();
	p.keys.forEach((k, i) => {
		if (p.paths[i]) paths.set(k, p.paths[i]!);
		const x = p.mids[i * 2]!;
		if (!Number.isNaN(x)) mids.set(k, { x, y: p.mids[i * 2 + 1]! });
	});
	const ties = [];
	for (let i = 0; i < p.ties.length; i += 4) ties.push({ x1: p.ties[i]!, y1: p.ties[i + 1]!, x2: p.ties[i + 2]!, y2: p.ties[i + 3]! });
	const trunks = [];
	for (let i = 0; i < p.trunks.length; i += 3) trunks.push({ x: p.trunks[i]!, y: p.trunks[i + 1]!, count: p.trunks[i + 2]! });
	return { paths, mids, ties, trunks, bundles: p.bundles };
}

/** The buffers to transfer (not copy) with a packed message. */
export function transferables(p: PackedInputs | PackedResult): ArrayBuffer[] {
	return "nums" in p ? [p.nums.buffer as ArrayBuffer] : [p.mids.buffer as ArrayBuffer, p.ties.buffer as ArrayBuffer, p.trunks.buffer as ArrayBuffer];
}
