/**
 * The task event feed and lane state through the REAL VaultDO class over
 * better-sqlite3 (same shim as vault-do-burndown.test.ts): append order,
 * cursor resume, reset, filters, decision fan-out, set_lane / clear_lane,
 * and the v11 → v12 migration. Results parse against the contracts.
 */
import Database from "better-sqlite3";
import { laneOutputSchema, taskFeedResultSchema } from "@brainz/contracts";
import { isClaimFresh } from "@brainz/engine";
import { describe, expect, it } from "vitest";
import { VaultDO } from "./vault-do";

function fakeState() {
  const db = new Database(":memory:");
  let ready: Promise<unknown> = Promise.resolve();
  const sql = {
    exec(query: string, ...raw: unknown[]) {
      // DO SQLite binds ArrayBuffer blobs; better-sqlite3 wants Buffers.
      const binds = raw.map((b) => (b instanceof ArrayBuffer ? Buffer.from(b) : b));
      const stmt = db.prepare(query);
      const rows = stmt.reader ? (stmt.all(...binds) as Record<string, unknown>[]) : (stmt.run(...binds), []);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0];
        },
      };
    },
  };
  const state = {
    storage: {
      sql,
      // DO transactionSync: everything inside commits or rolls back together.
      transactionSync<T>(fn: () => T): T {
        return db.transaction(fn)();
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      deleteAll: async () => {},
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  return { state, ready: () => ready, db };
}

async function freshVault() {
  const fake = fakeState();
  const vault = new VaultDO(fake.state as never, {});
  await fake.ready();
  return { vault, fake };
}

const kinds = (r: { events: { task: string; kind: string; change?: string }[] }) =>
  r.events.map((e) => `${e.task}:${e.kind}${e.change ? `:${e.change}` : ""}`);

describe("VaultDO task feed", () => {
  it("returns events in append order with a resumable cursor; burndown still sees lifecycle only", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "a", type: "task", taskStatus: "open", tags: ["ready"] });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b" });
    await vault.takeTask({ id: "t1", takenBy: "w" });
    const first = vault.taskFeed({ limit: 2 });
    expect(taskFeedResultSchema.safeParse(first).success).toBe(true);
    expect(kinds(first)).toEqual(["t1:created", "t1:scope_added"]);
    expect(first.hasMore).toBe(true);
    const rest = vault.taskFeed({ since: first.cursor });
    expect(kinds(rest)).toEqual(["t1:edited", "t1:taken", "t1:transition"]);
    expect(rest.events[0]).toMatchObject({ fields: ["body"] });
    expect(vault.taskFeed({ since: rest.cursor })).toEqual({ events: [], cursor: rest.cursor, hasMore: false });
    await vault.completeTask({ id: "t1", outcome: "shipped" });
    // complete_task appends the Outcome section: done, then the body edit and
    // the workflow transition (taken → done, SPEC.md "Task workflows").
    expect(kinds(vault.taskFeed({ since: rest.cursor }))).toEqual(["t1:done", "t1:edited", "t1:transition"]);
    expect(vault.taskEvents().map((e) => e.kind)).toEqual(["created", "scope_added", "taken", "done"]);
    const now = vault.taskFeed({ since: "now" });
    expect(now.events).toEqual([]);
    expect(vault.taskFeed({ since: now.cursor }).events).toEqual([]);
  });

  it("answers reset (with the head) for a foreign, future or pruned cursor", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "x" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    for (const since of ["junk", "tf1.log.1.abc", "tf1.do.zz"]) {
      expect(vault.taskFeed({ since })).toEqual({ events: [], cursor: head, hasMore: false, reset: true });
    }
    // Rows before the cursor were pruned: older cursors can no longer be served.
    fake.db.exec(`DELETE FROM task_event WHERE seq = 1`);
    expect(vault.taskFeed({ since: "tf1.do.0" }).reset).toBe(true);
    expect(vault.taskFeed({ since: "tf1.do.1" }).reset).toBeUndefined();
  });

  it("filters by tags and epic; an unknown epic is a 404-style error", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature", relations: { part_of: ["e1"] } });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { realizes: ["f1"] } });
    // Orphan guard: t2 needs an edge, but not one that puts it in e1.
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", type: "task", tags: ["ready"], relations: { related_to: ["t1"] } });
    expect(new Set(vault.taskFeed({ epic: "e1" }).events.map((e) => e.task))).toEqual(new Set(["t1"]));
    expect(new Set(vault.taskFeed({ tags: ["ready"] }).events.map((e) => e.task))).toEqual(new Set(["t2"]));
    // Dropping the tag still reaches a tag-filtered reader.
    const c = vault.taskFeed({ since: "now" }).cursor;
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", tags: [] });
    expect(kinds(vault.taskFeed({ since: c, tags: ["ready"] }))).toEqual(["t2:scope_removed"]);
    expect(() => vault.taskFeed({ epic: "ghost" })).toThrow(/unknown epic/);
  });

  it("an epic-filtered cursor keeps a removal after its scope leaves the epic", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "d1", title: "D1", body: "", type: "domain" });
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic", relations: { part_of: ["d1"] } });
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature", relations: { part_of: ["e1"] } });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { realizes: ["f1"] } });
    const c = vault.taskFeed({ since: "now", epic: "e1" }).cursor;
    // The task leaves F1 (for D1), then F1 leaves E1: the removal happened inside E1.
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { part_of: ["d1"] } });
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature", relations: { part_of: ["d1"] } });
    expect(kinds(vault.taskFeed({ since: c }))).toContain("t1:scope_removed");
    const r = vault.taskFeed({ since: c, epic: "e1" });
    expect(kinds(r)).toEqual(["t1:scope_removed"]);
    // `within` stays internal: the wire event is the contracts shape.
    expect(taskFeedResultSchema.safeParse(r).success).toBe(true);
    expect(Object.keys(r.events[0]!)).not.toContain("within");
  });

  it("an unfiltered poll at the head reads neither the graph nor the whole log", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    const sql = fake.state.storage.sql;
    const exec = sql.exec.bind(sql);
    const seen: string[] = [];
    sql.exec = (query: string, ...binds: unknown[]) => {
      seen.push(query);
      return exec(query, ...binds);
    };
    try {
      expect(vault.taskFeed({ since: head })).toEqual({ events: [], cursor: head, hasMore: false });
    } finally {
      sql.exec = exec;
    }
    expect(seen.some((q) => /FROM (concept|edge)\b/.test(q))).toBe(false);
    expect(seen.some((q) => /MIN\(|MAX\(/.test(q))).toBe(false);
  });

  it("fans decision edits out to the linked tasks", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    // Orphan guard: t2 needs an edge to an existing concept.
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", type: "task", relations: { related_to: ["t1"] } });
    const c = vault.taskFeed({ since: "now" }).cursor;
    await vault.upsertConcept({ id: "d1", title: "D1", body: "", type: "decision", relations: { governs: ["t1"] } });
    await vault.link({ from: "t2", to: "d1", relation: "governed_by" });
    await vault.upsertConcept({ id: "d1", title: "D1 revised", body: "" });
    vault.deleteConcept("d1");
    const feed = vault.taskFeed({ since: c });
    expect(kinds(feed)).toEqual([
      "t1:decision:created",
      "t2:edited",
      "t2:decision:linked",
      "t1:decision:edited",
      "t2:decision:edited",
      "t1:decision:deleted",
      "t2:decision:deleted",
    ]);
    expect(feed.events.find((e) => e.change === "edited")).toMatchObject({ concept: "d1", fields: ["title"] });
  });
});

describe("VaultDO list_tasks order and delete_concept", () => {
  it("lists tasks oldest first, ties by id, and takes the oldest open one", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "work", title: "Work", body: "x", type: "domain" });
    for (const id of ["a-new", "c-old", "b-old"]) await vault.upsertConcept({ id, title: id, body: "[[work]]", type: "task" });
    for (const [id, at] of [["a-new", "2026-01-02T00:00:00.000Z"], ["c-old", "2026-01-01T00:00:00.000Z"], ["b-old", "2026-01-01T00:00:00.000Z"]]) {
      fake.db.prepare("UPDATE concept SET created_at = ? WHERE id = ?").run(at, id);
    }
    expect(vault.listTasks().tasks.map((t) => t.id)).toEqual(["b-old", "c-old", "a-new"]);
    expect((await vault.takeTask({ takenBy: "w1" })).task.id).toBe("b-old");
  });

  it("deleting twice succeeds both times, and only the first removes anything", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "junk", title: "Junk", body: "x" });
    expect(vault.deleteConcept("junk")).toMatchObject({ ok: true, deleted: true });
    expect(vault.deleteConcept("junk")).toMatchObject({ ok: true, deleted: false });
  });
});

describe("VaultDO set_lane / clear_lane", () => {
  it("stores the lane, swaps job-* tags, keeps title/body/lifecycle and emits lane events", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Keep.", type: "task", tags: ["ready"] });
    await vault.takeTask({ id: "t1", takenBy: "herdr:x" });
    const c = vault.taskFeed({ since: "now" }).cursor;
    const set = await vault.setLane({ id: "t1", lane: { branch: "feat", head: "abc" }, state: "running" });
    expect(laneOutputSchema.safeParse({ task: (({ body: _b, ...m }) => m)(set.task) }).success).toBe(true);
    expect(set.task).toMatchObject({ body: "Keep.\n", taskStatus: "taken", takenBy: "herdr:x", tags: ["ready", "job-running"] });
    expect(set.task.lane).toMatchObject({ branch: "feat", head: "abc" });
    const review = await vault.setLane({ id: "t1", lane: { review: { verdict: "approve", sha: "abc" } }, state: "review" });
    expect(review.task.lane).toMatchObject({ branch: "feat", review: { verdict: "approve", sha: "abc" } });
    // Other writes keep the lane: an upsert, a completion.
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Keep. More." });
    await vault.completeTask({ id: "t1", outcome: "landed abc" });
    expect(vault.getConcept("t1").concept?.lane?.branch).toBe("feat");
    const cleared = await vault.clearLane({ id: "t1" });
    expect(cleared.task.lane).toBeUndefined();
    expect(cleared.task.tags).toEqual(["ready"]);
    const lanes = vault.taskFeed({ since: c }).events.filter((e) => e.kind === "lane");
    expect(lanes.map((e) => e.lane?.branch ?? null)).toEqual(["feat", "feat", null]);
    expect(() => vault.setLane({ id: "ghost" })).toThrow(/unknown task/);
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature", relations: { related_to: ["t1"] } });
    expect(() => vault.setLane({ id: "f1" })).toThrow(/not a task/);
  });
});

describe("VaultDO writes never overwrite what landed during their await", () => {
  it("a claim taken while an upsert hashes survives the upsert (no silent un-claim)", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "a", type: "task", taskStatus: "open" });
    const edit = vault.upsertConcept({ id: "t1", title: "T1", body: "b" }); // awaits its hash
    const taking = vault.takeTask({ id: "t1", takenBy: "w1" }); // writes before its first await
    await Promise.all([edit, taking]);
    expect(vault.getConcept("t1").concept).toMatchObject({ taskStatus: "taken", takenBy: "w1", body: "b\n" });
    // The history agrees: one take, no release.
    expect(vault.taskEvents("t1").map((e) => e.kind)).toEqual(["created", "taken"]);
    await expect(vault.takeTask({ id: "t1", takenBy: "w2" })).rejects.toThrow(/already taken/);
  });

  it("a lane written while an upsert hashes is kept", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "a", type: "task", tags: ["ready"] });
    const edit = vault.upsertConcept({ id: "t1", title: "T1", body: "b" });
    vault.setLane({ id: "t1", lane: { branch: "x" }, state: "running" });
    await edit;
    expect(vault.getConcept("t1").concept).toMatchObject({
      body: "b\n",
      tags: ["ready", "job-running"],
      lane: expect.objectContaining({ branch: "x" }),
    });
  });

  it("complete_task re-reads after hashing: a lane written meanwhile is kept and the task still completes", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Do it.", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "w" });
    const completing = vault.completeTask({ id: "t1", outcome: "landed abc" });
    vault.setLane({ id: "t1", lane: { head: "abc" }, state: "review" });
    const done = await completing;
    expect(done.task).toMatchObject({ taskStatus: "done", tags: ["job-review"], lane: expect.objectContaining({ head: "abc" }) });
    expect(vault.getConcept("t1").concept?.body).toContain("## Outcome\n\nlanded abc");
  });
});

describe("VaultDO completeTask re-checks the row at commit", () => {
  it("a type change that lands while completing is refused, never completed as a feature", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "Do it.", type: "task" });
    const completing = vault.completeTask({ id: "t1", outcome: "landed" });
    // A write in the same millisecond that changes only the type (title, body
    // and updated_at all equal) while completeTask hashes.
    fake.db.prepare(`UPDATE concept SET type = 'feature' WHERE id = 't1'`).run();
    await expect(completing).rejects.toThrow(/not a task/);
    expect(vault.getConcept("t1").concept).toMatchObject({ type: "feature" });
    expect(vault.getConcept("t1").concept?.taskStatus).not.toBe("done");
  });
});

describe("VaultDO embedding guard", () => {
  it("an embedding that returns after a newer write is not stored over it", async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => (releaseFirst = r));
    const env = {
      AI: {
        async run(_model: string, input: { text: string[] }) {
          if (input.text[0]!.includes("first edit")) await firstHeld;
          return { data: [[input.text[0]!.length, 1, 0, 0]] };
        },
      },
    };
    const fake = fakeState();
    const vault = new VaultDO(fake.state as never, env);
    await fake.ready();
    const first = vault.upsertConcept({ id: "a", title: "A", body: "first edit" });
    await new Promise((r) => setTimeout(r, 20)); // the first write lands; its embed is held
    await vault.upsertConcept({ id: "a", title: "A", body: "second edit" });
    releaseFirst();
    await first;
    const row = fake.db
      .prepare("SELECT e.hash AS eh, c.hash AS ch FROM embedding e JOIN concept c ON c.id = e.concept_id WHERE e.concept_id = 'a'")
      .get() as { eh: string; ch: string };
    expect(row.eh).toBe(row.ch);
    // "a" gets a second link, so deleting "b" below leaves it linked (orphan guard).
    await vault.upsertConcept({ id: "anchor", title: "Anchor", body: "x", relations: { related_to: ["a"] } });
    // And a held embed for a concept deleted meanwhile doesn't recreate its row.
    let releaseGone!: () => void;
    const goneHeld = new Promise<void>((r) => (releaseGone = r));
    env.AI.run = async (_m: string, input: { text: string[] }) => {
      await goneHeld;
      return { data: [[input.text[0]!.length, 1, 0, 0]] };
    };
    // Linked to "a" so it isn't an orphan, and "a" keeps another link once
    // "b" is deleted (SPEC.md "Orphan guard").
    const gone = vault.upsertConcept({ id: "b", title: "B", body: "soon gone", relations: { related_to: ["a"] } });
    await new Promise((r) => setTimeout(r, 20));
    vault.deleteConcept("b");
    releaseGone();
    await gone.catch(() => {});
    expect(fake.db.prepare("SELECT COUNT(*) AS n FROM embedding WHERE concept_id = 'b'").get()).toEqual({ n: 0 });
  });
});

describe("VaultDO writes are one transaction with their history", () => {
  it("a failed history insert rolls the lane change back; a retry publishes the event", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    vault.setLane({ id: "t1", lane: { branch: "b" }, state: "running" });
    const c = vault.taskFeed({ since: "now" }).cursor;
    fake.db.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON task_event BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => vault.clearLane({ id: "t1" })).toThrow(/disk full/);
    // Nothing landed: the lane and its tag are still there.
    expect(vault.getConcept("t1").concept).toMatchObject({ tags: ["job-running"], lane: expect.objectContaining({ branch: "b" }) });
    fake.db.exec(`DROP TRIGGER fail_history`);
    vault.clearLane({ id: "t1" });
    expect(kinds(vault.taskFeed({ since: c }))).toEqual(["t1:scope_removed", "t1:lane"]);
    // A take is atomic the same way.
    fake.db.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON task_event BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(vault.takeTask({ id: "t1", takenBy: "w" })).rejects.toThrow(/disk full/);
    expect(vault.getConcept("t1").concept?.taskStatus ?? "open").toBe("open");
    fake.db.exec(`DROP TRIGGER fail_history`);
  });

  it("history reconstructed from a pre-log task isn't delivered as new work", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "old", title: "Old", body: "", type: "task", taskStatus: "done", doneAt: "2026-01-01T00:00:00.000Z" });
    fake.db.exec(`DELETE FROM task_event`); // a task from before the history table
    // A later event, so the head isn't an emptied (pruned-looking) table.
    await vault.upsertConcept({ id: "other", title: "Other", body: "", type: "task", relations: { related_to: ["old"] } });
    const c = vault.taskFeed({ since: "now" }).cursor;
    vault.reopenTask({ id: "old" });
    expect(kinds(vault.taskFeed({ since: c }))).toEqual(["old:reopened", "old:transition"]);
    // Burndown still sees the reconstructed past.
    expect(vault.taskEvents("old").map((e) => e.kind)).toContain("done");
  });

  it("clearing a lane or deleting its task drops machine, worktree and terminal from its lane history", async () => {
    const { vault } = await freshVault();
    // Orphan guard: both tasks hang off a domain, so deleting t2 leaves nothing edgeless.
    await vault.upsertConcept({ id: "dom", title: "Dom", body: "", type: "domain" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { part_of: ["dom"] } });
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", type: "task", relations: { part_of: ["dom"] } });
    const where = { branch: "b", machine: "james-box", worktree: "/home/james/code/x", terminal: "%3", runner: "herdr" };
    vault.setLane({ id: "t1", lane: where });
    vault.setLane({ id: "t2", lane: where });
    const lanes = (task: string) =>
      vault.taskFeed().events.filter((e) => e.task === task && e.kind === "lane").map((e) => e.lane);
    expect(lanes("t1")[0]).toMatchObject({ machine: "james-box" });
    vault.clearLane({ id: "t1" });
    vault.deleteConcept("t2");
    for (const t of ["t1", "t2"]) {
      for (const lane of lanes(t)) {
        if (!lane) continue;
        expect(lane).not.toHaveProperty("machine");
        expect(lane).not.toHaveProperty("worktree");
        expect(lane).not.toHaveProperty("terminal");
        expect(lane).toMatchObject({ branch: "b", runner: "herdr" });
      }
    }
  });
});

describe("lane details never outlive the task (privacy)", () => {
  const where = { branch: "b", machine: "james-box", worktree: "/home/james/code/x", terminal: "%3", runner: "herdr" };
  const scrubbed = (vault: VaultDO, task: string) => {
    for (const e of vault.taskFeed().events.filter((x) => x.task === task && x.kind === "lane")) {
      if (!e.lane) continue;
      expect(e.lane).not.toHaveProperty("machine");
      expect(e.lane).not.toHaveProperty("worktree");
      expect(e.lane).not.toHaveProperty("terminal");
    }
  };

  it("retyping a task away from `task` drops its lane, publishes a lane clear and scrubs its history", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    vault.setLane({ id: "t1", lane: where });
    const c = vault.taskFeed({ since: "now" }).cursor;
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "story" });
    const now = vault.getConcept("t1").concept!;
    expect(now.type).toBe("story");
    expect(now).not.toHaveProperty("lane");
    expect(vault.taskFeed({ since: c }).events.filter((e) => e.kind === "lane")).toEqual([
      expect.objectContaining({ task: "t1", kind: "lane", lane: null }),
    ]);
    scrubbed(vault, "t1");
  });

  it("deleting scrubs the id's lane history whatever its current type", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    vault.setLane({ id: "t1", lane: where });
    // Retyped outside the upsert path (a hand edit, an old write): lane history still raw.
    fake.db.prepare(`UPDATE concept SET type = 'story' WHERE id = 't1'`).run();
    expect(vault.taskFeed().events.find((e) => e.kind === "lane")?.lane).toMatchObject({ machine: "james-box" });
    vault.deleteConcept("t1");
    scrubbed(vault, "t1");
  });
});

describe("VaultDO lease: the lane heartbeat keeps a claim alive", () => {
  it("a claim past the TTL is reclaimable only when its lane heartbeat is old too", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "herdr:a" });
    const old = "2026-01-01T00:00:00.000Z";
    fake.db.prepare(`UPDATE concept SET taken_at = ? WHERE id = 't1'`).run(old);
    expect(vault.listTasks({}).tasks[0]).toMatchObject({ staleClaim: true });
    // A heartbeat (any set_lane) renews the lease.
    await vault.setLane({ id: "t1", lane: { branch: "a" } });
    expect(vault.listTasks({}).tasks[0]).not.toHaveProperty("staleClaim");
    await expect(vault.takeTask({ id: "t1", takenBy: "other" })).rejects.toThrow(/already taken/);
    await expect(vault.takeTask({ takenBy: "other" })).rejects.toThrow(/no open tasks/);
    // A heartbeat that is old as well: the claim is stale again.
    fake.db
      .prepare(`UPDATE concept SET lane_json = ? WHERE id = 't1'`)
      .run(JSON.stringify({ branch: "a", updatedAt: old }));
    expect(vault.listTasks({}).tasks[0]).toMatchObject({ staleClaim: true });
    expect((await vault.takeTask({ takenBy: "other" })).task).toMatchObject({ id: "t1", takenBy: "other" });
  });
});

describe("VaultDO lease: a claim with no heartbeat", () => {
  it("is stale and reclaimable, the same rule as engine isClaimFresh", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "herdr:a" });
    // A claim nothing dates (an old write, a hand edit): no takenAt, no lane.
    fake.db.prepare(`UPDATE concept SET taken_at = NULL WHERE id = 't1'`).run();
    const listed = vault.listTasks({}).tasks[0];
    expect(listed).toMatchObject({ taskStatus: "taken", staleClaim: true });
    expect(isClaimFresh(listed.takenAt, listed.lane, Date.now())).toBe(false);
    // A lane heartbeat dates it again.
    await vault.setLane({ id: "t1", lane: { branch: "a" } });
    expect(vault.listTasks({}).tasks[0]).not.toHaveProperty("staleClaim");
    // Clearing the lane keeps that heartbeat; with nothing to date it the claim is stale again.
    await vault.clearLane({ id: "t1" });
    await expect(vault.takeTask({ takenBy: "other" })).rejects.toThrow(/no open tasks/);
    fake.db.prepare(`UPDATE concept SET lane_json = NULL WHERE id = 't1'`).run();
    expect((await vault.takeTask({ takenBy: "other" })).task).toMatchObject({ id: "t1", takenBy: "other" });
  });
});

describe("VaultDO schema v12 migration", () => {
  it("adds concept.lane_json and task_event.data to a v11 vault, keeping its rows", async () => {
    const fake = fakeState();
    const old = new VaultDO(fake.state as never, {});
    await fake.ready();
    await old.upsertConcept({ id: "t", title: "T", body: "", type: "task" });
    fake.db.exec(`ALTER TABLE task_event DROP COLUMN data`);
    fake.db.exec(`ALTER TABLE concept DROP COLUMN lane_json`);
    fake.db.prepare(`UPDATE meta SET value = '11' WHERE key = 'schema_version'`).run();

    const vault = new VaultDO(fake.state as never, {});
    await fake.ready();
    const cols = (t: string) => (fake.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols("task_event")).toContain("data");
    expect(cols("concept")).toContain("lane_json");
    expect(fake.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get()).toEqual({ value: "17" });
    expect(kinds(vault.taskFeed())).toEqual(["t:created"]);
    await vault.setLane({ id: "t", lane: { branch: "b" } });
    expect(vault.getConcept("t").concept?.lane?.branch).toBe("b");
  });
});
