import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * `cn()` that knows our token utilities. Plain tailwind-merge thinks `text-caption` is a colour
 * and drops it next to `text-muted`; this one knows the type scale, radii and shadows.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["display", "h1", "h2", "h3", "body", "caption", "label"],
      radius: ["chip", "control", "card", "panel", "pill"],
      shadow: ["card", "raised", "overlay", "accent"],
      spacing: ["page-x", "section"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
