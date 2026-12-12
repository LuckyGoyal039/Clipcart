import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import { PRIVATE_PREFIXES, PUBLIC_PAGES, demoEmbedUrl, pageMetadata, siteUrl } from "./site";

const isPrivate = (p: string) => PRIVATE_PREFIXES.some((prefix) => p === prefix.replace(/\/$/, "") || p.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));

describe("siteUrl", () => {
  it("uses BETTER_AUTH_URL's origin", () => {
    expect(siteUrl({ BETTER_AUTH_URL: "https://clipcart.example/some/path?x=1" }).toString()).toBe("https://clipcart.example/");
  });

  it("falls back to Vercel's production domain, then localhost", () => {
    expect(siteUrl({ VERCEL_PROJECT_PRODUCTION_URL: "clipcart.vercel.app" }).toString()).toBe("https://clipcart.vercel.app/");
    expect(siteUrl({ BETTER_AUTH_URL: "not a url" }).toString()).toBe("http://localhost:3000/");
    expect(siteUrl({}).toString()).toBe("http://localhost:3000/");
  });

  it("ignores non-web schemes", () => {
    expect(siteUrl({ BETTER_AUTH_URL: "javascript:alert(1)" }).toString()).toBe("http://localhost:3000/");
  });
});

describe("sitemap and robots", () => {
  it("lists only public pages, as absolute URLs", () => {
    const urls = sitemap().map((e) => new URL(e.url));
    expect(urls.map((u) => u.pathname)).toEqual(PUBLIC_PAGES.map((p) => p.path));
    for (const u of urls) expect(isPrivate(u.pathname)).toBe(false);
  });

  it("disallows every signed-in route folder", () => {
    // Each folder under app/(app) is a private page; robots.txt must cover all of them.
    const appDir = path.join(__dirname, "..", "app", "(app)");
    const folders = fs.readdirSync(appDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `/${d.name}`);
    expect(folders.length).toBeGreaterThan(0);
    for (const f of folders) expect(isPrivate(f), f).toBe(true);
    const rules = robots().rules;
    expect(Array.isArray(rules) ? rules[0].disallow : rules.disallow).toEqual(PRIVATE_PREFIXES);
  });
});

describe("pageMetadata", () => {
  it("gives a page its canonical path and a full share card", () => {
    const m = pageMetadata({ title: "Leaderboard", description: "d", path: "/leaderboard" });
    expect(m.alternates?.canonical).toBe("/leaderboard");
    expect(m.openGraph).toMatchObject({ title: "Leaderboard · ClipCart", url: "/leaderboard", images: [{ url: "/og.png", width: 1200, height: 630 }] });
    expect(m.twitter).toMatchObject({ card: "summary_large_image", images: [{ url: "/og.png" }] });
  });
});

describe("demoEmbedUrl", () => {
  it("turns YouTube and Loom share links into their players", () => {
    expect(demoEmbedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
    expect(demoEmbedUrl("https://youtu.be/dQw4w9WgXcQ?t=3")).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
    expect(demoEmbedUrl("https://youtube.com/shorts/dQw4w9WgXcQ")).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
    expect(demoEmbedUrl("https://www.loom.com/share/0123456789abcdef0123456789abcdef")).toBe("https://www.loom.com/embed/0123456789abcdef0123456789abcdef");
  });

  it("refuses anything else, so the section stays hidden", () => {
    for (const bad of ["", "   ", "not a url", "http://youtu.be/dQw4w9WgXcQ", "https://evil.example/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=a\"b", "https://www.loom.com/other/abc123456"]) {
      expect(demoEmbedUrl(bad), bad).toBeNull();
    }
  });
});
