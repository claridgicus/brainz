/**
 * Task claims and the feed under retries, reclaims and re-wiring, through the
 * REAL VaultDO class over better-sqlite3: support mail against a concurrent
 * completion, a parked ticket's state on a reclaim, take_task retries,
 * clear_lane's heartbeat, decisions gained by a move, a replaced workflow's
 * transitions, and more new decisions than the cap.
 */
import { taskFeedResultSchema } from "@brainz/contracts";
import { describe, expect, it, vi } from "vitest";
import { fakeD1 } from "./fake-d1.testutil";
import { handleInbound, type InboundEmail, type SupportVault } from "./support-email";
import { rawEmail } from "./support-fixtures.testutil";
import { supportReply } from "./support-reply";
import { vaultClient, type VaultClient } from "./vault-client";
import type { VaultDO } from "./vault-do";
import { freshVault, namespaceOf, TICKETS } from "./vault-do-fixtures.testutil";

const PASS = "spf=pass; dkim=pass header.d=example.com; dmarc=pass header.from=example.com";
const at = (min: number) => new Date(Date.UTC(2026, 9, 29, 10, min));
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

type Fake = Awaited<ReturnType<typeof freshVault>>["fake"];
const setTakenAt = (fake: Fake, id: string, iso: string) =>
  fake.db.prepare(`UPDATE concept SET taken_at = ? WHERE id = ?`).run(iso, id);
const taskOf = (vault: VaultDO, id: string) => vault.listTasks({ includeDone: true }).tasks.find((t) => t.id === id)!;
const moves = (vault: VaultDO, since: string) =>
  vault
    .taskFeed({ since })
    .events.filter((e) => e.kind === "transition")
    .map((e) => `${e.task}:${e.from}>${e.to}`);

function inbound(raw: string): InboundEmail {
  return {
    from: "ada@example.com",
    to: "support@brownmatter.ai",
    raw: new Response(raw).body as ReadableStream<Uint8Array>,
    rawSize: raw.length,
    setReject: () => {},
    forward: async () => ({}),
  };
}

const followUp = (n: number) =>
  rawEmail({
    auth: PASS,
    subject: "Re: How do I connect Claude Code?",
    messageId: `m${n}@example.com`,
    inReplyTo: "m1@example.com",
    body: `Follow-up number ${n}.`,
  });

describe("support mail against concurrent task writes", () => {
  async function thread() {
    const { vault } = await freshVault();
    const client = vaultClient(namespaceOf(vault), "support");
    const d1 = fakeD1();
    const env = { DB: d1, SUPPORT_VAULT_ID: "support" };
    const first = await handleInbound(inbound(rawEmail({ auth: PASS })), env, client, at(0));
    return { vault, client, env, id: first.taskId! };
  }
  /** The client with `write` run once, right after the first read or right before the first write. */
  function racing(client: VaultClient, write: () => Promise<unknown>): VaultClient {
    let fired = false;
    const once = async () => {
      if (fired) return;
      fired = true;
      await write();
    };
    return new Proxy(client, {
      get(target, key: keyof VaultClient) {
        const fn = target[key] as (...a: unknown[]) => Promise<unknown>;
        if (key === "getConcept") {
          return async (...a: unknown[]) => {
            const out = await fn(...a);
            await once();
            return out;
          };
        }
        return async (...a: unknown[]) => {
          await once();
          return fn(...a);
        };
      },
    });
  }

  it("a message landing beside complete_task keeps the Outcome and reopens the ticket", async () => {
    const { vault, client, env, id } = await thread();
    await vault.takeTask({ id, takenBy: "triage" });
    const raced = racing(client, () => vault.completeTask({ id, outcome: "fixed" }));
    await handleInbound(inbound(followUp(2)), env, raced as SupportVault, at(5));
    const task = vault.getConcept(id).concept!;
    expect(task.body).toContain("## Outcome\n\nfixed");
    expect(task.body).toContain("Follow-up number 2.");
    expect(task.taskStatus).toBe("open");
  });

  it("two messages handled at once both land", async () => {
    const { vault, client, env, id } = await thread();
    await Promise.all([2, 3].map((n) => handleInbound(inbound(followUp(n)), env, client, at(5))));
    const { body } = vault.getConcept(id).concept!;
    expect(body).toContain("Follow-up number 2.");
    expect(body).toContain("Follow-up number 3.");
  });

  it("a message does not release a claim taken after someone else reopened the ticket", async () => {
    const { vault, client, env, id } = await thread();
    await vault.completeTask({ id, outcome: "fixed" });
    const raced = racing(client, async () => {
      vault.reopenTask({ id });
      await vault.takeTask({ id, takenBy: "triage" });
    });
    await handleInbound(inbound(followUp(2)), env, raced as SupportVault, at(5));
    expect(vault.getConcept(id).concept).toMatchObject({ taskStatus: "taken", takenBy: "triage" });
  });

  it.each(["send", "draft"] as const)("a %s keeps a message and a lane tag written meanwhile", async (mode) => {
    const { vault, client, env, id } = await thread();
    const raced = racing(client, async () => {
      await handleInbound(inbound(followUp(2)), env, client, at(3));
      vault.setLane({ id, state: "running" });
    });
    const actor = { via: "session" as const, label: "james" };
    await supportReply(env, raced, actor, { taskId: id, text: "Try the docs.", mode }, async () => true, at(4));
    const task = vault.getConcept(id).concept!;
    expect(task.body).toContain("Follow-up number 2.");
    expect(task.body).toContain("Try the docs.");
    expect(task.tags).toContain("job-running");
    expect(task.tags.includes("draft")).toBe(mode === "draft");
  });
});

describe("a reply that was sent", () => {
  it("succeeds even when logging it on the task fails, so no retry sends it twice", async () => {
    const { vault } = await freshVault();
    const client = vaultClient(namespaceOf(vault), "support");
    const env = { DB: fakeD1(), SUPPORT_VAULT_ID: "support" };
    const first = await handleInbound(inbound(rawEmail({ auth: PASS })), env, client, at(0));
    const broken: VaultClient = { ...client, appendTaskSection: () => Promise.reject(new Error("kept changing")) };
    const prepare = env.DB.prepare.bind(env.DB);
    const flaky = {
      ...env,
      DB: { prepare: (q: string) => (/'sent'/.test(q) && !/count/.test(q) ? { bind: () => ({ run: () => Promise.reject(new Error("D1")) }) } : prepare(q)) },
    } as unknown as typeof env;
    const actor = { via: "session" as const, label: "james" };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const sent = await supportReply(flaky, broken, actor, { taskId: first.taskId!, text: "Hi.", mode: "send" }, async () => true, at(4));
    expect(sent).toMatchObject({ mode: "send", delivered: true });
    expect(logged).toHaveBeenCalledTimes(2); // the row and the task; there is no draft to settle
    logged.mockRestore();
  });
});

describe("appending to a task", () => {
  it("lands a burst of appends and keeps the type of a retyped ticket", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "b", type: "task" });
    await Promise.all(Array.from({ length: 20 }, (_, n) => vault.appendTaskSection({ id: "t1", section: `part-${n}.` })));
    const { body } = vault.getConcept("t1").concept!;
    for (let n = 0; n < 20; n++) expect(body).toContain(`part-${n}.`);
    await vault.upsertConcept({ id: "t1", title: "T1", body, type: "feature" });
    await vault.appendTaskSection({ id: "t1", section: "more", reopenIfDone: true });
    expect(vault.getConcept("t1").concept).toMatchObject({ type: "feature" });
    expect(vault.getConcept("t1").concept!.body).toContain("more");
  });
});

describe("reclaiming a ticket parked in a taken state", () => {
  it("keeps the workflow state and records no transition the workflow forbids", async () => {
    const { vault, fake } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "triaged" });
    vault.transitionTask({ id: "t", to: "in_progress", by: "Dana" });
    vault.transitionTask({ id: "t", to: "needs_merchant", by: "Dana" });
    setTakenAt(fake, "t", minutesAgo(31));
    const head = vault.taskFeed({ since: "now" }).cursor;
    const { task } = await vault.takeTask({ takenBy: "agent" });
    expect(task).toMatchObject({ id: "t", takenBy: "agent", state: "needs_merchant" });
    expect(moves(vault, head)).toEqual([]);
    expect(vault.taskFeed({ since: head }).events.map((e) => e.kind)).toContain("taken");
  });
});

describe("take_task retried with a requestId", () => {
  async function pile() {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.upsertConcept({ id: "t2", title: "T2", body: "", type: "task", relations: { related_to: ["t1"] } });
    fake.db.prepare(`UPDATE concept SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 't1'`).run();
    return { vault, fake };
  }

  it("answers with the task the first call claimed, once in the history", async () => {
    const { vault } = await pile();
    const first = await vault.takeTask({ takenBy: "A", requestId: "r1", actor: "key:1" });
    const again = await vault.takeTask({ takenBy: "A", requestId: "r1", actor: "key:1" });
    expect(again.task).toMatchObject({ id: "t1", takenBy: "A", takenAt: first.task.takenAt });
    expect(again.context.markdown).toContain("T1");
    expect(vault.listTasks({ taskStatus: "taken" }).tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(vault.taskEvents().filter((e) => e.kind === "taken")).toHaveLength(1);
    // Naming the task is the same request.
    expect((await vault.takeTask({ id: "t1", requestId: "r1", actor: "key:1" })).task.id).toBe("t1");
  });

  it("is scoped to the caller, and a call without one still claims the next task", async () => {
    const { vault } = await pile();
    await vault.takeTask({ requestId: "r1", actor: "key:1" });
    expect((await vault.takeTask({ requestId: "r1", actor: "key:2" })).task.id).toBe("t2");
    await expect(vault.takeTask({ takenBy: "A" })).rejects.toThrow(/no open tasks/);
  });

  it("refuses when that claim has ended or the request named another task", async () => {
    const { vault } = await pile();
    await vault.takeTask({ requestId: "r1" });
    await expect(vault.takeTask({ id: "t2", requestId: "r1" })).rejects.toThrow(/already claimed "t1"/);
    await vault.completeTask({ id: "t1", outcome: "done" });
    await expect(vault.takeTask({ requestId: "r1" })).rejects.toThrow(/no longer held/);
    expect(taskOf(vault, "t2")).toMatchObject({ state: "open" });
  });

  /** Move the claim r1 made on t1 into the past. */
  const age = (fake: Fake, by: string, iso: string) => {
    setTakenAt(fake, "t1", iso);
    fake.db.prepare(`UPDATE task_claim_request SET taken_at = ?, claims = ?`).run(iso, JSON.stringify([{ at: iso, by }]));
  };

  it("renews its own claim when that has gone stale, with the decisions the first call flagged", async () => {
    const { vault, fake } = await pile();
    vault.ackDecisions({ id: "t1" });
    await new Promise((r) => setTimeout(r, 5));
    await vault.upsertConcept({ id: "d", title: "D", body: "", type: "decision", relations: { governs: ["t1"] } });
    expect((await vault.takeTask({ takenBy: "A", requestId: "r1" })).decisionsSince).toEqual(["d"]);
    const old = minutesAgo(45);
    age(fake, "A", old);
    const again = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    expect(again.task.id).toBe("t1");
    expect(again.task.takenAt! > old).toBe(true);
    expect(again.decisionsSince).toEqual(["d"]);
  });

  it("refuses once the task names another holder, though the claim time is the same", async () => {
    const { vault } = await pile();
    await vault.takeTask({ takenBy: "A", requestId: "r1" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", takenBy: "B" });
    await expect(vault.takeTask({ takenBy: "A", requestId: "r1" })).rejects.toThrow(/no longer held/);
  });

  it("tells two callers' claims in one millisecond apart", async () => {
    const { vault } = await pile();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await vault.takeTask({ id: "t1", requestId: "r1", actor: "key:1" });
      vault.reopenTask({ id: "t1" });
      await vault.takeTask({ id: "t1", requestId: "r1", actor: "key:2" });
      await expect(vault.takeTask({ requestId: "r1", actor: "key:1" })).rejects.toThrow(/no longer held/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never reads as held once released, even retaken under the same label in the same millisecond", async () => {
    const { vault } = await pile();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await vault.takeTask({ id: "t1", takenBy: "runner", requestId: "r1", actor: "key:1" });
      vault.reopenTask({ id: "t1" });
      vault.transitionTask({ id: "t1", to: "taken", by: "runner", actor: "key:2" });
      expect(taskOf(vault, "t1")).toMatchObject({ takenBy: "runner", takenAt: first.task.takenAt });
      await expect(vault.takeTask({ takenBy: "runner", requestId: "r1", actor: "key:1" })).rejects.toThrow(/no longer held/);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["released", { taskStatus: "open" as const }],
    ["passed on", { takenBy: "B" }],
  ])("nor once %s and written back with the same holder and time", async (_how, change) => {
    const { vault } = await pile();
    const { task } = await vault.takeTask({ takenBy: "A", requestId: "r1" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", ...change });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", taskStatus: "taken", takenBy: "A", takenAt: task.takenAt });
    expect(taskOf(vault, "t1")).toMatchObject({ takenBy: "A", takenAt: task.takenAt });
    await expect(vault.takeTask({ takenBy: "A", requestId: "r1" })).rejects.toThrow(/no longer held/);
  });

  it("forgets the id after a day", async () => {
    const { vault, fake } = await pile();
    await vault.takeTask({ requestId: "r1" });
    age(fake, "an agent", minutesAgo(25 * 60));
    await vault.completeTask({ id: "t1", outcome: "done" });
    expect((await vault.takeTask({ requestId: "r1" })).task.id).toBe("t2");
  });
});

describe("a task whose stored lane is mangled", () => {
  it("can still be released", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "A" });
    fake.db.prepare(`UPDATE concept SET lane_json = '{' WHERE id = 't1'`).run();
    vault.reopenTask({ id: "t1" });
    expect(taskOf(vault, "t1")).toMatchObject({ state: "open" });
  });
});

describe("clear_lane on a taken task", () => {
  it("keeps the heartbeat, so the holder's lease survives", async () => {
    const { vault, fake } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "A" });
    setTakenAt(fake, "t1", minutesAgo(40));
    const set = vault.setLane({ id: "t1", lane: { branch: "feat", machine: "box" }, state: "running" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    const cleared = vault.clearLane({ id: "t1" });
    expect(cleared.task.lane).toEqual({ updatedAt: set.task.lane!.updatedAt });
    expect(cleared.task.tags).toEqual([]);
    expect(taskOf(vault, "t1")).not.toHaveProperty("staleClaim");
    await expect(vault.takeTask({ id: "t1", takenBy: "other" })).rejects.toThrow(/already taken/);
    // The feed still reads it as a cleared lane, and the history keeps no host.
    const lanes = vault.taskFeed({ since: head }).events.filter((e) => e.kind === "lane");
    expect(lanes.map((e) => e.lane)).toEqual([null]);
    expect(JSON.stringify(vault.taskFeed({}).events)).not.toContain("box");
    // The heartbeat goes with the claim: nothing of the lane is left once released.
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", taskStatus: "open" });
    expect(taskOf(vault, "t1")).not.toHaveProperty("lane");
    expect(vault.taskFeed({ since: head }).events.filter((e) => e.kind === "lane")).toHaveLength(1);
    // Nor does it come back with a later claim that has no time of its own.
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", taskStatus: "taken" });
    expect(taskOf(vault, "t1")).not.toHaveProperty("lane");
    expect((await vault.takeTask({ id: "t1", takenBy: "B" })).task.takenBy).toBe("B");
  });

  it.each([false, true])("tells the feed once when the lane held only a state (completed first: %s)", async (completed) => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task" });
    await vault.takeTask({ id: "t1", takenBy: "A" });
    vault.setLane({ id: "t1", state: "running" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    if (completed) await vault.completeTask({ id: "t1", outcome: "done" });
    vault.clearLane({ id: "t1" });
    vault.clearLane({ id: "t1" });
    const lanes = vault.taskFeed({ since: head }).events.filter((e) => e.kind === "lane");
    expect(lanes.map((e) => e.lane)).toEqual([null]);
  });
});

describe("a task moved under a scope that already has decisions", () => {
  async function seeded() {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "d1", title: "D1", body: "", type: "decision", relations: { governs: ["e1"] } });
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", type: "feature", relations: { related_to: ["e1"] } });
    for (const id of ["t1", "t2", "t3"]) {
      await vault.upsertConcept({ id, title: id, body: "", type: "task", relations: { part_of: ["f1"] } });
    }
    await vault.takeTask({ id: "t1", takenBy: "A" });
    await vault.completeTask({ id: "t3", outcome: "done" });
    await new Promise((r) => setTimeout(r, 5));
    const head = vault.taskFeed({ since: "now" }).cursor;
    const decisions = () => {
      const feed = vault.taskFeed({ since: head });
      expect(taskFeedResultSchema.safeParse(feed).success).toBe(true);
      return feed.events.filter((e) => e.kind === "decision").map((e) => `${e.task}:${e.concept}:${e.change}:${e.via}`);
    };
    return { vault, decisions };
  }

  it("its feature joining the epic delivers the epic's decisions to every live task", async () => {
    const { vault, decisions } = await seeded();
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", relations: { part_of: ["e1"], related_to: ["e1"] } });
    expect(decisions()).toEqual(["t1:d1:linked:e1", "t2:d1:linked:e1"]);
    expect(vault.taskDecisions({ id: "t1" }).decisionsSince).toEqual(["d1"]);
    // A write that changes no membership delivers nothing again.
    await vault.upsertConcept({ id: "f1", title: "F1 renamed", body: "" });
    expect(decisions()).toHaveLength(2);
  });

  it("a pending decision request there is not delivered, the answered one is", async () => {
    const { vault, decisions } = await seeded();
    const ask = (question: string) =>
      vault.askDecision({ question, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], blocks: [], governs: ["e1"], askedBy: "A" });
    await ask("Still open?");
    const { decision } = await ask("Which queue?");
    await vault.answerDecision({ id: decision.id, option: "yes", by: "Jo" });
    await vault.upsertConcept({ id: "f1", title: "F1", body: "", relations: { part_of: ["e1"], related_to: ["e1"] } });
    const got = decisions().filter((e) => e.startsWith("t1:"));
    expect(got.sort()).toEqual([`t1:${decision.id}:linked:e1`, "t1:d1:linked:e1"].sort());
  });

  it("so does a membership swap or a link on the task itself, once", async () => {
    const { vault, decisions } = await seeded();
    vault.setMembership({ id: "t1", type: "epic", target: "e1" });
    await vault.link({ from: "t1", to: "e1", relation: "realizes" });
    expect(decisions()).toEqual(["t1:d1:linked:e1"]);
    expect(vault.taskDecisions({ id: "t1" }).decisionsSince).toEqual(["d1"]);
  });
});

describe("replacing the workflow", () => {
  it("records a transition for every task whose effective state changes", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    await vault.upsertConcept({ id: "t", title: "T", body: "b", type: "task", state: "triaged" });
    await vault.upsertConcept({ id: "u", title: "U", body: "b", type: "task", relations: { related_to: ["t"] } });
    vault.transitionTask({ id: "t", to: "in_progress" });
    vault.transitionTask({ id: "t", to: "needs_merchant" });
    const head = vault.taskFeed({ since: "now" }).cursor;
    const without = { states: TICKETS.states.filter((s) => s.id !== "needs_merchant") };
    vault.configureTaskWorkflow(without, { actor: "user:7" });
    expect(moves(vault, head)).toEqual(["t:needs_merchant>in_progress"]);
    expect(vault.taskFeed({ since: head }).events[0]).toMatchObject({ actor: "user:7" });
    vault.transitionTask({ id: "t", to: "done" });
    // Same workflow again: nothing moves. Back to the default: both do.
    vault.configureTaskWorkflow(without);
    vault.configureTaskWorkflow(null);
    expect(moves(vault, head)).toEqual(["t:needs_merchant>in_progress", "t:in_progress>done", "u:new>open"]);
  });

  it("a refused config moves nothing", async () => {
    const { vault } = await freshVault();
    vault.configureTaskWorkflow(TICKETS);
    const head = vault.taskFeed({ since: "now" }).cursor;
    expect(() => vault.configureTaskWorkflow({ states: [] })).toThrow();
    expect(vault.taskWorkflow().states).toHaveLength(TICKETS.states.length);
    expect(vault.taskFeed({ since: head }).events).toEqual([]);
  });
});

describe("more new decisions than the cap", () => {
  it("lists every one of them, so ack_decisions only marks read what was shown", async () => {
    const { vault } = await freshVault();
    await vault.upsertConcept({ id: "e1", title: "E1", body: "", type: "epic" });
    await vault.upsertConcept({ id: "t1", title: "T1", body: "", type: "task", relations: { part_of: ["e1"] } });
    await vault.takeTask({ id: "t1" });
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 35; i++) {
      await vault.upsertConcept({ id: `d${i}`, title: `D${i}`, body: "", type: "decision", relations: { governs: ["e1"] } });
    }
    const read = vault.taskDecisions({ id: "t1" });
    expect(read.decisionsSince).toHaveLength(35);
    const listed = read.decisions.map((d) => d.id);
    expect(new Set(listed)).toEqual(new Set(read.decisionsSince));
    await new Promise((r) => setTimeout(r, 5));
    for (const id of vault.ackDecisions({ id: "t1" }).acked) expect(listed).toContain(id);
    expect(vault.taskDecisions({ id: "t1" }).decisions).toHaveLength(30);
  });
});
