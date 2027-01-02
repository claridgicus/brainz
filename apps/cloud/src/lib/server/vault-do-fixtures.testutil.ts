/**
 * The REAL VaultDO class over better-sqlite3, for tests that need its writes
 * and history without the Workers runtime.
 */
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import Database from "better-sqlite3";
import { VaultDO } from "./vault-do";

/** Durable Object state over an in-memory better-sqlite3 database. */
export function fakeState() {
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
  let alarm: number | null = null;
  const sockets: { sent: string[]; send(m: string): void; close(): void }[] = [];
  const background: Promise<unknown>[] = [];
  const state = {
    getWebSockets: () => sockets,
    waitUntil: (p: Promise<unknown>) => void background.push(p),
    storage: {
      sql,
      // DO transactionSync: everything inside commits or rolls back together.
      transactionSync<T>(fn: () => T): T {
        return db.transaction(fn)();
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => void (alarm = at),
      deleteAlarm: async () => void (alarm = null),
      deleteAll: async () => {},
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  return { state, ready: () => ready, db, sockets, background, alarm: () => alarm };
}

/** A new VaultDO on its own database, or on `fake`'s: the same vault after a restart. */
export async function freshVault(env: unknown = {}, fake = fakeState()) {
  const vault = new VaultDO(fake.state as never, env);
  await fake.ready();
  return { vault, fake };
}

/** A merchant-ticket workflow: six states and the moves between them. */
export const TICKETS = {
  states: [
    { id: "new", bucket: "open" },
    { id: "triaged", bucket: "open" },
    { id: "in_progress", label: "In progress", bucket: "taken" },
    { id: "needs_merchant", bucket: "taken" },
    { id: "done", bucket: "done" },
    { id: "rejected", bucket: "done" },
  ],
  transitions: {
    new: ["triaged", "rejected"],
    triaged: ["in_progress", "rejected"],
    in_progress: ["needs_merchant", "done"],
    needs_merchant: ["in_progress", "done", "rejected"],
    rejected: ["triaged"],
  },
};

/** A `VAULT_DO` binding whose every id is `vault`, so the real vault client talks to it. */
export function namespaceOf(vault: VaultDO): DurableObjectNamespace {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (url: string, init?: RequestInit) => vault.fetch(new Request(url, init)) }),
  } as unknown as DurableObjectNamespace;
}
