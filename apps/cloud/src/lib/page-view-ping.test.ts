import { afterEach, describe, expect, it, vi } from "vitest";
import { navPingBody, pingPageView } from "./page-view-ping";

type Nav = Parameters<typeof navPingBody>[0];

const at = (path: string, id: string | null) => ({
  url: new URL(`https://brainz.brownmatter.ai${path}`),
  route: { id },
  params: {},
});

function nav(type: Nav["type"], from: ReturnType<typeof at> | null, to: ReturnType<typeof at> | null): Nav {
  return { type, from, to } as Nav;
}

describe("navPingBody", () => {
  it("sends the new page's route id and status, never its path", () => {
    const body = navPingBody(nav("link", at("/dashboard", "/(app)/dashboard"), at("/v/acme-secret/board", "/(app)/v/[slug]/board")), 200);
    expect(JSON.parse(body ?? "")).toEqual({ route: "/(app)/v/[slug]/board", status: 200 });
    expect(body).not.toContain("acme-secret");
  });

  it("counts back/forward and goto page changes", () => {
    for (const type of ["popstate", "goto", "form"] as const) {
      expect(navPingBody(nav(type, at("/a", "/a"), at("/b", "/b")), 200), type).not.toBeNull();
    }
  });

  it("skips the first load, same-path changes and unmatched routes", () => {
    expect(navPingBody(nav("enter", null, at("/dashboard", "/(app)/dashboard")), 200)).toBeNull();
    expect(navPingBody(nav("goto", at("/v/a/graph", "/(app)/v/[slug]"), at("/v/a/graph?focus=x", "/(app)/v/[slug]")), 200)).toBeNull();
    expect(navPingBody(nav("link", at("/docs", "/docs"), at("/docs#top", "/docs")), 200)).toBeNull();
    expect(navPingBody(nav("link", at("/a", "/a"), at("/nope", null)), 404)).toBeNull();
    expect(navPingBody(nav("link", at("/a", "/a"), null), 200)).toBeNull();
  });
});

describe("pingPageView", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("beacons the body to /_pv", () => {
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });
    pingPageView(nav("link", at("/a", "/a"), at("/login", "/login")), 200);
    expect(sendBeacon).toHaveBeenCalledWith("/_pv", JSON.stringify({ route: "/login", status: 200 }));
  });

  it("never throws without beacon support or when it fails", () => {
    vi.stubGlobal("navigator", {});
    expect(() => pingPageView(nav("link", at("/a", "/a"), at("/login", "/login")), 200)).not.toThrow();
    vi.stubGlobal("navigator", {
      sendBeacon: () => {
        throw new Error("blocked");
      },
    });
    expect(() => pingPageView(nav("link", at("/a", "/a"), at("/login", "/login")), 200)).not.toThrow();
  });
});
