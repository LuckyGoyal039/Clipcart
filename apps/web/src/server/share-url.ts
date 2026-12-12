import { siteUrl } from "@/lib/site";

/** The absolute public link (/s/{token}) of a shared generation or video; null when it is not shared. */
export const shareUrlOf = (token: string | null | undefined): string | null =>
  token ? new URL(`/s/${token}`, siteUrl()).toString() : null;
