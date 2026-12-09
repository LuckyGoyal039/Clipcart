import { describe, expect, it } from "vitest";
import { activeNavId, APP_NAV, isUnder, PUBLIC_NAV, type NavConfig } from "./nav";

describe("isUnder", () => {
  it.each([
    ["/characters", "/characters", true],
    ["/characters/", "/characters", true],
    ["/characters/abc", "/characters", true],
    ["/characters?x=1", "/characters", true],
    ["/characters-old", "/characters", false],
    ["/", "/", true],
    ["/studio", "/", false],
    ["", "/", true],
  ])("%s under %s → %s", (path, href, want) => {
    expect(isUnder(path, href)).toBe(want);
  });
});

describe("activeNavId", () => {
  it("matches by href, including nested pages", () => {
    expect(activeNavId(APP_NAV, "/characters/123/edit")).toBe("characters");
    expect(activeNavId(APP_NAV, "/create")).toBe("create");
    expect(activeNavId(APP_NAV, "/generations-archive")).toBeNull();
  });
  it("uses custom matchers (gallery also owns /generations/*)", () => {
    expect(activeNavId(APP_NAV, "/generations/42")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/generations")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/videos")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/videos/42")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/videos/new?imageId=1")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/videos-old")).toBeNull();
  });
  it("returns null when nothing matches", () => {
    expect(activeNavId(APP_NAV, "/sign-in")).toBeNull();
  });
  it("prefers the longest href", () => {
    const cfg: NavConfig = {
      primary: [
        { id: "a", label: "A", href: "/a", icon: APP_NAV.primary[0].icon },
        { id: "ab", label: "AB", href: "/a/b", icon: APP_NAV.primary[0].icon },
      ],
    };
    expect(activeNavId(cfg, "/a/b/c")).toBe("ab");
    expect(activeNavId(cfg, "/a/x")).toBe("a");
  });
  it("handles an empty config", () => {
    expect(activeNavId({ primary: [] }, "/anything")).toBeNull();
  });
  it("has unique ids and hrefs", () => {
    const all = [...APP_NAV.primary, ...(APP_NAV.secondary ?? [])];
    for (const key of ["id", "href"] as const) expect(new Set(all.map((i) => i[key])).size).toBe(all.length);
  });
});

describe("leaderboard links", () => {
  it("the public leaderboard is in the app nav (secondary) and the public header", () => {
    expect(activeNavId(APP_NAV, "/leaderboard")).toBe("leaderboard");
    expect(activeNavId(APP_NAV, "/leaderboard?run=abc")).toBe("leaderboard");
    expect(APP_NAV.secondary?.map((i) => i.href)).toEqual(["/leaderboard"]);
    expect(PUBLIC_NAV.primary.map((i) => [i.href, i.label])).toEqual([["/leaderboard", "Leaderboard"]]);
    expect(activeNavId(PUBLIC_NAV, "/")).toBeNull();
  });
});
