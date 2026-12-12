import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * `cn()` that knows our token utilities. Plain tailwind-merge thinks `text-caption` is a colour
 * and drops it next to `text-muted`; this one knows the type scale, radii,
 * shadows, easings, animations, z-index and duration tokens, so a caller's className always wins.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["display", "h1", "h2", "h3", "body", "caption", "label"],
      radius: ["chip", "control", "card", "panel", "pill"],
      shadow: ["card", "raised", "overlay", "accent"],
      spacing: ["page-x", "section"],
      ease: ["standard", "emphasized", "exit", "spring"],
      animate: ["shimmer", "fade-up", "reveal", "glow", "fade-in", "pop-in", "spring-pop", "slide-in-right", "slide-in-left", "slide-in-bottom", "indeterminate"],
    },
    // z-index and durations are our own @utility classes (Tailwind v4 has no theme namespace for them).
    classGroups: {
      z: [{ z: ["base", "raised", "sticky", "header", "dropdown", "overlay", "modal", "popover", "toast", "tooltip"] }],
      duration: [{ duration: ["fast", "base", "slow"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
