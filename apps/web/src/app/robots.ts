import type { MetadataRoute } from "next";
import { PRIVATE_PREFIXES, siteUrl } from "@/lib/site";

/** Crawlers may read the public pages; the signed-in app and the API are off limits. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: PRIVATE_PREFIXES },
    sitemap: new URL("/sitemap.xml", siteUrl()).toString(),
  };
}
