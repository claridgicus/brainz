// The force graph's member layouts, off the main thread (member-layout.ts).
// One job per message, so a new generation's jobs queue behind at most one
// stale run; the reply transfers its positions buffer.

import { memberLayout, type MemberLayoutJob, type MemberLayoutReply } from "./member-layout";

let latest = 0;
self.onmessage = (ev: MessageEvent<MemberLayoutJob | { gen: number; cancel: true }>) => {
	const job = ev.data;
	latest = Math.max(latest, job.gen);
	if ("cancel" in job) return;
	// A newer graph or layout superseded this job: skip it.
	if (job.gen < latest) return;
	const { ids, xy } = memberLayout(job.input);
	const reply: MemberLayoutReply = { gen: job.gen, cid: job.cid, ids, xy };
	(self as unknown as Worker).postMessage(reply, [xy.buffer]);
};
