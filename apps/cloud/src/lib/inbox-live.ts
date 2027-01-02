/**
 * The open inbox's live connection (SPEC-CLOUD.md "Decision inbox"): one
 * WebSocket per vault, up to LIVE_VAULT_CAP. A message only says that the
 * vault's pending requests changed; the page refetches. Dropped sockets
 * reconnect with backoff; one the vault closed because the person has too many
 * inboxes open stays away for a while, and the page polls. A socket that opens counts as a change, since one may
 * have been missed before it.
 */

export const LIVE_VAULT_CAP = 25;
const PING_MS = 45_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** VaultDO's close code for a person's oldest socket when they open too many. */
const TOO_MANY = 1013;
const TOO_MANY_RETRY_MS = 10 * 60_000;

type Socket = Pick<WebSocket, "close" | "send"> & {
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
};

export interface LiveOptions {
  /** With the vault when it said so itself; without when a socket opened. */
  onChange: (vaultId?: string) => void;
  /** Every vault is connected (so polling can stop), or not any more. */
  onStatus?: (live: boolean) => void;
  connect?: (vaultId: string) => Socket;
}

function connectTo(vaultId: string): Socket {
  const url = new URL(`/api/vaults/${encodeURIComponent(vaultId)}/decisions/live`, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url) as unknown as Socket;
}

interface Conn {
  socket: Socket | null;
  open: boolean;
  tries: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class InboxLive {
  #opts: LiveOptions;
  #conns = new Map<string, Conn>();
  #wanted = 0;
  #live = false;
  #stopped = false;
  #ping: ReturnType<typeof setInterval>;

  constructor(opts: LiveOptions) {
    this.#opts = opts;
    this.#ping = setInterval(() => {
      for (const c of this.#conns.values()) if (c.open) c.socket?.send("ping");
    }, PING_MS);
  }

  /** Follow these vaults, the first LIVE_VAULT_CAP of them; already followed ones stay connected. */
  follow(vaultIds: readonly string[]): void {
    if (this.#stopped) return; // a refresh that outlived the page
    this.#wanted = vaultIds.length;
    const ids = new Set(vaultIds.slice(0, LIVE_VAULT_CAP));
    for (const [id, c] of this.#conns) if (!ids.has(id)) this.#drop(id, c);
    for (const id of ids) {
      if (this.#conns.has(id)) continue;
      const c: Conn = { socket: null, open: false, tries: 0 };
      this.#conns.set(id, c);
      this.#open(id, c);
    }
    this.#report();
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#ping);
    for (const [id, c] of this.#conns) this.#drop(id, c);
  }

  #open(id: string, c: Conn): void {
    const socket = (this.#opts.connect ?? connectTo)(id);
    c.socket = socket;
    socket.onopen = () => {
      c.open = true;
      c.tries = 0;
      this.#opts.onChange();
      this.#report();
    };
    socket.onmessage = (ev) => {
      if (ev.data === "changed") this.#opts.onChange(id);
    };
    socket.onclose = ({ code }) => {
      c.open = false;
      const backoff = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** c.tries++);
      const wait = (code === TOO_MANY ? TOO_MANY_RETRY_MS : backoff) * (0.5 + Math.random() / 2);
      c.timer = setTimeout(() => this.#open(id, c), wait);
      this.#report();
    };
  }

  #drop(id: string, c: Conn): void {
    clearTimeout(c.timer);
    this.#conns.delete(id);
    if (c.socket) {
      c.socket.onopen = c.socket.onmessage = c.socket.onclose = null;
      c.socket.close();
    }
  }

  #report(): void {
    const live = this.#wanted <= LIVE_VAULT_CAP && [...this.#conns.values()].every((c) => c.open);
    if (live === this.#live) return;
    this.#live = live;
    this.#opts.onStatus?.(live);
  }
}
