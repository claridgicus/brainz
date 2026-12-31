import { describe, expect, it } from "vitest";
import { ApiError, autoSlug, createApi, vaultByRef, vaultRefOf, type Fetch } from "./api";

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function fetchStub(handler: (url: string, init?: RequestInit) => Response): Fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)) as Fetch;
}

const vault = {
  id: "v-1",
  slug: "acme-crm",
  name: "Acme CRM",
  createdAt: "2026-07-10T00:00:00.000Z",
  role: "owner" as const,
};

describe("createApi", () => {
  it("parses a valid vault list with the contract schema", async () => {
    const api = createApi(fetchStub(() => jsonResponse(200, { vaults: [vault] })));
    expect(await api.listVaults()).toEqual([vault]);
  });

  it("surfaces server {error} bodies as ApiError with the status", async () => {
    const api = createApi(
      fetchStub(() => jsonResponse(409, { error: 'a vault with slug "acme-crm" already exists' })),
    );
    const err = await api.createVault({ name: "Acme CRM" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).message).toContain("already exists");
  });

  it("rejects 2xx bodies that do not match the contract shape", async () => {
    const api = createApi(fetchStub(() => jsonResponse(200, { vaults: [{ id: 1 }] })));
    await expect(api.listVaults()).rejects.toThrow(/unexpected response shape/);
  });

  it("POSTs new concepts and PUTs existing ones", async () => {
    const calls: { url: string; method?: string }[] = [];
    const concept = {
      id: "lead-scoring",
      title: "Lead scoring",
      type: "feature",
      status: "active",
      tags: [],
      body: "…",
    };
    const api = createApi(
      fetchStub((url, init) => {
        calls.push({ url, method: init?.method });
        return jsonResponse(200, concept);
      }),
    );
    await api.upsertConcept("v-1", { title: "Lead scoring", body: "…" });
    await api.upsertConcept("v-1", { id: "lead-scoring", title: "Lead scoring", body: "…" });
    expect(calls[0]).toEqual({ url: "/api/vaults/v-1/concepts", method: "POST" });
    expect(calls[1]).toEqual({ url: "/api/vaults/v-1/concepts/lead-scoring", method: "PUT" });
  });

  it("reads the task event feed with since/limit and parses it", async () => {
    const urls: string[] = [];
    const page = { events: [{ at: "2026-12-01T00:00:00.000Z", task: "t", kind: "taken", by: "herdr:x" }], cursor: "tf1.do.1", hasMore: false };
    const api = createApi(fetchStub((url) => (urls.push(url), jsonResponse(200, page))));
    expect(await api.taskEvents("v-1", { since: "tf1.do.0", limit: 500 })).toEqual(page);
    await api.taskEvents("v-1");
    expect(urls).toEqual(["/api/vaults/v-1/task-events?since=tf1.do.0&limit=500", "/api/vaults/v-1/task-events"]);
  });

  it("reads the keyword-index mode from the stats response header", async () => {
    const stats = { concepts: 2, edges: 1, products: [], tags: [], byType: {}, onboarded: false, openTasks: 0, orphans: 0, orphanIds: [], embeddings: "unavailable" };
    const api = createApi(
      fetchStub(() => jsonResponse(200, stats, { "x-brainz-keyword-index": "like" })),
    );
    const result = await api.stats("v-1");
    expect(result.embeddings).toBe("unavailable");
    expect(result.keywordIndex).toBe("like");
  });
});

describe("vault refs in URLs", () => {
  const other = { ...vault, id: "v-2" };
  it("maps a slug or an id to its vault (REST wants the id)", () => {
    expect(vaultByRef([vault], "acme-crm")?.id).toBe("v-1");
    expect(vaultByRef([vault, other], "v-2")?.id).toBe("v-2");
    expect(vaultByRef([vault], "nope")).toBeNull();
  });
  it("an id wins over another vault's slug", () => {
    expect(vaultByRef([{ ...other, slug: "v-1" }, vault], "v-1")?.id).toBe("v-1");
  });
  it("links by slug, and by id when another vault would answer to it", () => {
    expect(vaultRefOf([vault, { ...other, slug: "other" }], vault)).toBe("acme-crm");
    expect(vaultRefOf([vault, other], vault)).toBe("v-1");
    expect(vaultRefOf([vault, other], other)).toBe("v-2");
    expect(vaultRefOf([vault, { ...other, slug: "v-1" }], { ...other, slug: "v-1" })).toBe("v-2");
  });
});

describe("autoSlug", () => {
  it("derives the same slug the server would", () => {
    expect(autoSlug("Acme CRM")).toBe("acme-crm");
    expect(autoSlug("  Weird -- Name!! ")).toBe(autoSlug("Weird -- Name!!"));
  });
});

describe("ApiError", () => {
  it("shows a refusal's error line and keeps its conflict JSON as detail", async () => {
    const e = new ApiError('"zebra" would be linked to nothing\n{"conflict":"unlinked","error":"x","suggestions":[]}', 409);
    expect(e.message).toBe('"zebra" would be linked to nothing');
    expect(e.detail).toMatchObject({ conflict: "unlinked" });
    expect(new ApiError("plain", 400).detail).toBeUndefined();
  });
});
