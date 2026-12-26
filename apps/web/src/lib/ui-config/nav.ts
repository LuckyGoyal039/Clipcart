import { Clapperboard, House, Images, Sparkles, Trophy, Users, type LucideIcon } from "lucide-react";

export type NavItem = {
  id: string;
  label: string;
  href: string;
  icon: LucideIcon;
  /** Extra paths that also light this item up (e.g. the gallery for /generations/123). */
  match?: (path: string) => boolean;
  testId?: string;
};

export type NavConfig = { primary: NavItem[]; secondary?: NavItem[] };

/** Where people land after signing in (the auth form, the (auth) layout and Google sign-in all use it). */
export const HOME_HREF = "/home";
/** The signed-in person's own page (name, photo, Google sign-in, delete account). Opened from the avatar menu. */
export const PROFILE_HREF = "/profile";

/**
 * The signed-in app navigation. AppShell renders it: the five places people work in (Videos: the list and "New video",
 * a whole video made from a written story).
 * The system design page (/how-it-works) is for recruiters, so it is linked from the public pages only.
 * Account lives in the avatar menu (Profile); the public leaderboard is linked from the landing page.
 */
export const APP_NAV: NavConfig = {
  primary: [
    { id: "home", label: "Home", href: HOME_HREF, icon: House, testId: "nav-home" },
    // The ad maker (/ad) is a kind of creating.
    { id: "create", label: "Create", href: "/create", icon: Sparkles, match: (p) => isUnder(p, "/ad"), testId: "nav-create" },
    { id: "characters", label: "Characters", href: "/characters", icon: Users, testId: "nav-characters" },
    { id: "videos", label: "Videos", href: "/videos", icon: Clapperboard, match: (p) => isUnder(p, "/story"), testId: "nav-videos" },
    {
      id: "gallery",
      label: "Gallery",
      href: "/gallery",
      icon: Images,
      // A generation's detail page belongs to the gallery (the video pages have their own item).
      match: (p) => isUnder(p, "/generations"),
      testId: "nav-gallery",
    },
  ],
};

/** Links in the public header (landing page, leaderboard); no login needed. */
export const PUBLIC_NAV: NavConfig = {
  primary: [{ id: "leaderboard", label: "Leaderboard", href: "/leaderboard", icon: Trophy, testId: "public-nav-leaderboard" }],
};

/** True when `path` is `href` itself or a page under it (segment-aware: /characters-old is not /characters). */
export function isUnder(path: string, href: string): boolean {
  const clean = (s: string) => (s.length > 1 ? s.replace(/\/+$/, "") : s);
  const p = clean(path.split(/[?#]/)[0] || "/");
  const h = clean(href);
  if (h === "/") return p === "/";
  return p === h || p.startsWith(`${h}/`);
}

/** The id of the active item for a path: the longest matching href wins, then custom matchers. */
export function activeNavId(config: NavConfig, path: string): string | null {
  const all = [...config.primary, ...(config.secondary ?? [])];
  const byHref = all.filter((i) => isUnder(path, i.href)).sort((a, b) => b.href.length - a.href.length)[0];
  if (byHref) return byHref.id;
  return all.find((i) => i.match?.(path))?.id ?? null;
}
