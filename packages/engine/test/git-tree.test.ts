import { describe, expect, it } from "vitest";
import {
  EMPTY_TREE_SHA,
  MemoryObjectStore,
  MemoryRefStore,
  brainzCommitMessage,
  buildTree,
  diffTrees,
  encodeCommit,
  findNodePath,
  formatCommitMessage,
  listFiles,
  nodePath,
  parseTrailers,
  readBrainzTrailers,
  readPath,
  signatureAt,
  textBlob,
  updateTree,
  walkFirstParent,
  writeObject,
  type ObjectStore,
  type RawObject,
} from "../src/index.js";

/** An ObjectStore that counts reads, to prove unchanged subtrees are skipped. */
class CountingStore implements ObjectStore {
  reads = 0;
  constructor(readonly inner: MemoryObjectStore) {}
  get(sha: string) {
    this.reads++;
    return this.inner.get(sha);
  }
  put(sha: string, obj: RawObject) {
    return this.inner.put(sha, obj);
  }
  has(sha: string) {
    return this.inner.has(sha);
  }
}

async function blob(store: ObjectStore, text: string) {
  return writeObject(store, textBlob(text));
}

describe("nodePath", () => {
  it("lays nodes out by type, tasks by creation month", () => {
    expect(nodePath({ id: "auth", type: "decision" })).toBe("decision/auth.md");
    expect(nodePath({ id: "t1", type: "task", createdAt: "2026-12-15T02:52:45.516Z" })).toBe("task/2026-12/t1.md");
    expect(nodePath({ id: "t1", type: "task", createdAt: new Date("2026-01-31T23:00:00Z") })).toBe("task/2026-01/t1.md");
    expect(nodePath({ id: "t2", type: "task" })).toBe("task/t2.md");
    expect(nodePath({ id: "x" })).toBe("concept/x.md");
    expect(() => nodePath({ id: "../x" })).toThrow();
  });
});

describe("trees by path", () => {
  it("builds nested trees, reads paths and lists files", async () => {
    const store = new MemoryObjectStore();
    const a = await blob(store, "a\n");
    const b = await blob(store, "b\n");
    const root = await buildTree(store, [
      ["decision/a.md", a],
      ["task/2026-12/b.md", b],
      ["README.md", a],
    ]);
    expect((await readPath(store, root, "task/2026-12/b.md"))?.sha).toBe(b);
    expect((await readPath(store, root, "task"))?.mode).toBe("40000");
    expect(await readPath(store, root, "task/nope.md")).toBeUndefined();
    expect(await readPath(store, root, "README.md/x")).toBeUndefined();
    expect((await listFiles(store, root)).map((f) => f.path)).toEqual([
      "README.md",
      "decision/a.md",
      "task/2026-12/b.md",
    ]);
  });

  it("is order-independent and drops directories left empty", async () => {
    const store = new MemoryObjectStore();
    const a = await blob(store, "a\n");
    const b = await blob(store, "b\n");
    const one = await buildTree(store, [
      ["x/a.md", a],
      ["y/b.md", b],
    ]);
    const two = await buildTree(store, [
      ["y/b.md", b],
      ["x/a.md", a],
    ]);
    expect(one).toBe(two);
    const gone = await updateTree(store, one, [{ path: "y/b.md", sha: null }]);
    expect(gone).toBe(await buildTree(store, [["x/a.md", a]]));
    expect(await updateTree(store, gone, [{ path: "x/a.md", sha: null }])).toBe(EMPTY_TREE_SHA);
    // Deleting a missing path is a no-op.
    expect(await updateTree(store, one, [{ path: "z/nope.md", sha: null }])).toBe(one);
  });

  it("refuses bad paths and a file and a path under it in one update", async () => {
    const store = new MemoryObjectStore();
    const a = await blob(store, "a\n");
    await expect(updateTree(store, null, [{ path: "../a.md", sha: a }])).rejects.toThrow(/invalid path/);
    await expect(updateTree(store, null, [{ path: "x//a.md", sha: a }])).rejects.toThrow(/invalid path/);
    await expect(
      updateTree(store, null, [
        { path: "x", sha: a },
        { path: "x/a.md", sha: a },
      ]),
    ).rejects.toThrow(/conflicting/);
  });

  it("finds a node by id at any path", async () => {
    const store = new MemoryObjectStore();
    const a = await blob(store, "a\n");
    const root = await buildTree(store, [
      ["concepts/legacy/old-node.md", a],
      ["task/2026-12/t1.md", a],
      ["decision/d1.md", a],
    ]);
    expect((await findNodePath(store, root, "t1"))?.path).toBe("task/2026-12/t1.md");
    expect((await findNodePath(store, root, "old-node"))?.path).toBe("concepts/legacy/old-node.md");
    expect(await findNodePath(store, root, "missing")).toBeUndefined();
  });
});

describe("diffTrees", () => {
  it("reports added, deleted and modified files sorted by path", async () => {
    const store = new MemoryObjectStore();
    const a = await blob(store, "a\n");
    const a2 = await blob(store, "a2\n");
    const b = await blob(store, "b\n");
    const before = await buildTree(store, [
      ["decision/a.md", a],
      ["task/2026-11/old.md", b],
    ]);
    const after = await updateTree(store, before, [
      { path: "decision/a.md", sha: a2 },
      { path: "task/2026-11/old.md", sha: null },
      { path: "task/2026-12/new.md", sha: b },
    ]);
    expect(await diffTrees(store, before, after)).toEqual([
      { path: "decision/a.md", status: "modified", oldSha: a, newSha: a2, oldMode: "100644", newMode: "100644" },
      { path: "task/2026-11/old.md", status: "deleted", oldSha: b, newSha: null, oldMode: "100644", newMode: null },
      { path: "task/2026-12/new.md", status: "added", oldSha: null, newSha: b, oldMode: null, newMode: "100644" },
    ]);
    expect(await diffTrees(store, before, before)).toEqual([]);
    expect((await diffTrees(store, null, before)).map((c) => c.status)).toEqual(["added", "added"]);
  });

  it("handles a file turning into a directory", async () => {
    const store = new MemoryObjectStore();
    const a = await blob(store, "a\n");
    const before = await buildTree(store, [["x", a]]);
    const after = await buildTree(store, [["x/y.md", a]]);
    expect((await diffTrees(store, before, after)).map((c) => `${c.status} ${c.path}`)).toEqual([
      "deleted x",
      "added x/y.md",
    ]);
  });

  it("skips unchanged subtrees without reading them", async () => {
    const mem = new MemoryObjectStore();
    const files: [string, string][] = [];
    for (let d = 0; d < 20; d++) {
      for (let i = 0; i < 10; i++) files.push([`dir${d}/n${i}.md`, await blob(mem, `${d}-${i}\n`)]);
    }
    const before = await buildTree(mem, files);
    const after = await updateTree(mem, before, [{ path: "dir7/n3.md", sha: await blob(mem, "changed\n") }]);
    const counting = new CountingStore(mem);
    const changes = await diffTrees(counting, before, after);
    expect(changes.map((c) => c.path)).toEqual(["dir7/n3.md"]);
    // Two roots + the two versions of dir7; the other 19 directories are never read.
    expect(counting.reads).toBe(4);
  });

  it("a one-file update writes only the trees on its path", async () => {
    const mem = new MemoryObjectStore();
    const files: [string, string][] = [];
    for (let d = 0; d < 5; d++) files.push([`dir${d}/n.md`, await blob(mem, `${d}\n`)]);
    const before = await buildTree(mem, files);
    const size = mem.size;
    await updateTree(mem, before, [{ path: "dir2/n.md", sha: await blob(mem, "new\n") }]);
    // One blob + the new dir2 tree + the new root.
    expect(mem.size - size).toBe(3);
  });
});

describe("refs and commits", () => {
  const who = signatureAt("herdr:x", "brainz@local", new Date("2026-12-15T00:00:00Z"));

  async function commit(store: ObjectStore, tree: string, parents: string[], summary: string) {
    return writeObject(
      store,
      encodeCommit({
        tree,
        parents,
        author: who,
        committer: who,
        message: brainzCommitMessage(summary, { actor: "herdr:x", op: "edit", nodes: ["a"] }),
      }),
    );
  }

  it("CAS moves a ref only from the expected old value", async () => {
    const store = new MemoryObjectStore();
    const refs = new MemoryRefStore();
    const tree = await buildTree(store, [["a.md", await blob(store, "a\n")]]);
    const c1 = await commit(store, tree, [], "one");
    const c2 = await commit(store, tree, [c1], "two");
    const c3 = await commit(store, tree, [c1], "three (raced)");

    expect(await refs.read("main")).toBeNull();
    expect(await refs.cas("main", c1, c1)).toEqual({ ok: false, current: null });
    expect(await refs.cas("main", null, c1)).toEqual({ ok: true });
    expect(await refs.cas("main", null, c2)).toEqual({ ok: false, current: c1 });
    expect(await refs.cas("main", c1, c2)).toEqual({ ok: true });
    // A writer that planned against c1 is refused: the stale old value never applies.
    expect(await refs.cas("main", c1, c3)).toEqual({ ok: false, current: c2 });
    expect(await refs.read("main")).toBe(c2);
    expect(await refs.cas("lane/git-core", null, c3)).toEqual({ ok: true });
    expect(await refs.list()).toEqual(["lane/git-core", "main"]);
    expect(await refs.cas("lane/git-core", c3, null)).toEqual({ ok: true });
    expect(await refs.list()).toEqual(["main"]);
    await expect(refs.cas("bad..name", null, c1)).rejects.toThrow(/invalid ref/);
    await expect(refs.cas("main", c2, "nope")).rejects.toThrow(/invalid ref target/);
  });

  it("walks first parents newest first, with until and limit", async () => {
    const store = new MemoryObjectStore();
    const tree = await buildTree(store, [["a.md", await blob(store, "a\n")]]);
    const c1 = await commit(store, tree, [], "one");
    const side = await commit(store, tree, [c1], "side");
    const c2 = await commit(store, tree, [c1, side], "merge");
    const c3 = await commit(store, tree, [c2], "three");
    const shas = async (opts?: { until?: string; limit?: number }) => {
      const out: string[] = [];
      for await (const { sha } of walkFirstParent(store, c3, opts)) out.push(sha);
      return out;
    };
    expect(await shas()).toEqual([c3, c2, c1]);
    expect(await shas({ until: c1 })).toEqual([c3, c2]);
    expect(await shas({ limit: 1 })).toEqual([c3]);
  });

  it("the memory store refuses an id that does not match the content", async () => {
    const store = new MemoryObjectStore();
    await expect(store.put("0".repeat(40), textBlob("x"))).rejects.toThrow(/does not match/);
  });
});

describe("trailers", () => {
  it("round-trip Brainz trailers through a commit message", () => {
    const msg = brainzCommitMessage(
      "take: my-task",
      { actor: "herdr:git-core", op: "take", nodes: ["my-task", "other"] },
      "Claimed for the lane.",
    );
    expect(msg).toBe(
      "take: my-task\n\nClaimed for the lane.\n\nBrainz-Actor: herdr:git-core\nBrainz-Op: take\nBrainz-Node: my-task\nBrainz-Node: other\n",
    );
    expect(readBrainzTrailers(msg)).toEqual({ actor: "herdr:git-core", op: "take", nodes: ["my-task", "other"] });
    expect(
      readBrainzTrailers(brainzCommitMessage("merge", { actor: "a", op: "merge", nodes: [], merge: "lane/x" })),
    ).toEqual({ actor: "a", op: "merge", nodes: [], merge: "lane/x" });
  });

  it("ignore messages without a trailer paragraph", () => {
    expect(parseTrailers("just a subject\n")).toEqual([]);
    expect(parseTrailers("subject\n\nNot: a trailer\nbecause this line is prose\n")).toEqual([]);
    expect(readBrainzTrailers("fix: a human commit\n\nSigned-off-by: Ada\n")).toBeUndefined();
    expect(() => formatCommitMessage("x", [["Bad Key", "v"]])).toThrow();
    expect(() => formatCommitMessage("x", [["K", "two\nlines"]])).toThrow();
  });
});
