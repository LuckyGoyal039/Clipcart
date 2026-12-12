/**
 * Site-wide facts for metadata, robots.txt and the sitemap: the name, the one-line pitch, the public
 * origin and the public pages. Server-only use (it reads process.env), but no secrets.
 */
import type { Metadata } from "next";

export const SITE_NAME = "ClipCart";
export const SITE_TAGLINE = "Consistent-face AI images and videos";
export const SITE_DESCRIPTION =
  "ClipCart makes AI images and short videos that keep one person's face, and scores every image for how well the face matched.";

/** The share card in public/ (1200x630), used by Open Graph and Twitter / X. */
export const OG_IMAGE = { url: "/og.png", width: 1200, height: 630, alt: "ClipCart: same face, any scene, with a face-match score on every image" };

/**
 * Pages anyone can open without signing in. Only these go into the sitemap; everything else
 * (the studio, gallery, account, API) is private and disallowed in robots.txt.
 */
export const PUBLIC_PAGES = [
  { path: "/", priority: 1 },
  { path: "/how-it-works", priority: 0.9 },
  { path: "/leaderboard", priority: 0.8 },
  { path: "/sign-up", priority: 0.5 },
  { path: "/sign-in", priority: 0.3 },
] as const;

/** The public source code (GitHub). */
export const REPO_URL = "https://github.com/LuckyGoyal039/Clipcart";

/** Who built ClipCart, for the /how-it-works (system design) page. LinkedIn: empty = the button is hidden. */
export const AUTHOR = {
  name: "Lucky Goyal",
  email: "luckygoyalconnect@gmail.com",
  linkedinUrl: "" as string,
};

/**
 * The 2-minute demo recording: a YouTube or Loom share link. Empty = the landing page hides the
 * "Watch the 2-minute demo" section. Paste the share URL here once the video exists.
 */
export const DEMO_VIDEO_URL = "" as string;

/**
 * The embeddable player URL for a YouTube or Loom share link, or null (unknown host, bad id, empty).
 * Only these two hosts are allowed, so the constant can never frame an arbitrary page.
 */
export function demoEmbedUrl(shareUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(shareUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.replace(/^www\./, "");
  const id = (s: string | null | undefined) => (s && /^[A-Za-z0-9_-]{6,64}$/.test(s) ? s : null);
  let yt: string | null = null;
  if (host === "youtu.be") yt = id(url.pathname.split("/")[1]);
  else if (host === "youtube.com" || host === "m.youtube.com") {
    const [first, second] = url.pathname.split("/").filter(Boolean);
    yt = first === "watch" ? id(url.searchParams.get("v")) : first === "embed" || first === "shorts" ? id(second) : null;
  }
  if (yt) return `https://www.youtube-nocookie.com/embed/${yt}`;
  if (host === "loom.com") {
    const [first, second] = url.pathname.split("/").filter(Boolean);
    const loom = first === "share" || first === "embed" ? id(second) : null;
    if (loom) return `https://www.loom.com/embed/${loom}`;
  }
  return null;
}

/** Signed-in areas and machine endpoints: kept out of search results. */
export const PRIVATE_PREFIXES = [
  "/api/",
  "/account",
  "/ad",
  "/characters",
  "/connect-google",
  "/create",
  "/face-match",
  "/gallery",
  "/generations",
  "/home",
  "/oauth-error",
  "/profile",
  "/story",
  "/videos",
];

/**
 * The public origin (absolute links in the sitemap and share cards). BETTER_AUTH_URL is that origin
 * already; Vercel's production domain is the fallback, then localhost.
 */
export function siteUrl(source: Record<string, string | undefined> = process.env): URL {
  const vercel = source.VERCEL_PROJECT_PRODUCTION_URL;
  for (const candidate of [source.BETTER_AUTH_URL, vercel ? `https://${vercel}` : undefined]) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" || url.protocol === "http:") return new URL(url.origin);
    } catch {
      // Not a URL: try the next one.
    }
  }
  return new URL("http://localhost:3000");
}

/** The share card's title and text (Open Graph and Twitter / X) for a page. */
export function shareMetadata({ title, description, path }: { title?: string; description: string; path?: string }): Metadata {
  const shareTitle = title ? `${title} · ${SITE_NAME}` : `${SITE_NAME}: ${SITE_TAGLINE}`;
  return {
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en_US", ...(path ? { url: path } : {}), title: shareTitle, description, images: [OG_IMAGE] },
    twitter: { card: "summary_large_image", title: shareTitle, description, images: [OG_IMAGE] },
  };
}

/**
 * Title, description, canonical link and share card for one public page. Open Graph and Twitter
 * objects replace (not merge with) the parent's, so each page gets the full set here.
 */
export function pageMetadata({ title, description, path }: { title?: string; description: string; path: string }): Metadata {
  return {
    ...(title ? { title } : {}),
    description,
    alternates: { canonical: path },
    ...shareMetadata({ title, description, path }),
  };
}
