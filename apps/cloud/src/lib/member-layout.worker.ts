// The force graph's member layouts, off the main thread (member-layout.ts).
// One job per message, so a new generation's jobs queue behind at most one
// stale run; the reply transfers its positions buffer.

import { bundleEdges } from "./graph-bundle";
import { buildClusters } from "./graph-lod";
import { buildWedges, radialLayout } from "./graph-radial";
import { packResult, transferables, unpackInputs } from "./bundle-wire";
import { memberLayout, type BundleJob, type BundleReply, type MemberLayoutJob, type MemberLayoutReply, type StructureJob, type StructureReply } from "./member-layout";

let latest = 0;
self.onmessage = (ev: MessageEvent<MemberLayoutJob | StructureJob | BundleJob | { gen: number; cancel: true }>) => {
	const job = ev.data;
	// A fresh map's first edge bundle (graph-bundle.ts), off the main thread.
	if ("bundle" in job) {
		const reply: BundleReply = { bundle: job.bundle, wire: packResult(bundleEdges(unpackInputs(job.wire), job.opts)) };
		(self as unknown as Worker).postMessage(reply, transferables(reply.wire));
		return;
	}
	// Both layouts' structure for a graph (graph-radial.ts, graph-lod.ts): the layout
	// not showing, ready before a first switch to it.
	if ("structure" in job) {
		const reply: StructureReply = { structure: job.structure, want: job.want, skeleton: job.skeleton };
		if (job.want === "radial") {
			const titles = new Map(job.nodes.map((n) => [n.id, n.title]));
			reply.rl = radialLayout(job.nodes, job.edges);
			reply.wedges = buildWedges(reply.rl, (id) => titles.get(id) ?? id, job.wedgeMax, job.skeleton);
		} else reply.clusters = buildClusters(job.nodes, job.edges);
		(self as unknown as Worker).postMessage(reply);
		return;
	}
	latest = Math.max(latest, job.gen);
	if ("cancel" in job) return;
	// A newer graph or layout superseded this job: skip it.
	if (job.gen < latest) return;
	const { ids, xy } = memberLayout(job.input);
	const reply: MemberLayoutReply = { gen: job.gen, cid: job.cid, ids, xy };
	(self as unknown as Worker).postMessage(reply, [xy.buffer]);
};
