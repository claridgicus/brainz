/** Service-key audit log retention (SPEC-CLOUD.md "Service provisioning", Audit retention). */
import { readFileSync } from "node:fs";
import type { D1Database, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SERVICE_KEY_EVENT_RETENTION_DAYS } from "#lib/service-key-retention.ts";
import { fakeD1, seedOwner } from "./fake-d1.testutil";
import { scheduled } from "./scheduled";
import { purgeServiceKeyEvents } from "./service-keys";

const NOW = Date.UTC(2027, 3, 1, 4, 23);
const DAY = 24 * 60 * 60 * 1000;
const CUTOFF = NOW - 90 * DAY;

let d1: ReturnType<typeof fakeD1>;

function seedKey(id: string, userId: string, revokedAt: number | null = null): void {
  d1.db
    .prepare(
      `INSERT INTO service_key (id, user_id, name, key_hash, key_prefix, scopes_json, created_at, revoked_at)
       VALUES (?, ?, ?, ?, 'bzs_x…', '[]', 0, ?)`,
    )
    .run(id, userId, id, `hash-${id}`, revokedAt);
}

function seedEvent(id: string, keyId: string, createdAt: number): void {
  d1.db
    .prepare(
      `INSERT INTO service_key_event (id, service_key_id, action, outcome, status, ip, created_at)
       VALUES (?, ?, 'vaults.list', 'ok', 200, '203.0.113.9', ?)`,
    )
    .run(id, keyId, createdAt);
}

const eventIds = () =>
  (d1.db.prepare(`SELECT id FROM service_key_event ORDER BY id`).all() as { id: string }[]).map((r) => r.id);

beforeEach(() => {
  d1 = fakeD1();
  seedOwner(d1, "u1", "one");
  seedOwner(d1, "u2", "two");
  seedKey("active", "u1");
  seedKey("revoked", "u2", CUTOFF - 5 * DAY);
  seedEvent("a-old", "active", CUTOFF - 1);
  seedEvent("b-boundary", "active", CUTOFF);
  seedEvent("c-new", "active", NOW - DAY);
  seedEvent("d-revoked-old", "revoked", CUTOFF - 10 * DAY);
  seedEvent("e-revoked-new", "revoked", CUTOFF + 1);
});

describe("service-key audit retention", () => {
  it("deletes rows older than 90 days for active and revoked keys, and keeps newer ones and the keys", async () => {
    await purgeServiceKeyEvents(d1 as unknown as D1Database, new Date(NOW));
    expect(eventIds()).toEqual(["b-boundary", "c-new", "e-revoked-new"]);
    expect(d1.db.prepare(`SELECT count(*) AS n FROM service_key`).get()).toEqual({ n: 2 });
  });

  it("leaves no orphan rows for the purge to miss: deleting a key deletes its rows", () => {
    d1.db.prepare(`DELETE FROM service_key WHERE id = 'revoked'`).run();
    expect(eventIds()).toEqual(["a-old", "b-boundary", "c-new"]);
  });

  it("matches the number of days /privacy states", () => {
    const page = readFileSync(
      new URL("../../../../marketing/src/routes/privacy/+page.svelte", import.meta.url),
      "utf8",
    );
    expect(page.match(/Service-key activity records:\s+(\d+)\s+days/)?.[1]).toBe(
      String(SERVICE_KEY_EVENT_RETENTION_DAYS),
    );
  });

  it("runs from the daily cron, against the scheduled time", async () => {
    const pending: Promise<unknown>[] = [];
    await scheduled(
      { scheduledTime: NOW, cron: "23 4 * * *" } as ScheduledController,
      { DB: d1 as unknown as D1Database },
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(pending);
    expect(eventIds()).toEqual(["b-boundary", "c-new", "e-revoked-new"]);
  });

  it("finds old rows through the (service_key_id, created_at) index, not a scan of the log", async () => {
    const prepare = vi.spyOn(d1, "prepare");
    await purgeServiceKeyEvents(d1 as unknown as D1Database, new Date(NOW));
    const sql = prepare.mock.calls[0][0];
    const plan = d1.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(CUTOFF) as { detail: string }[];
    expect(plan.map((r) => r.detail).join("\n")).toMatch(
      /SEARCH service_key_event USING .*INDEX service_key_event_key_created_at \(service_key_id=\? AND created_at<\?\)/,
    );
  });
});
