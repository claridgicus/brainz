/**
 * A separate process for note-lock.test.ts: acquire the lockfile, log
 * start/end around a hold, release. argv: lockFile logFile holdMs label staleMs
 */
import { appendFileSync } from "node:fs";
import { acquireLockFile } from "../../src/note-lock.js";

const [lock, log, holdMs, label, staleMs] = process.argv.slice(2);
const lease = await acquireLockFile(lock!, { staleMs: Number(staleMs), heartbeatMs: 50, settleMs: 40 });
appendFileSync(log!, `start ${label}\n`);
await new Promise((r) => setTimeout(r, Number(holdMs)));
await lease.assertOwned();
appendFileSync(log!, `end ${label}\n`);
await lease.release();
