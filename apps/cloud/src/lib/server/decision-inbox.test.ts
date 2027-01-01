/** The decision inbox over the real VaultDO and the migrated D1 (SPEC-CLOUD.md "Decision inbox"). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countInbox, loadInbox, setLater } from "./decision-inbox";
import { VAULT_ID_HEADER } from "./do-helpers";
import { fakeD1 } from "./fake-d1.testutil";
import {
  deletePushDevice,
  isPushEndpoint,
  listPushDevices,
  MAX_PUSH_DEVICES,
  pushMessages,
  savePushDevice,
  sendDecisionPush,
  type InboxDb,
} from "./push";
import { freshVault } from "./vault-do-fixtures.testutil";

const KEYS = {
  VAPID_PUBLIC_KEY: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  VAPID_PRIVATE_KEY: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
};
const SUB_KEYS = {
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

let d1: ReturnType<typeof fakeD1>;
let db: InboxDb;
let vaults: Record<string, Awaited<ReturnType<typeof freshVault>>>;

const call = async (vaultId: string, method: string, args: unknown = {}) => {
  const res = await vaults[vaultId]!.vault.fetch(
    new Request(`https://vault-do/${method}`, { method: "POST", headers: { [VAULT_ID_HEADER]: vaultId }, body: JSON.stringify(args) }),
  );
  return { status: res.status, json: (await res.json()) as any };
};
const client = (vaultId: string) => ({ inboxDecisions: async (hidden: string[]) => (await call(vaultId, "inboxDecisions", { hidden })).json });
const ask = async (vaultId: string, question: string, extra = {}) =>
  (await call(vaultId, "askDecision", { question, askedBy: "lane", governs: ["root"], ...extra })).json.decision;
const inbox = (user: string, now = new Date()) => loadInbox(db, client, user, now);
const indexed = () => d1.db.prepare(`SELECT vault_id, decision_id FROM pending_decision ORDER BY 1, 2`).all();

const addUser = (id: string) =>
  d1.db.prepare(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0)`).run(id, id, `${id}@example.com`);
const addMember = (vaultId: string, userId: string, role: string) =>
  d1.db.prepare(`INSERT INTO vault_member (id, vault_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 0)`).run(`${vaultId}-${userId}`, vaultId, userId, role);

beforeEach(async () => {
  d1 = fakeD1();
  db = d1 as unknown as InboxDb;
  vaults = {};
  for (const u of ["james", "ed", "vi", "stranger"]) addUser(u);
  for (const [id, slug] of [["a", "alpha"], ["b", "beta"]] as const) {
    d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES (?, 'james', ?, ?, 0)`).run(id, slug, slug);
    addMember(id, "james", "owner");
    vaults[id] = await freshVault({ DB: d1 });
    await call(id, "upsertConcept", { id: "root", title: "Root", type: "domain", body: "" });
  }
  addMember("a", "ed", "editor");
  addMember("a", "vi", "viewer");
});
afterEach(() => vi.unstubAllGlobals());

describe("the inbox", () => {
  it("lists pending requests of every vault the user owns or edits, oldest first; viewers and strangers get none", async () => {
    const one = await ask("a", "First?");
    await new Promise((r) => setTimeout(r, 5));
    const two = await ask("b", "Second?");
    const james = await inbox("james");
    expect(james.items.map((i) => [i.vaultId, i.decision.id])).toEqual([["a", one.id], ["b", two.id]]);
    expect(james.vaults.map((v) => v.ref).sort()).toEqual(["alpha", "beta"]);
    expect((await inbox("ed")).items.map((i) => i.vaultId)).toEqual(["a"]);
    for (const u of ["vi", "stranger"]) {
      expect(await inbox(u)).toMatchObject({ vaults: [], items: [] });
      expect(await countInbox(db, u, new Date())).toBe(0);
    }
    expect(await countInbox(db, "james", new Date())).toBe(2);
  });

  it("drops a request once it is answered or deleted, and leaves archived vaults out", async () => {
    const one = await ask("a", "First?");
    const two = await ask("a", "Second?");
    await ask("b", "Third?");
    await call("a", "answerDecision", { id: one.id, text: "Yes" });
    await call("a", "deleteConcept", { id: two.id });
    expect((await inbox("james")).items.map((i) => i.vaultId)).toEqual(["b"]);
    expect(indexed()).toHaveLength(1);
    d1.db.prepare(`UPDATE vault SET archived_at = 1 WHERE id = 'b'`).run();
    expect(await inbox("james")).toMatchObject({ items: [] });
    expect(await countInbox(db, "james", new Date())).toBe(0);
  });

  it("names a vault it could not read and still lists the others", async () => {
    await ask("a", "First?");
    await ask("b", "Second?");
    const broken = (id: string) => (id === "a" ? { inboxDecisions: async () => Promise.reject(new Error("down")) } : client(id));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    const got = await loadInbox(db, broken, "james", new Date());
    expect(got.unavailable).toEqual(["a"]);
    expect(got.items.map((i) => i.vaultId)).toEqual(["b"]);
  });

  it("links by id when two of the user's vaults share a slug", async () => {
    d1.db.prepare(`INSERT INTO vault (id, owner_id, slug, name, created_at) VALUES ('c', 'ed', 'alpha', 'Other', 0)`).run();
    addMember("c", "james", "viewer");
    expect((await inbox("james")).vaults.map((v) => v.ref).sort()).toEqual(["a", "beta"]);
  });

  it("repairs the index on the vault's next call of any kind after a failed D1 write, without failing the ask", async () => {
    const batch = d1.batch;
    d1.batch = async () => Promise.reject(new Error("D1 down"));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    const one = await ask("a", "First?");
    expect(one.state).toBe("pending");
    expect(indexed()).toEqual([]);
    d1.batch = batch;
    await call("a", "stats");
    expect(indexed()).toEqual([{ vault_id: "a", decision_id: one.id }]);
  });

  it("indexes requests that were pending before the index existed", async () => {
    const one = await ask("a", "First?");
    d1.db.exec(`DELETE FROM pending_decision`);
    vaults.a!.fake.db.prepare(`DELETE FROM meta WHERE key = 'inbox_pending'`).run();
    await call("a", "stats");
    expect(indexed()).toEqual([{ vault_id: "a", decision_id: one.id }]);
  });

  it("shows a request no vault call has indexed yet: one from before the index, and one whose D1 write failed", async () => {
    const one = await ask("a", "First?");
    d1.db.exec(`DELETE FROM pending_decision; DELETE FROM inbox_indexed`);
    vaults.a!.fake.db.prepare(`DELETE FROM meta WHERE key = 'inbox_pending'`).run();
    expect((await inbox("james")).items.map((i) => i.decision.id)).toEqual([one.id]);
    expect(indexed()).toEqual([{ vault_id: "a", decision_id: one.id }]);

    const batch = d1.batch;
    d1.batch = async () => Promise.reject(new Error("D1 down"));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    const two = await ask("b", "Second?");
    d1.batch = batch;
    // What an opening inbox does (the upgrade itself needs workerd).
    await vaults.b!.vault.fetch(new Request("https://vault-do/live", { headers: { [VAULT_ID_HEADER]: "b" } }));
    expect((await inbox("james")).items.map((i) => i.decision.id)).toEqual([one.id, two.id]);
  });

  it("asks only vaults with pending requests once the index knows them", async () => {
    await ask("a", "First?");
    await call("b", "stats");
    const asked: string[] = [];
    await loadInbox(db, (id) => (asked.push(id), client(id)), "james", new Date());
    expect(asked).toEqual(["a"]);
  });

  it("never lets held requests crowd out the one that waits", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 201; i++) ids.push((await ask("a", `Question ${i}?`)).id);
    const waiting = ids.pop()!;
    for (const id of ids) await setLater(db, "james", { vaultId: "a", decisionId: id, until: "release" }, new Date());
    const got = await inbox("james");
    expect(got.items.filter((i) => !i.held).map((i) => i.decision.id)).toEqual([waiting]);
    expect(got.items).toHaveLength(201);
    expect(got.more).toBe(0);
  });

  it("tells open inboxes only that something changed, and only when it did", async () => {
    const socket = { sent: [] as string[], send(m: string) { this.sent.push(m); }, close() {} };
    vaults.a!.fake.sockets.push(socket);
    const one = await ask("a", "First?", { key: "k" });
    await ask("a", "First?", { key: "k" });
    await call("a", "upsertConcept", { id: "root", title: "Root 2", type: "domain", body: "" });
    expect(socket.sent).toEqual(["changed"]);
    await call("a", "answerDecision", { id: one.id, text: "Yes" });
    expect(socket.sent).toEqual(["changed", "changed"]);
  });
});

describe("ask me later", () => {
  const later = (user: string, decisionId: string, until: Date | "release" | null, now = new Date()) =>
    setLater(db, user, { vaultId: "a", decisionId, until: until instanceof Date ? until.toISOString() : until }, now);

  it("hides it from that user's count until the time passes, and changes nothing for the asker or other editors", async () => {
    const one = await ask("a", "First?");
    const now = new Date();
    const until = new Date(now.getTime() + 3_600_000);
    await later("james", one.id, until, now);
    expect(await countInbox(db, "james", now)).toBe(0);
    expect((await inbox("james", now)).items[0]!.laterUntil).toBe(until.toISOString());
    expect(await countInbox(db, "ed", now)).toBe(1);
    expect((await call("a", "getDecision", { id: one.id })).json.decision).toEqual(one);
    const after = new Date(until.getTime() + 1);
    expect(await countInbox(db, "james", after)).toBe(1);
    expect((await inbox("james", after)).items[0]).not.toHaveProperty("laterUntil");
    await later("james", one.id, null, now);
    expect(await countInbox(db, "james", now)).toBe(1);
  });

  it("holds it for that user with no end time until released, and changes nothing for the asker or other editors", async () => {
    const one = await ask("a", "First?");
    const now = new Date();
    const years = new Date(now.getTime() + 3650 * 86_400_000);
    await later("james", one.id, new Date(now.getTime() + 60_000), now);
    await later("james", one.id, "release", now);
    for (const t of [now, years]) {
      expect(await countInbox(db, "james", t)).toBe(0);
      const [mine] = (await inbox("james", t)).items;
      expect(mine).toMatchObject({ held: true });
      expect(mine).not.toHaveProperty("laterUntil");
    }
    expect(await countInbox(db, "ed", now)).toBe(1);
    expect((await inbox("ed", now)).items[0]).not.toHaveProperty("held");
    expect((await call("a", "getDecision", { id: one.id })).json.decision).toEqual(one);
    // Putting off something else sweeps past times, not holds.
    const two = await ask("a", "Second?");
    await later("james", two.id, new Date(years.getTime() + 60_000), years);
    expect(await countInbox(db, "james", years)).toBe(0);
    await later("james", one.id, null, now);
    expect((await inbox("james", now)).items.find((i) => i.decision.id === one.id)).not.toHaveProperty("held");
    await expect(later("vi", one.id, "release")).rejects.toMatchObject({ status: 404 });
    await later("ed", one.id, "release");
    await call("a", "answerDecision", { id: one.id, text: "Yes" });
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM decision_later WHERE decision_id = ?`).get(one.id)).toEqual({ n: 0 });
  });

  it("refuses a past or far time, an unknown request and a viewer; an answer forgets it", async () => {
    const one = await ask("a", "First?");
    const soon = new Date(Date.now() + 60_000);
    await expect(later("james", one.id, new Date(0))).rejects.toMatchObject({ status: 400 });
    await expect(later("james", one.id, new Date(Date.now() + 40 * 86_400_000))).rejects.toMatchObject({ status: 400 });
    await expect(later("james", "ghost", soon)).rejects.toMatchObject({ status: 404 });
    await expect(later("vi", one.id, soon)).rejects.toMatchObject({ status: 404 });
    await later("ed", one.id, soon);
    await call("a", "answerDecision", { id: one.id, text: "Yes" });
    expect(d1.db.prepare(`SELECT COUNT(*) AS n FROM decision_later`).get()).toEqual({ n: 0 });
  });
});

describe("push devices", () => {
  const sub = (n: number | string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: SUB_KEYS, label: `Phone ${n}` });

  it("accepts only known push services over https", () => {
    for (const ok of ["https://fcm.googleapis.com/x", "https://updates.push.services.mozilla.com/x", "https://web.push.apple.com/x", "https://wns2-am3p.notify.windows.com/w"]) {
      expect(isPushEndpoint(ok, {}), ok).toBe(true);
    }
    for (const bad of ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.test/x", "https://evilpush.apple.com/x", "https://fcm.googleapis.com:8443/x", "https://127.0.0.1/x", "nope"]) {
      expect(isPushEndpoint(bad, {}), bad).toBe(false);
    }
  });

  it("saves, lists, moves to the account that turned it on last, caps and deletes only one's own", async () => {
    await expect(savePushDevice(db, {}, "james", sub(1), new Date())).rejects.toMatchObject({ status: 503 });
    await expect(savePushDevice(db, KEYS, "james", { ...sub(1), keys: { p256dh: "AA", auth: "AA" } }, new Date())).rejects.toMatchObject({ status: 400 });
    await savePushDevice(db, KEYS, "james", sub(1), new Date(1));
    await savePushDevice(db, KEYS, "james", sub(1), new Date(2));
    const [mine] = await listPushDevices(db, "james");
    expect(mine).toMatchObject({ label: "Phone 1", createdAt: new Date(1).toISOString() });
    await deletePushDevice(db, "ed", mine!.id);
    expect(await listPushDevices(db, "james")).toHaveLength(1);
    await savePushDevice(db, KEYS, "ed", sub(1), new Date(3));
    expect(await listPushDevices(db, "james")).toEqual([]);
    await deletePushDevice(db, "ed", mine!.id);
    expect(await listPushDevices(db, "ed")).toEqual([]);
    for (let i = 0; i <= MAX_PUSH_DEVICES; i++) await savePushDevice(db, KEYS, "ed", sub(i), new Date(10 + i));
    const labels = (await listPushDevices(db, "ed")).map((d) => d.label);
    expect(labels).toHaveLength(MAX_PUSH_DEVICES);
    expect(labels).not.toContain("Phone 0");
  });

  it("notifies the vault's owners and editors, not viewers, and forgets a gone device", async () => {
    for (const u of ["james", "ed", "vi"]) await savePushDevice(db, KEYS, u, sub(u), new Date());
    const one = await ask("a", "First?", { urgency: "high" });
    const sent: { url: string; headers: Record<string, string> }[] = [];
    const send = (async (url: string, init: { headers: Record<string, string> }) => {
      sent.push({ url, headers: init.headers });
      return new Response(null, { status: url.endsWith("ed") ? 410 : 201 });
    }) as unknown as typeof fetch;
    await sendDecisionPush(db, KEYS, "a", [one], { fetch: send });
    expect(sent.map((s) => s.url.split("/").pop()).sort()).toEqual(["ed", "james"]);
    expect(sent[0]!.headers).toMatchObject({ "content-encoding": "aes128gcm", urgency: "high" });
    expect(await listPushDevices(db, "ed")).toEqual([]);
    expect(await listPushDevices(db, "james")).toHaveLength(1);
  });

  it("the VaultDO sends for a new ask once, not for a repeat or an answer", async () => {
    vaults.a = await freshVault({ DB: d1, ...KEYS });
    await call("a", "upsertConcept", { id: "root", title: "Root", type: "domain", body: "" });
    await savePushDevice(db, KEYS, "james", sub(1), new Date());
    const send = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    const one = await ask("a", "First?", { key: "k" });
    await ask("a", "First?", { key: "k" });
    await call("a", "answerDecision", { id: one.id, text: "Yes" });
    await Promise.all(vaults.a.fake.background);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not notify again for an earlier ask when the index is repaired", async () => {
    vaults.a = await freshVault({ DB: d1, ...KEYS });
    await call("a", "upsertConcept", { id: "root", title: "Root", type: "domain", body: "" });
    await savePushDevice(db, KEYS, "james", sub(1), new Date());
    const send = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    await ask("a", "First?");
    const batch = d1.batch;
    d1.batch = async () => Promise.reject(new Error("D1 down"));
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    await ask("a", "Second?");
    d1.batch = batch;
    await call("a", "stats");
    await Promise.all(vaults.a.fake.background);
    expect(indexed()).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("renews a device that is still on, and never one that was turned off or is someone else's", async () => {
    const renew = (user: string) => savePushDevice(db, KEYS, user, { ...sub(2), label: "Renewed device", replaces: sub(1).endpoint }, new Date(9));
    await savePushDevice(db, KEYS, "james", sub(1), new Date(1));
    await expect(renew("ed")).rejects.toMatchObject({ status: 404 });
    await renew("james");
    const [mine, ...rest] = await listPushDevices(db, "james");
    expect(rest).toEqual([]);
    expect(mine).toMatchObject({ label: "Phone 1", createdAt: new Date(1).toISOString() });
    await deletePushDevice(db, "james", mine!.id);
    await expect(savePushDevice(db, KEYS, "james", { ...sub(3), replaces: sub(2).endpoint }, new Date())).rejects.toMatchObject({ status: 404 });
    expect(await listPushDevices(db, "james")).toEqual([]);
  });

  it("folds a burst into one notification and keeps a long question within a push message", async () => {
    const one = await ask("a", "Q".repeat(4000));
    const vault = { id: "a", name: "N".repeat(500) };
    const [single] = pushMessages(vault, [one]);
    expect(new URL(single!.url, "https://x").searchParams.get("d")).toBe(`a:${one.id}`);
    expect(JSON.stringify(single).length).toBeLessThan(1500);
    expect(pushMessages(vault, [one, one, one, one])).toMatchObject([{ url: "/decisions", body: expect.stringContaining("4 new") }]);
  });
});
