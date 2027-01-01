import type { InboxItem } from "@brainz/contracts";
import { describe, expect, it } from "vitest";
import { deviceLabel } from "./device-label";
import { ageOf, laterChoices, recommendedOf, splitInbox, vaultLinks } from "./inbox";
import { renderMarkdown } from "./markdown";

const item = (id: string, extra: Partial<InboxItem> = {}, decision = {}): InboxItem => ({
  vaultId: "v",
  decision: { id, title: id, state: "pending", question: id, options: [{ id: "yes", label: "Yes" }], allowFreeText: true, askedBy: "x", askedAt: "2026-12-01T00:00:00.000Z", blocks: [], context: [], urgency: "normal", ...decision },
  ...extra,
});

describe("inbox helpers", () => {
  it("shows ages in the largest useful unit", () => {
    const now = Date.parse("2026-12-10T00:00:00Z");
    const ago = (min: number) => ageOf(new Date(now - min * 60_000).toISOString(), now);
    expect([ago(0), ago(59), ago(60), ago(47 * 60), ago(48 * 60)]).toEqual(["now", "59m", "1h", "47h", "2d"]);
  });

  it("offers this evening only while it is over an hour away", () => {
    const labels = (h: number, m = 0) => laterChoices(new Date(2026, 11, 31, h, m)).map((c) => c.label);
    expect(labels(9)).toEqual(["In 1 hour", "This evening", "Tomorrow"]);
    expect(labels(17, 30)).not.toContain("This evening");
    expect(laterChoices(new Date(2026, 11, 31, 9))[2]!.until).toEqual(new Date(2027, 0, 1, 9));
  });

  it("brings a put-off item back when its time passes", () => {
    const items = [item("a"), item("b", { laterUntil: "2026-12-10T00:00:00.000Z" })];
    const ids = (now: string) => splitInbox(items, Date.parse(now)).waiting.map((i) => i.decision.id);
    expect(ids("2026-12-09T00:00:00Z")).toEqual(["a"]);
    expect(ids("2026-12-11T00:00:00Z")).toEqual(["a", "b"]);
  });

  it("keeps a held item out of the list whatever the time", () => {
    const items = [item("a", { held: true }), item("b")];
    const split = splitInbox(items, Date.parse("2099-01-01T00:00:00Z"));
    expect(split.held.map((i) => i.decision.id)).toEqual(["a"]);
    expect(split.waiting.map((i) => i.decision.id)).toEqual(["b"]);
  });

  it("approves only what has a recommended option", () => {
    expect(recommendedOf(item("a"))).toBeUndefined();
    expect(recommendedOf(item("a", {}, { recommended: "yes" }))?.label).toBe("Yes");
  });

  it("points a note's wiki-links into its vault", () => {
    expect(vaultLinks(renderMarkdown("See [[auth-system]]."), "ui vault")).toContain('href="/v/ui%20vault?focus=auth-system"');
  });

  it("names devices", () => {
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36")).toBe("Chrome on Android");
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148")).toBe("Brainz app on iPhone");
    expect(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:131.0) Gecko/20100101 Firefox/131.0")).toBe("Firefox on Mac");
  });
});
