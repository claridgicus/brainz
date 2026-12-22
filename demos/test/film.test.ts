import { describe, expect, it } from "vitest";
import { BOTTOM_MARGIN, CAPTION_SIZE, MIN_CAPTION_SIZE, SAFE_COLUMN, captionBox } from "../src/film/captions.js";
import { endLines } from "../src/film/end-card.js";
import { TERMINAL_PACE, terminalAt } from "../src/film/terminal.js";
import { cutArgs, moovFirst, probeProblems, type Probe } from "../src/film/cut.js";
import {
  FILM_CANVAS,
  STORYBOARD,
  clipLength,
  cuesOf,
  filmLength,
  startsOf,
  storyboardProblems,
  type Shot,
} from "../src/film/storyboard.js";

const shot = (id: string, length: number, out: Shot["out"], captions: Shot["captions"] = []): Shot => ({
  id,
  length,
  camera: "",
  screen: "",
  captions,
  out,
});

describe("the storyboard", () => {
  it("is fit for the feed and runs about forty seconds", () => {
    expect(storyboardProblems(STORYBOARD)).toEqual([]);
    const length = filmLength(STORYBOARD);
    expect(length).toBeGreaterThanOrEqual(36_000);
    expect(length).toBeLessThanOrEqual(45_000);
  });

  it("starts each shot at the sum of the lengths before it, whatever the transitions", () => {
    const shots = [
      shot("a", 1000, { kind: "dissolve", ms: 200 }),
      shot("b", 2000, { kind: "cut" }),
      shot("c", 500, { kind: "end", holdMs: 300 }),
    ];
    expect(startsOf(shots)).toEqual([0, 1000, 3000]);
    expect(shots.map(clipLength)).toEqual([1200, 2000, 500]);
    expect(filmLength(shots)).toBe(3800);
  });

  it("holds each caption until the next one in its shot, or the shot's end", () => {
    const shots = [
      shot("a", 4000, { kind: "cut" }, [
        { at: 2000, text: "second" },
        { at: 100, text: "first" },
      ]),
      shot("b", 3000, { kind: "end", holdMs: 0 }, [{ at: 500, text: "third" }]),
    ];
    expect(cuesOf(shots)).toEqual([
      { text: "first", from: 100, to: 2000 },
      { text: "second", from: 2000, to: 4000 },
      { text: "third", from: 4500, to: 7000 },
    ]);
  });

  it("flags captions too quick or too long to read, and a misplaced end", () => {
    const problems = storyboardProblems([
      shot("a", 1000, { kind: "end", holdMs: 0 }, [{ at: 0, text: "x".repeat(40) }]),
      shot("b", 1000, { kind: "dissolve", ms: 1000 }),
    ]);
    expect(problems.some((p) => p.includes("holds under"))).toBe(true);
    expect(problems.some((p) => p.includes("characters"))).toBe(true);
    expect(problems.some((p) => p.includes("only the last shot"))).toBe(true);
    expect(problems.some((p) => p.includes("outlasts"))).toBe(true);
  });
});

describe("caption layout", () => {
  it("centres the tile in the shared column, clear of the bottom controls", () => {
    for (const aspect of ["wide", "square"] as const) {
      const { box, size } = captionBox(aspect, (s) => s * 8);
      const canvas = FILM_CANVAS[aspect];
      expect(size).toBe(CAPTION_SIZE[aspect]);
      expect(box.y + box.height).toBe(canvas.height - BOTTOM_MARGIN);
      expect(box.x).toBeGreaterThanOrEqual((canvas.width - SAFE_COLUMN) / 2);
      expect(box.x + box.width).toBeLessThanOrEqual((canvas.width + SAFE_COLUMN) / 2);
      expect(Math.abs(box.x + box.width / 2 - canvas.width / 2)).toBeLessThanOrEqual(1);
    }
  });

  it("shrinks a long caption to fit, but not below the floor", () => {
    const long = captionBox("square", (s) => s * 17);
    expect(long.size).toBeLessThan(CAPTION_SIZE.square);
    expect(long.box.width).toBeLessThanOrEqual(SAFE_COLUMN - 96);
    expect(captionBox("square", (s) => s * 100).size).toBe(MIN_CAPTION_SIZE);
  });
});

describe("the cut", () => {
  const shots = [
    shot("a", 1000, { kind: "cut" }, [{ at: 0, text: "one" }]),
    shot("b", 2000, { kind: "whip", ms: 100 }),
    shot("c", 1500, { kind: "dissolve", ms: 300 }),
    shot("d", 1000, { kind: "end", holdMs: 500 }),
  ];
  const args = cutArgs({ aspect: "square", shots, clips: ["a", "b", "c", "d"].map((x) => `${x}.mp4`), captions: ["cap.png"], output: "out.mp4" });
  const graph = args[args.indexOf("-filter_complex") + 1]!;

  it("trims each clip to its shot plus its overlap and fits it to the frame", () => {
    expect(graph).toContain("[0:v]tpad=stop_mode=clone:stop_duration=1.000,trim=duration=1.000");
    expect(graph).toContain("trim=duration=2.100");
    expect(graph).toContain("trim=duration=1.800");
    expect(graph).toContain("crop=1080:1080");
  });

  it("joins with a concat for a cut and an xfade at the next shot's start otherwise", () => {
    expect(graph).toContain("[c0][c1]concat=n=2:v=1:a=0,settb=1/60[j1]");
    expect(graph).toContain("[j1][c2]xfade=transition=hblur:duration=0.100:offset=3.000[j2]");
    expect(graph).toContain("[j2][c3]xfade=transition=fade:duration=0.300:offset=4.500[j3]");
    expect(graph).toContain("tpad=stop_mode=clone:stop_duration=0.500");
  });

  it("overlays each caption from its cue, faded, and encodes to Twitter's spec", () => {
    expect(graph).toContain("setpts=PTS-STARTPTS+0.000/TB[cap0]");
    expect(graph).toContain("fade=t=in:st=0:d=0.150:alpha=1");
    expect(args).toEqual(expect.arrayContaining(["-profile:v", "high", "-pix_fmt", "yuv420p", "-color_range", "tv", "-movflags", "+faststart", "-an"]));
    expect(graph).toContain("scale=out_range=tv,format=yuv420p[film]");
    expect(args.at(-1)).toBe("out.mp4");
  });

  it("refuses a clip or caption count that does not match", () => {
    expect(() => cutArgs({ aspect: "wide", shots, clips: ["a.mp4"], captions: ["cap.png"], output: "o" })).toThrow();
    expect(() => cutArgs({ aspect: "wide", shots, clips: ["a", "b", "c", "d"], captions: [], output: "o" })).toThrow();
  });
});

describe("the spec check", () => {
  const good: Probe = {
    streams: [{ codec_type: "video", codec_name: "h264", profile: "High", pix_fmt: "yuv420p", width: 1920, height: 1080, avg_frame_rate: "60/1" }],
    format: { duration: "40.5", size: "30000000" },
  };

  it("passes a cut that meets it", () => {
    expect(probeProblems(good, "wide", true)).toEqual([]);
    expect(probeProblems(good, "wide", true, 40_500)).toEqual([]);
  });

  it("fails a cut that is not the storyboard's length (a truncated square came out 20.8s)", () => {
    const short = { ...good, format: { ...good.format, duration: "20.816667" } };
    expect(probeProblems(short, "wide", true, 40_500)).toEqual(["20.816667s long, not the storyboard's 40.500s"]);
    const oneFrameOff = { ...good, format: { ...good.format, duration: "40.516667" } };
    expect(probeProblems(oneFrameOff, "wide", true, 40_500)).toEqual([]);
  });

  it("names everything that breaks it", () => {
    const bad: Probe = {
      streams: [
        { codec_type: "video", codec_name: "hevc", profile: "Main", pix_fmt: "yuv444p", width: 1080, height: 1080, avg_frame_rate: "120/1" },
        { codec_type: "audio" },
      ],
      format: { duration: "150", size: String(600 * 1024 * 1024) },
    };
    expect(probeProblems(bad, "wide", false)).toHaveLength(9);
  });

  it("finds the moov box before or after the media data", () => {
    const box = (type: string, size: number) => {
      const bytes = new Uint8Array(size);
      new DataView(bytes.buffer).setUint32(0, size);
      bytes.set([...type].map((c) => c.charCodeAt(0)), 4);
      return bytes;
    };
    const join = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    };
    expect(moovFirst(join(box("ftyp", 24), box("moov", 16), box("mdat", 32)))).toBe(true);
    expect(moovFirst(join(box("ftyp", 24), box("mdat", 32), box("moov", 16)))).toBe(false);
  });
});

describe("the terminal", () => {
  const transcript = { agent: "herdr:x", command: "get_context()", output: ["# A", "- b", "c"] };
  const { leadMs, keyMs, answerMs, lineMs } = TERMINAL_PACE;
  const typedAt = leadMs + transcript.command.length * keyMs;

  it("types the command key by key after a beat", () => {
    expect(terminalAt(transcript, 0).typed).toBe("");
    expect(terminalAt(transcript, leadMs + keyMs * 3).typed).toBe("get");
    expect(terminalAt(transcript, typedAt).typed).toBe(transcript.command);
    expect(terminalAt(transcript, leadMs + keyMs).cursor).toBe(true);
  });

  it("streams the answer a line at a time once it has been typed, then holds", () => {
    expect(terminalAt(transcript, typedAt + answerMs - 1).lines).toEqual([]);
    expect(terminalAt(transcript, typedAt + answerMs).lines).toEqual(["# A"]);
    expect(terminalAt(transcript, typedAt + answerMs + lineMs).lines).toEqual(["# A", "- b"]);
    expect(terminalAt(transcript, 60_000).lines).toEqual(transcript.output);
  });
});

describe("the end card", () => {
  it("says the line in full in both cuts", () => {
    for (const aspect of ["wide", "square"] as const) {
      expect(endLines(aspect).join(" ").toLowerCase()).toBe("give your agent fleet a shared brain");
      // No dangling "a": it starts the second line.
      expect(endLines(aspect)[1]!.toLowerCase().startsWith("a ")).toBe(true);
    }
  });
});
