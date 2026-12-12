/**
 * The Create page's tabs (/create?tab=…). One entry per kind of thing you can make; the page renders the
 * enabled ones in this order and falls back to the first enabled tab for an unknown or disabled `?tab=`.
 * Add a new kind (Story, Ad, Pack…) here, then map its id to a panel in app/(app)/create/page.tsx.
 */

/** Server switches the browser knows about (the (app) layout passes only these booleans down). */
export type CreateFlags = { video: boolean; talking: boolean };

export type CreateTab = {
  id: string;
  label: string;
  /** Shown only when this returns true. */
  enabled: (f: CreateFlags) => boolean;
  testId: string;
};

export const CREATE_TABS: CreateTab[] = [
  { id: "image", label: "Image", enabled: () => true, testId: "create-tab-image" },
  { id: "video", label: "Video", enabled: (f) => f.video, testId: "create-tab-video" },
  { id: "talking", label: "Talking", enabled: (f) => f.talking, testId: "create-tab-talking" },
  { id: "pack", label: "Photoshoot pack", enabled: () => true, testId: "create-tab-pack" },
];

export const DEFAULT_CREATE_TAB = "image";

/**
 * The tabs to show, and the one `?tab=` picks (unknown: the first shown). `off`: the requested tab exists but is
 * switched off, so the page shows that tab's "turned off" notice instead of quietly opening another tab.
 */
export function createTabs(flags: CreateFlags, requested: string | null): { tabs: CreateTab[]; active: string; off: boolean } {
  const tabs = CREATE_TABS.filter((t) => t.enabled(flags));
  const off = !tabs.some((t) => t.id === requested) && CREATE_TABS.some((t) => t.id === requested);
  const active = off ? requested! : (tabs.find((t) => t.id === requested)?.id ?? tabs[0]?.id ?? DEFAULT_CREATE_TAB);
  return { tabs, active, off };
}

/** The /create URL an old page (/videos/new, /videos/talk) redirects to: its tab, plus the old query's source ids. */
export function createRedirect(tab: string, query: Record<string, string | string[] | undefined>): string {
  const q = new URLSearchParams({ tab });
  for (const k of ["generationId", "imageId", "characterId", "photoId"]) {
    const v = query[k];
    const one = Array.isArray(v) ? v[0] : v;
    if (one) q.set(k, one);
  }
  return `/create?${q}`;
}
