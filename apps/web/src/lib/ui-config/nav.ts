import { Images, Sparkles, Trophy, UserRound, Users, type LucideIcon } from "lucide-react";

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

/** The signed-in app navigation (same items as app-shell.tsx today). AppShell renders it. */
export const APP_NAV: NavConfig = {
  primary: [
    { id: "characters", label: "Characters", href: "/characters", icon: Users },
    { id: "create", label: "Create", href: "/create", icon: Sparkles },
    {
      id: "gallery",
      label: "Gallery",
      href: "/gallery",
      icon: Images,
      // A generation's detail page and the video pages belong to the gallery.
      match: (p) => isUnder(p, "/generations") || isUnder(p, "/videos"),
    },
    { id: "account", label: "Account", href: "/account", icon: UserRound },
  ],
  // Public pages that signed-in people also use.
  secondary: [{ id: "leaderboard", label: "Leaderboard", href: "/leaderboard", icon: Trophy, testId: "nav-leaderboard" }],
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
