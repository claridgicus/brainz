/**
 * Route tests for GET/PATCH /api/vaults/:vaultId/task-guard: the real tenancy
 * gate (`requireVaultAccess`), the `guarded` wrapper and body parsing against
 * `taskGuardPatchSchema`; only the D1 lookup and the VaultDO are stubbed (the
 * stub runs the engine's real settings merge, as VaultDO does).
 */
import type { RequestEvent } from "@sveltejs/kit";
import { taskGuardSettingsSchema } from "@brainz/contracts";
import { DEFAULT_TASK_GUARD_SETTINGS, patchTaskGuardSettings, type TaskGuardSettings } from "@brainz/engine";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Rows the mocked `db.select()...` chain resolves to: the caller's membership. */
let vaultRows: unknown[] = [];

vi.mock("#lib/server/db.ts", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "innerJoin", "leftJoin", "update", "set"]) chain[m] = () => chain;
  (chain as { then: unknown }).then = (resolve: (rows: unknown[]) => unknown) => resolve(vaultRows);
  return {
    createDb: () => chain,
    schema: { vault: {}, apiKey: {}, serviceKey: {}, vaultMember: { role: {}, vaultId: {}, userId: {} }, vaultInvite: {} },
  };
});

let settings: TaskGuardSettings;
const configure = vi.fn();

vi.mock("#lib/server/vault-client.ts", async () => {
  const actual = await vi.importActual<typeof import("#lib/server/vault-client.ts")>("#lib/server/vault-client.ts");
  return {
    ...actual,
    vaultClient: () => ({
      taskGuard: async () => settings,
      configureTaskGuard: async (patch: Partial<TaskGuardSettings>) => {
        configure(patch);
        settings = patchTaskGuardSettings(settings, patch);
        return settings;
      },
    }),
  };
});

const { GET, PATCH } = await import("./+server");

function event(method: "GET" | "PATCH", body?: unknown): RequestEvent {
  const request = new Request("https://x/api/vaults/vault-1/task-guard", {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return {
    request,
    params: { vaultId: "vault-1" },
    url: new URL(request.url),
    locals: { user: { id: "user-1" } },
    platform: { env: { DB: {}, VAULT_DO: {} }, context: { waitUntil: () => {} } },
  } as unknown as RequestEvent;
}

const as = (role: "owner" | "editor" | "viewer") => {
  vaultRows = [{ vault: { id: "vault-1", ownerId: "someone" }, role }];
};

beforeEach(() => {
  settings = { ...DEFAULT_TASK_GUARD_SETTINGS };
  configure.mockClear();
  as("owner");
});

describe("GET /api/vaults/:vaultId/task-guard", () => {
  it("returns the settings in the contract's shape, to any member", async () => {
    as("viewer");
    const res = await GET(event("GET"));
    expect(res.status).toBe(200);
    expect(taskGuardSettingsSchema.parse(await res.json())).toEqual(DEFAULT_TASK_GUARD_SETTINGS);
  });

  it("is 404 to a non-member", async () => {
    vaultRows = [];
    expect((await GET(event("GET"))).status).toBe(404);
  });
});

describe("PATCH /api/vaults/:vaultId/task-guard", () => {
  it("lets an editor change the settings and returns them in the contract's shape", async () => {
    as("editor");
    const res = await PATCH(event("PATCH", { similarity: false, lexicalThreshold: 0.8 }));
    expect(res.status).toBe(200);
    expect(taskGuardSettingsSchema.parse(await res.json())).toEqual({
      ...DEFAULT_TASK_GUARD_SETTINGS,
      similarity: false,
      lexicalThreshold: 0.8,
    });
  });

  it("refuses a viewer with 403 and changes nothing", async () => {
    as("viewer");
    const res = await PATCH(event("PATCH", { similarity: false }));
    expect(res.status).toBe(403);
    expect(configure).not.toHaveBeenCalled();
    expect(settings).toEqual(DEFAULT_TASK_GUARD_SETTINGS);
  });

  it("refuses thresholds outside their bounds with 400", async () => {
    for (const bad of [
      { lexicalThreshold: 0.29 },
      { lexicalThreshold: 1.01 },
      { semanticThreshold: 0.49 },
      { semanticThreshold: 2 },
      { similarity: "no" },
    ]) {
      expect((await PATCH(event("PATCH", bad))).status, JSON.stringify(bad)).toBe(400);
    }
    expect(configure).not.toHaveBeenCalled();
  });

  it("accepts the bounds themselves", async () => {
    const res = await PATCH(event("PATCH", { lexicalThreshold: 0.3, semanticThreshold: 1 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ lexicalThreshold: 0.3, semanticThreshold: 1 });
  });

  it("refuses a body that isn't JSON with 400", async () => {
    expect((await PATCH(event("PATCH", "{not json"))).status).toBe(400);
  });
});
