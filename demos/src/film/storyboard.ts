/**
 * The Twitter film's storyboard, as data: the brainz concept
 * `spec-twitter-demo-storyboard` (James approves it there), shot by shot.
 *
 * Each shot is one recorded clip. A shot's `length` is how long it holds
 * the screen; the clip recorded for it runs `length` plus its outgoing
 * transition, so the next shot starts exactly at the sum of the lengths
 * before it, whatever the transitions are. Captions are placed by their
 * offset inside the shot and last until the next caption or the shot's
 * end. Pure: the cut (`cut.ts`) and the animatic read it.
 */

export type Aspect = "wide" | "square";

export const FILM_CANVAS: Readonly<Record<Aspect, { readonly width: number; readonly height: number }>> = {
  wide: { width: 1920, height: 1080 },
  square: { width: 1080, height: 1080 },
};

/** Frames a second of every cut. */
export const FILM_FPS = 60;

/** How a shot hands over to the next. */
export type Transition =
  | { readonly kind: "cut" }
  /** A cross-dissolve. */
  | { readonly kind: "dissolve"; readonly ms: number }
  /** A whip: the outgoing shot smears sideways into the next. */
  | { readonly kind: "whip"; readonly ms: number }
  /** The last shot: hold its final frame this long, then end. */
  | { readonly kind: "end"; readonly holdMs: number };

export interface Caption {
  /** When it appears, ms from the start of its shot. */
  readonly at: number;
  readonly text: string;
}

export interface Shot {
  readonly id: string;
  /** How long it holds the screen, ms. */
  readonly length: number;
  /** What the camera does (for the slate and the recorder). */
  readonly camera: string;
  /** What is on screen (for the slate and the recorder). */
  readonly screen: string;
  readonly captions: ReadonlyArray<Caption>;
  readonly out: Transition;
}

export const STORYBOARD: ReadonlyArray<Shot> = [
  {
    id: "cold-open",
    length: 3000,
    camera: "Locked, slight push-in",
    screen: "Black; the vault core blooms, the shells assemble core → middle → outer",
    captions: [{ at: 1200, text: "One project. 62 agent lanes." }],
    out: { kind: "cut" },
  },
  {
    id: "replay-sweep",
    length: 8000,
    camera: "Slow orbit, ~25° yaw, outer shell",
    screen: "Replay: agents beam at tasks, decisions flash amber, quiet days skipped, the date races",
    captions: [
      { at: 400, text: "Every agent lane" },
      { at: 4000, text: "Every decision, replayed" },
    ],
    out: { kind: "cut" },
  },
  {
    id: "fly-in",
    length: 4000,
    camera: "Fly in outer → middle → core",
    screen: "Shells fade as the camera passes; domains at the core",
    captions: [{ at: 300, text: "Tasks. Decisions. Domains." }],
    out: { kind: "cut" },
  },
  {
    id: "hub-click",
    length: 6000,
    camera: "Click view: turn to the hub, fly in one shell",
    screen: "Arcs burst to every link; the panel shows its links and decisions",
    captions: [{ at: 900, text: "Click an idea. See what it touches." }],
    out: { kind: "whip", ms: 100 },
  },
  {
    id: "board",
    length: 2700,
    camera: "Push toward the live lane badges",
    screen: "The board by epic, green lane badges on taken cards",
    captions: [{ at: 150, text: "Agents claim the work" }],
    out: { kind: "cut" },
  },
  {
    id: "briefing",
    length: 2700,
    camera: "Push toward the decisions",
    screen: "A task's briefing: the decisions it inherits",
    captions: [{ at: 150, text: "Decisions follow the task" }],
    out: { kind: "cut" },
  },
  {
    id: "burndown",
    length: 2600,
    camera: "Slow pan along the line",
    screen: "The iteration's burndown",
    captions: [{ at: 150, text: "Scope grows. Work ships." }],
    out: { kind: "dissolve", ms: 300 },
  },
  {
    id: "mcp",
    length: 6000,
    camera: "Split: terminal | sphere",
    screen: "An agent calls get_context; the briefing streams; its nodes pulse on the sphere",
    captions: [{ at: 600, text: "Any agent asks. The graph answers." }],
    out: { kind: "dissolve", ms: 400 },
  },
  {
    id: "end-card",
    // Its last half second is part of the shot, still drifting: a cloned hold would be 30 identical frames.
    length: 5500,
    camera: "Static",
    screen: "End card: the mark, the line, brainz.brownmatter.ai",
    captions: [],
    out: { kind: "end", holdMs: 0 },
  },
];

/** How long the outgoing transition overlaps the next shot, ms (0 for a cut or the end). */
export const overlapOf = (out: Transition): number =>
  out.kind === "dissolve" || out.kind === "whip" ? out.ms : 0;

/** How long the clip recorded for a shot must run, ms: its length plus its outgoing overlap (the cut holds the last shot's final frame itself). */
export const clipLength = (shot: Shot): number => shot.length + overlapOf(shot.out);

/** When each shot starts in the cut, ms. */
export const startsOf = (shots: ReadonlyArray<Shot>): ReadonlyArray<number> => {
  const starts: number[] = [];
  let t = 0;
  for (const shot of shots) {
    starts.push(t);
    t += shot.length;
  }
  return starts;
};

/** The cut's whole length, ms. */
export const filmLength = (shots: ReadonlyArray<Shot>): number => {
  const last = shots.at(-1);
  const hold = last?.out.kind === "end" ? last.out.holdMs : 0;
  return shots.reduce((sum, shot) => sum + shot.length, 0) + hold;
};

/** A caption as the cut burns it in: on screen from `from` to `to`, ms of the cut. */
export interface Cue {
  readonly text: string;
  readonly from: number;
  readonly to: number;
}

/** Every caption on the cut's clock: each lasts until the next one in its shot, or the shot's end. */
export const cuesOf = (shots: ReadonlyArray<Shot>): ReadonlyArray<Cue> => {
  const starts = startsOf(shots);
  return shots.flatMap((shot, i) => {
    const start = starts[i]!;
    const sorted = [...shot.captions].sort((a, b) => a.at - b.at);
    return sorted.map((caption, j) => ({
      text: caption.text,
      from: start + caption.at,
      to: start + (sorted[j + 1]?.at ?? shot.length),
    }));
  });
};

/** What makes a storyboard unfit for the feed; empty when it is fine. */
export const storyboardProblems = (shots: ReadonlyArray<Shot>): ReadonlyArray<string> => {
  const problems: string[] = [];
  const ids = new Set<string>();
  shots.forEach((shot, i) => {
    if (ids.has(shot.id)) problems.push(`${shot.id}: id used twice`);
    ids.add(shot.id);
    if (shot.length <= 0) problems.push(`${shot.id}: length must be positive`);
    if (overlapOf(shot.out) >= shot.length) problems.push(`${shot.id}: its transition outlasts it`);
    const isLast = i === shots.length - 1;
    if (isLast !== (shot.out.kind === "end")) problems.push(`${shot.id}: only the last shot ends the film`);
    for (const caption of shot.captions) {
      if (caption.at < 0 || caption.at >= shot.length) problems.push(`${shot.id}: caption "${caption.text}" falls outside the shot`);
    }
  });
  for (const cue of cuesOf(shots)) {
    if (cue.to - cue.from < MIN_CAPTION_MS) problems.push(`caption "${cue.text}" holds under ${MIN_CAPTION_MS}ms`);
    if (cue.text.length > MAX_CAPTION_CHARS) problems.push(`caption "${cue.text}" is over ${MAX_CAPTION_CHARS} characters`);
  }
  if (filmLength(shots) > TWITTER_MAX_MS) problems.push(`the film runs over Twitter's ${TWITTER_MAX_MS / 1000}s`);
  return problems;
};

/** Long enough to read muted, scrolling past. */
export const MIN_CAPTION_MS = 1600;

/** One line at caption size inside the 1080px column. */
export const MAX_CAPTION_CHARS = 36;

/** Twitter's longest video, ms (2:20). */
export const TWITTER_MAX_MS = 140_000;
