/** The nav badge's pending count, shared by the (app) layout and the inbox page. */
import { getContext, setContext } from "svelte";

const KEY = Symbol("inbox-badge");

export class InboxBadge {
  count = $state(0);
  #load: () => Promise<number>;

  constructor(initial: number, load: () => Promise<number>) {
    this.count = initial;
    this.#load = load;
  }

  /** Best effort: offline or signed out keeps the last number. */
  async refresh(): Promise<void> {
    try {
      this.count = await this.#load();
    } catch {
      /* the next poll tries again */
    }
  }
}

export const setInboxBadge = (badge: InboxBadge): InboxBadge => setContext(KEY, badge);
export const useInboxBadge = (): InboxBadge => getContext<InboxBadge>(KEY);
