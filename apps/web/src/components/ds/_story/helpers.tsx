import type { ReactNode } from "react";

/** Story-only layout helpers. */
export function Row({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {label && <span className="w-24 shrink-0 font-mono text-caption text-muted">{label}</span>}
      {children}
    </div>
  );
}

export function Stack({ children, gap = "gap-4" }: { children: ReactNode; gap?: string }) {
  return <div className={`flex flex-col ${gap}`}>{children}</div>;
}

export const isDark = () => document.documentElement.classList.contains("dark");

/** Long unbroken text for overflow states. */
export const LONG = "Supercalifragilisticexpialidocious_".repeat(6);

/** An offline placeholder "photo" (SVG data URI), so stories never hit the network. */
export function samplePhoto(seed = 0, w = 512, h = 512) {
  const hues = [18, 200, 280, 140, 40, 330];
  const a = hues[seed % hues.length];
  const b = (a + 60) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${a} 60% 55%)"/><stop offset="1" stop-color="hsl(${b} 50% 25%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><ellipse cx="${w / 2}" cy="${h * 0.42}" rx="${w * 0.17}" ry="${h * 0.21}" fill="hsl(${a} 30% 80% / .55)"/><rect x="${w * 0.25}" y="${h * 0.68}" width="${w * 0.5}" height="${h * 0.4}" rx="${w * 0.2}" fill="hsl(${a} 30% 80% / .4)"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Finds a CSS rule in the page's stylesheets (through @layer / @media blocks). Synthetic
 * user-event hovers do not trigger CSS :hover, so hover styles are asserted on the rule itself.
 */
export function findCssRule(match: (r: CSSStyleRule) => boolean): CSSStyleRule | undefined {
  const walk = (rules: CSSRuleList): CSSStyleRule | undefined => {
    for (const r of Array.from(rules)) {
      if (r instanceof CSSStyleRule && match(r)) return r;
      const inner = (r as CSSGroupingRule).cssRules ?? (r instanceof CSSStyleRule ? r.cssRules : undefined);
      if (inner) {
        const hit = walk(inner);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const hit = walk(sheet.cssRules);
      if (hit) return hit;
    } catch {
      // cross-origin sheet
    }
  }
  return undefined;
}

/** The hover rule that swaps `.text-subtle` to `--fg-muted` inside an element with `cls`. */
export function subtleToMutedOnHover(cls: string) {
  return findCssRule((r) => {
    const sel = r.selectorText;
    return sel.includes(":hover") && sel.includes("text-subtle") && sel.includes(CSS.escape(cls).slice(0, 12)) && /--fg-muted|--color-muted/.test(r.cssText);
  });
}

/** "rgb(…)" / "rgba(…)" (what getComputedStyle returns) → WCAG contrast against another. */
export { contrast as cssContrast } from "../../../styles/tokens/color";
