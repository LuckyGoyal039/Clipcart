import type { MetadataRoute } from "next";
import { PUBLIC_PAGES, siteUrl } from "@/lib/site";

/** Public pages only (landing, leaderboard, sign-up, sign-in). Private routes never appear here. */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();
  return PUBLIC_PAGES.map((p) => ({ url: new URL(p.path, base).toString(), changeFrequency: "weekly", priority: p.priority }));
}
