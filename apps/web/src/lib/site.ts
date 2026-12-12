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
  { path: "/leaderboard", priority: 0.8 },
  { path: "/sign-up", priority: 0.5 },
  { path: "/sign-in", priority: 0.3 },
] as const;

/** Signed-in areas and machine endpoints: kept out of search results. */
export const PRIVATE_PREFIXES = [
  "/api/",
  "/account",
  "/characters",
  "/connect-google",
  "/create",
  "/gallery",
  "/generations",
  "/home",
  "/oauth-error",
  "/profile",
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
