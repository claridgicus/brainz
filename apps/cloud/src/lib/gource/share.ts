// The Gource scene's shareable state (SPEC-CLOUD "Gource mode"): a replay is
// fully described by its URL, so "Share range" copies a link that reopens the
// same replay: `?view=gource&mode=replay&from=…&to=…&t=…&speed=…&follow=…`.

/** Replay speeds on the transport (multiples of `HISTORY_SECONDS_PER_SPEED`). */
export const SPEEDS = [1, 10, 100, 1000] as const;
/**
 * 1× replays an hour of history per second, so 1000× runs ~42 days a second:
 * a vault's weeks of history fit the 1×–1000× range (real time would take an
 * hour at 1000× to cover two months).
 */
export const HISTORY_SECONDS_PER_SPEED = 3600;

/** History seconds per real second at a speed. */
export function replayRate(speed: number): number {
	return speed * HISTORY_SECONDS_PER_SPEED;
}

/** "1 h/s", "10 h/s", "4.2 d/s", "42 d/s": what a speed means, for the transport. */
export function rateLabel(speed: number): string {
	const h = replayRate(speed) / 3600;
	if (h < 24) return `${h} h/s`;
	const d = h / 24;
	return `${d >= 10 ? Math.round(d) : Math.round(d * 10) / 10} d/s`;
}
export type Speed = (typeof SPEEDS)[number];
export const DEFAULT_SPEED: Speed = 100;

export type GourceMode = "live" | "replay";

export interface GourceShare {
	mode: GourceMode;
	/** Replay window, epoch ms (null = the vault's whole history). */
	from: number | null;
	to: number | null;
	/** Playhead, epoch ms (null = the start of the window). */
	t: number | null;
	speed: Speed;
	/** Actor the camera follows. */
	follow: string | null;
}

export const DEFAULT_SHARE: GourceShare = { mode: "live", from: null, to: null, t: null, speed: DEFAULT_SPEED, follow: null };

const time = (raw: string | null): number | null => {
	if (!raw) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : null;
};

/** Read the scene state from a query string (anything unknown falls back to the defaults). */
export function parseShare(params: Pick<URLSearchParams, "get">): GourceShare {
	const mode: GourceMode = params.get("mode") === "replay" ? "replay" : "live";
	let from = time(params.get("from"));
	let to = time(params.get("to"));
	if (from !== null && to !== null && to < from) [from, to] = [to, from];
	let t = time(params.get("t"));
	if (t !== null && from !== null && t < from) t = from;
	if (t !== null && to !== null && t > to) t = to;
	const sp = Number(params.get("speed"));
	const speed: Speed = (SPEEDS as readonly number[]).includes(sp) ? (sp as Speed) : DEFAULT_SPEED;
	const follow = params.get("follow")?.trim().slice(0, 120) || null;
	return { mode, from, to, t, speed, follow };
}

/** Is this query string asking for the Gource view? */
export function wantsGource(params: Pick<URLSearchParams, "get">): boolean {
	return params.get("view") === "gource";
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The query string that reopens this scene (defaults omitted, keys in a stable order). */
export function shareQuery(s: GourceShare): string {
	const q = new URLSearchParams();
	q.set("view", "gource");
	if (s.mode === "replay") q.set("mode", "replay");
	if (s.from !== null) q.set("from", iso(s.from));
	if (s.to !== null) q.set("to", iso(s.to));
	if (s.mode === "replay" && s.t !== null) q.set("t", iso(s.t));
	if (s.speed !== DEFAULT_SPEED) q.set("speed", String(s.speed));
	if (s.follow) q.set("follow", s.follow);
	return q.toString();
}

/** Clamp a replay window to the timeline. */
export function windowOf(s: GourceShare, start: number, end: number): { from: number; to: number } {
	const from = Math.max(start, Math.min(end, s.from ?? start));
	const to = Math.max(from, Math.min(end, s.to ?? end));
	return { from, to };
}
