import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxLive, LIVE_VAULT_CAP } from "./inbox-live";

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  closed = false;
  sent: string[] = [];
  constructor(readonly vault: string) {}
  send(m: string) {
    this.sent.push(m);
  }
  close() {
    this.closed = true;
  }
}

let sockets: FakeSocket[];
const onChange = vi.fn();
const onStatus = vi.fn();
let live: InboxLive;

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  live = new InboxLive({
    onChange,
    onStatus,
    connect: (id) => {
      const s = new FakeSocket(id);
      sockets.push(s);
      return s;
    },
  });
});
afterEach(() => {
  live.stop();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("InboxLive", () => {
  it("is live once every vault is connected, and passes changes on", () => {
    live.follow(["a", "b"]);
    sockets[0]!.onopen!();
    expect(onStatus).not.toHaveBeenCalled();
    sockets[1]!.onopen!();
    expect(onStatus).toHaveBeenLastCalledWith(true);
    // Each opening counts: a request may have come between the page load and the socket.
    expect(onChange).toHaveBeenCalledTimes(2);
    sockets[0]!.onmessage!({ data: "pong" });
    expect(onChange).toHaveBeenCalledTimes(2);
    sockets[0]!.onmessage!({ data: "changed" });
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith("a");
  });

  it("reconnects a dropped socket and treats the reconnect as a change", () => {
    live.follow(["a"]);
    sockets[0]!.onopen!();
    onChange.mockClear();
    sockets[0]!.onclose!({ code: 1006 });
    expect(onStatus).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onopen!();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenLastCalledWith(true);
  });

  it("follows at most the cap, and is never live beyond it", () => {
    live.follow(Array.from({ length: LIVE_VAULT_CAP + 1 }, (_, i) => `v${i}`));
    expect(sockets).toHaveLength(LIVE_VAULT_CAP);
    for (const s of sockets) s.onopen!();
    expect(onStatus).not.toHaveBeenCalledWith(true);
  });

  it("keeps connections across a refresh, drops vaults that left and stops for good", () => {
    live.follow(["a", "b"]);
    live.follow(["b", "c"]);
    expect(sockets.map((s) => [s.vault, s.closed])).toEqual([["a", true], ["b", false], ["c", false]]);
    live.stop();
    expect(sockets.every((s) => s.closed)).toBe(true);
    vi.advanceTimersByTime(120_000);
    live.follow(["a"]); // a refresh that was out when the page closed
    expect(sockets).toHaveLength(3);
  });

  it("doesn't fight for a socket the vault closed for having too many", () => {
    live.follow(["a"]);
    sockets[0]!.onopen!();
    sockets[0]!.onclose!({ code: 1013 });
    expect(onStatus).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(4 * 60_000);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(6 * 60_000);
    expect(sockets).toHaveLength(2);
  });
});
