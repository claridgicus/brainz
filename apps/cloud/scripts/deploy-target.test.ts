import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs script, no type declarations
import { decideTarget, skipsCi } from "./deploy-target.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("skipsCi", () => {
  it("recognises GitHub's skip markers, case-insensitively", () => {
    expect(skipsCi("docs(changelog): 2026-12-14 1 change(s) [skip ci]")).toBe(true);
    expect(skipsCi("chore: x [CI SKIP]")).toBe(true);
    expect(skipsCi("chore: x [no ci]")).toBe(true);
    expect(skipsCi("chore: x [skip actions]")).toBe(true);
    expect(skipsCi("chore: x\n\nskip-checks: true")).toBe(true);
  });

  it("does not skip an ordinary commit", () => {
    expect(skipsCi("feat(cloud): remember view preferences per account (#7)")).toBe(false);
    expect(skipsCi("docs: explain skip ci markers")).toBe(false);
  });
});

describe("decideTarget", () => {
  it("deploys the tip of main", () => {
    expect(decideTarget({ deploySha: A, tip: A, laterMessages: [] })).toMatchObject({ skip: false, target: A });
  });

  it("ships the tip when the landing is followed by the [skip ci] changelog commit", () => {
    const d = decideTarget({
      deploySha: A,
      tip: B,
      laterMessages: ["docs(changelog): 2026-12-14 1 change(s) [skip ci]"],
    });
    expect(d).toMatchObject({ skip: false, target: B });
  });

  it("is superseded when a later commit gets its own CI run", () => {
    const d = decideTarget({
      deploySha: A,
      tip: B,
      laterMessages: ["docs(changelog): x [skip ci]", "feat(cloud): something (#9)"],
    });
    expect(d).toMatchObject({ skip: true, target: A });
  });
});
