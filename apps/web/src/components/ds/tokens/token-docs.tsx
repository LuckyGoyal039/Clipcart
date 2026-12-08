/** Shared bits for the Tokens/* Storybook pages. Values come from the token CSS itself (?raw). */
import type { ReactNode } from "react";
import paletteCss from "../../../styles/tokens/palette.css?raw";
import scalesCss from "../../../styles/tokens/scales.css?raw";
import semanticCss from "../../../styles/tokens/semantic.css?raw";
import { contrast, parseColor } from "../../../styles/tokens/color";
import { readBlocks, resolveVar, themeVars, varsOf } from "../../../styles/tokens/parse";

export const palette = varsOf(paletteCss, "@theme");
export const semantic = themeVars(semanticCss);
export const semanticUtilities = Object.assign(
  {},
  ...readBlocks(semanticCss)
    .filter((b) => b.path.at(-1) === "@theme inline")
    .map((b) => b.vars),
) as Record<string, string>;
export const scaleTheme = varsOf(scalesCss, "@theme");
export const scaleRoot = varsOf(scalesCss, ":root");

export const SCALES = ["brand", "gold", "ink", "success", "warning", "danger", "info"] as const;
export const STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const;

export function ratio(fg: string, bg: string) {
  const r = contrast(fg, bg);
  return Number.isFinite(r) ? r : null;
}

export function resolved(theme: "light" | "dark", name: string) {
  return resolveVar(semantic[theme], name) ?? "";
}

export function isOpaqueColour(v: string) {
  const c = parseColor(v);
  return !!c && c.a === 1;
}

export function Page({ title, intro, children }: { title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <div className="max-w-5xl space-y-6 text-fg">
      <header className="space-y-1">
        <h1 className="text-h1">{title}</h1>
        <p className="max-w-2xl text-body text-muted">{intro}</p>
      </header>
      {children}
    </div>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3" aria-label={title}>
      <h2 className="text-h3">{title}</h2>
      {children}
    </section>
  );
}

/** "4.52 AA" style badge for a ratio and the minimum it must reach. */
export function RatioTag({ value, min }: { value: number | null; min: number }) {
  if (value == null) return <span className="font-mono text-caption text-muted">n/a</span>;
  const pass = value >= min;
  return (
    <span className={`font-mono text-caption tabular-nums ${pass ? "text-ok" : "text-bad"}`}>
      {value.toFixed(2)} {pass ? "pass" : "fail"}
    </span>
  );
}
