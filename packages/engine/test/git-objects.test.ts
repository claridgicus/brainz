import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  MODE,
  decodeCommit,
  decodeLooseObject,
  decodeTree,
  encodeCommit,
  encodeLooseObject,
  encodeTree,
  fromUtf8,
  hashObject,
  parseSignature,
  sha1Hex,
  textBlob,
  toHex,
  utf8,
  type Commit,
  type TreeEntry,
} from "../src/index.js";

// Fixtures produced by git 2.56 (`git hash-object`, `git mktree`, `git commit-tree`).
const NOTE = "---\nid: a\n---\n\nBody é\n";
const NOTE_SHA = "032006d20df97c8553a815e71324b8e9cd4607ca";
const SUB_TREE_SHA = "4247c059c218b71f17a2f1026478b6f22aca8807";
const ROOT_TREE_SHA = "f2602ee3da363a5faf5633748ba4dfeb487e612d";
const COMMIT_SHA = "370764d1b66962e4fb909ac162c3b9a4e0aa5deb";
const COMMIT_TEXT =
  `tree ${ROOT_TREE_SHA}\n` +
  "author Ada Lovelace <ada@example.com> 1765000000 +1100\n" +
  "committer Brainz <brainz@example.com> 1765000060 +0000\n" +
  "\n" +
  "create: a\n\nBrainz-Actor: herdr:x\nBrainz-Op: create\nBrainz-Node: a\n";

const rootEntries: TreeEntry[] = [
  { mode: MODE.file, name: "b-c.md", sha: NOTE_SHA },
  { mode: MODE.executable, name: "a0", sha: NOTE_SHA },
  { mode: MODE.tree, name: "a", sha: SUB_TREE_SHA },
  { mode: MODE.file, name: "a.md", sha: NOTE_SHA },
];

const fixtureCommit: Commit = {
  tree: ROOT_TREE_SHA,
  parents: [],
  author: { name: "Ada Lovelace", email: "ada@example.com", timestamp: 1765000000, timezone: "+1100" },
  committer: { name: "Brainz", email: "brainz@example.com", timestamp: 1765000060, timezone: "+0000" },
  message: "create: a\n\nBrainz-Actor: herdr:x\nBrainz-Op: create\nBrainz-Node: a\n",
};

describe("sha1", () => {
  it("matches node:crypto on assorted lengths (block boundaries included)", () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_000]) {
      const data = new Uint8Array(n).map((_, i) => (i * 31 + n) & 255);
      expect(sha1Hex(data), `length ${n}`).toBe(createHash("sha1").update(data).digest("hex"));
    }
  });

  it("matches the FIPS 180 vector", () => {
    expect(sha1Hex(utf8("abc"))).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
  });
});

describe("blobs", () => {
  it("hash like git hash-object", () => {
    expect(hashObject(textBlob(""))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(hashObject(textBlob("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(hashObject(textBlob(NOTE))).toBe(NOTE_SHA);
  });
});

describe("trees", () => {
  it("encode in git's order to git's bytes", () => {
    const sub = encodeTree([{ mode: MODE.file, name: "a.md", sha: NOTE_SHA }]);
    expect(hashObject(sub)).toBe(SUB_TREE_SHA);
    const root = encodeTree(rootEntries);
    expect(hashObject(root)).toBe(ROOT_TREE_SHA);
    // a.md < a/ < a0 < b-c.md
    expect(decodeTree(root.data).map((e) => e.name)).toEqual(["a.md", "a", "a0", "b-c.md"]);
  });

  it("decode back to the same entries and re-encode byte-identically", () => {
    const root = encodeTree(rootEntries);
    const decoded = decodeTree(root.data);
    expect(decoded.find((e) => e.name === "a")).toEqual({ mode: "40000", name: "a", sha: SUB_TREE_SHA });
    expect(toHex(encodeTree(decoded).data)).toBe(toHex(root.data));
  });

  it("refuse bad names, modes, shas and duplicates", () => {
    expect(() => encodeTree([{ mode: MODE.file, name: "a/b", sha: NOTE_SHA }])).toThrow(/invalid name/);
    expect(() => encodeTree([{ mode: "644", name: "a", sha: NOTE_SHA }])).toThrow(/invalid mode/);
    expect(() => encodeTree([{ mode: MODE.file, name: "a", sha: "xyz" }])).toThrow(/invalid sha/);
    expect(() =>
      encodeTree([
        { mode: MODE.file, name: "a", sha: NOTE_SHA },
        { mode: MODE.file, name: "a", sha: NOTE_SHA },
      ]),
    ).toThrow(/duplicate/);
  });
});

describe("commits", () => {
  it("encode to git's bytes and id", () => {
    const obj = encodeCommit(fixtureCommit);
    expect(fromUtf8(obj.data)).toBe(COMMIT_TEXT);
    expect(hashObject(obj)).toBe(COMMIT_SHA);
  });

  it("decode and re-encode byte-identically, extra headers included", () => {
    expect(decodeCommit(utf8(COMMIT_TEXT))).toEqual(fixtureCommit);
    const signed =
      `tree ${ROOT_TREE_SHA}\nparent ${COMMIT_SHA}\nparent ${NOTE_SHA}\n` +
      "author A <a@x> 1 +0000\ncommitter B <b@x> 2 -0730\n" +
      "gpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nmsg\n";
    const c = decodeCommit(utf8(signed));
    expect(c.parents).toEqual([COMMIT_SHA, NOTE_SHA]);
    expect(c.extraHeaders?.[0]).toEqual([
      "gpgsig",
      "-----BEGIN PGP SIGNATURE-----\n\nabc\n-----END PGP SIGNATURE-----",
    ]);
    expect(fromUtf8(encodeCommit(c).data)).toBe(signed);
  });

  it("parse signatures", () => {
    expect(parseSignature("Ada Lovelace <ada@example.com> 1765000000 +1100")).toEqual(fixtureCommit.author);
    expect(() => parseSignature("nope")).toThrow();
  });
});

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)("against a real git repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "brainz-git-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Ada Lovelace",
    GIT_AUTHOR_EMAIL: "ada@example.com",
    GIT_COMMITTER_NAME: "Brainz",
    GIT_COMMITTER_EMAIL: "brainz@example.com",
    GIT_AUTHOR_DATE: "1765000000 +1100",
    GIT_COMMITTER_DATE: "1765000060 +0000",
  };
  const git = (args: string[], input?: string | Uint8Array) =>
    execFileSync("git", args, { cwd: dir, env, input });
  git(["init", "-q", "."]);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("git reads our loose objects (cat-file) and gives the same ids", async () => {
    const objects = [textBlob(NOTE), encodeTree([{ mode: MODE.file, name: "a.md", sha: NOTE_SHA }])];
    for (const obj of objects) {
      const sha = hashObject(obj);
      const path = join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2));
      mkdirSync(join(dir, ".git", "objects", sha.slice(0, 2)), { recursive: true });
      writeFileSync(path, await encodeLooseObject(obj));
      expect(git(["cat-file", "-t", sha]).toString().trim()).toBe(obj.type);
      expect(toHex(new Uint8Array(git(["cat-file", obj.type, sha])))).toBe(toHex(obj.data));
    }
    git(["fsck", "--no-dangling"]);
  });

  it("we read git's loose objects", async () => {
    const sha = git(["hash-object", "-w", "--stdin"], NOTE).toString().trim();
    expect(sha).toBe(NOTE_SHA);
    const tree = git(["mktree"], `100644 blob ${sha}\ta.md\n`).toString().trim();
    const commit = git(["commit-tree", tree, "-m", "hello"]).toString().trim();
    for (const id of [sha, tree, commit]) {
      const file = readFileSync(join(dir, ".git", "objects", id.slice(0, 2), id.slice(2)));
      const obj = await decodeLooseObject(new Uint8Array(file));
      expect(hashObject(obj)).toBe(id);
    }
    const c = decodeCommit(new Uint8Array(git(["cat-file", "commit", commit])));
    expect(c.tree).toBe(tree);
    expect(c.message).toBe("hello\n");
  });
});
