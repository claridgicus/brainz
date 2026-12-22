import { describe, expect, it } from "vitest";
import { clipArgs, frameList } from "../src/film/capture.js";

const frames = [
  { t: 0, file: "frames/00000.jpg" },
  { t: 100, file: "frames/00001.jpg" },
  { t: 140, file: "frames/00002.jpg" },
  { t: 400, file: "frames/00003.jpg" },
];

const entries = (list: string) =>
  list
    .trim()
    .split("\n")
    .slice(1)
    .reduce<Array<{ file: string; duration?: number }>>((acc, line) => {
      if (line.startsWith("file ")) acc.push({ file: line.slice(6, -1) });
      else acc.at(-1)!.duration = Number(line.slice(9));
      return acc;
    }, []);

describe("the frame list", () => {
  it("holds each frame until the next was painted, the last until the end", () => {
    const list = entries(frameList(frames, 0, 500, "/d"));
    expect(list.slice(0, 4)).toEqual([
      { file: "/d/frames/00000.jpg", duration: 0.1 },
      { file: "/d/frames/00001.jpg", duration: 0.04 },
      { file: "/d/frames/00002.jpg", duration: 0.26 },
      { file: "/d/frames/00003.jpg", duration: 0.1 },
    ]);
    // The demuxer drops the last entry's duration: the final file is repeated.
    expect(list.at(-1)).toEqual({ file: "/d/frames/00003.jpg" });
  });

  it("starts on the frame showing at the clip's start and stops at its end", () => {
    const list = entries(frameList(frames, 120, 300, "/d"));
    expect(list.slice(0, 2)).toEqual([
      { file: "/d/frames/00001.jpg", duration: 0.02 },
      { file: "/d/frames/00002.jpg", duration: 0.16 },
    ]);
    expect(list).toHaveLength(3);
  });

  it("refuses a capture with no frames", () => {
    expect(() => frameList([], 0, 100, "/d")).toThrow();
  });

  it("encodes a constant 60fps clip of exactly the length asked", () => {
    const args = clipArgs("list.txt", 3000, 1080, 1080, "out.mp4");
    expect(args).toEqual(expect.arrayContaining(["-t", "3.000", "out.mp4"]));
    expect(args.join(" ")).toContain("fps=60,scale=1080:1080");
    // A scene that stops painting still fills the clip: the last frame is held.
    expect(args.join(" ")).toContain("tpad=stop_mode=clone:stop_duration=3.000");
  });
});

describe("the MCP split", () => {
  it("fills the frame: terminal 40% left on the wide cut, 45% on top on the square", async () => {
    const { splitLayout } = await import("../src/film/split.js");
    const wide = splitLayout("wide");
    expect(wide.terminal.width + wide.sphere.width).toBe(1920);
    expect(wide.terminal.height).toBe(1080);
    expect(wide.terminal.width).toBe(768);
    const square = splitLayout("square");
    expect(square.terminal.height + square.sphere.height).toBe(1080);
    expect(square.terminal.height % 2).toBe(0);
    expect(square.stack).toBe("v");
  });

  it("crops the sphere to its part and stacks the terminal first", async () => {
    const { splitArgs } = await import("../src/film/split.js");
    const graph = splitArgs("wide", "s.mp4", "t.mp4", 6400, "o.mp4").find((a) => a.includes("hstack"))!;
    // The wide sphere half (1152×1080) is a 1.12× zoom: a 1028×964 crop in the top-right corner (the counters stay whole).
    expect(graph).toContain("crop=1028:964:892:0");
    expect(graph).toContain("scale=1152:1080");
    expect(graph).toContain("[t][s]hstack");
  });
});

describe("an empty window", () => {
  it("is an error, not an empty clip", () => {
    expect(() => frameList([{ t: 5000, file: "f.jpg" }], 0, 100, "/d")).toThrow(/no frame/);
    expect(() => frameList([{ t: 0, file: "f.jpg" }, { t: 10, file: "g.jpg" }], 20, 20, "/d")).toThrow(/no frame/);
  });
});

describe("frame stats", () => {
  it("counts the window's frames and the ones that repeat the frame before", async () => {
    const { frameStats } = await import("../src/film/capture.js");
    const f = (i: number, hash: string) => ({ t: (i * 1000) / 60, file: `${i}.jpg`, hash });
    const frames = [f(0, "a"), f(1, "b"), f(2, "b"), f(3, "c"), f(4, "c"), f(5, "c"), f(6, "d")];
    expect(frameStats(frames, (1 * 1000) / 60, (6 * 1000) / 60)).toEqual({ frames: 5, duplicates: 3, ratio: 0.75 });
  });
});

describe("terminal lines", () => {
  it("fit the panel: whole when they do, ellipsized in ASCII when they don't", async () => {
    const { fitLine } = await import("../src/film/terminal.js");
    const measure = (t: string) => t.length * 10;
    expect(fitLine(measure, "short", 100)).toBe("short");
    const cut = fitLine(measure, "GRAPH-RUN ORCHESTRATION AND MORE", 150);
    expect(cut.endsWith("...")).toBe(true);
    expect(measure(cut)).toBeLessThanOrEqual(150);
  });
});

describe("the terminal's command line", () => {
  it("picks the largest type at which the whole command fits, down to a floor", async () => {
    const { fitFontSize } = await import("../src/film/terminal.js");
    // A command 40 characters long at 0.6em a character, plus the prompt and cursor (2em).
    const measure = (size: number) => 40 * 0.6 * size + 2 * size;
    expect(fitFontSize(measure, 26, 12, 700)).toBe(26);
    expect(fitFontSize(measure, 26, 12, 600)).toBe(23);
    expect(fitFontSize(measure, 26, 12, 100)).toBe(12);
  });
});
