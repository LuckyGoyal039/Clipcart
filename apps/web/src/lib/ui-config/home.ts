import { Clapperboard, ImagePlus, Images, Megaphone, MessageCircle, ScanFace, Sparkles, type LucideIcon } from "lucide-react";

/**
 * Where each "make something" entry point goes. ONE map, so moving video into the Create page's tabs is a one-line
 * change here (e.g. video: "/create?tab=video" once that tab exists).
 */
export const MAKE_LINKS = {
  image: "/create",
  video: "/videos/new",
  talking: "/videos/talk",
} as const;

export type HomeAction = {
  id: keyof typeof MAKE_LINKS;
  title: string;
  description: string;
  icon: LucideIcon;
  /** Only shown when this feature is switched on (the (app) layout passes the server's flags down). */
  requires?: "talking";
  testId: string;
};

/** The three big cards at the top of /home. */
export const HOME_ACTIONS: HomeAction[] = [
  { id: "image", title: "Make an image", description: "Your character in any scene, with a face-match score.", icon: ImagePlus, testId: "home-action-image" },
  { id: "video", title: "Make a video", description: "Turn an image or photo into a short clip.", icon: Clapperboard, testId: "home-action-video" },
  {
    id: "talking",
    title: "Make a talking video",
    description: "Type a script; your character says it.",
    icon: MessageCircle,
    requires: "talking",
    testId: "home-action-talking",
  },
];

export type UseCase = {
  id: string;
  title: string;
  description: string;
  href: string;
  icon: LucideIcon;
  /** false: shown as a disabled "Coming soon" card. Flip to true when the feature ships. */
  ready: boolean;
  testId: string;
};

/** The "Use cases" row on /home. Other features in progress switch themselves on here (`ready`). */
export const USE_CASES: UseCase[] = [
  { id: "ad", title: "Create an ad", description: "A product shot with your character.", href: "/create?tab=ad", icon: Megaphone, ready: false, testId: "use-case-ad" },
  { id: "pack", title: "Photoshoot pack", description: "A set of looks in one go.", href: "/create?tab=pack", icon: Images, ready: false, testId: "use-case-pack" },
  { id: "story", title: "Story video", description: "A few scenes stitched into one clip.", href: "/create?tab=story", icon: Sparkles, ready: false, testId: "use-case-story" },
  { id: "face-match", title: "Face match", description: "How close is a picture to your character?", href: "/face-match", icon: ScanFace, ready: false, testId: "use-case-face-match" },
];
