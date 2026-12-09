import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "@playwright/test";

const AXE = path.resolve(__dirname, "../../../../../node_modules/.pnpm/axe-core@4.14.1/node_modules/axe-core/axe.min.js");
export const axeAvailable = () => fs.existsSync(AXE);

export type AxeViolation = { id: string; impact: string | null; help: string; nodes: { target: string[]; failureSummary?: string }[] };

/** Runs axe (WCAG 2.0/2.1 A+AA + best practice) and returns serious/critical violations. */
export async function seriousAxe(page: Page, opts: { include?: string } = {}): Promise<AxeViolation[]> {
  await page.addScriptTag({ path: AXE });
  const res = await page.evaluate(async (include) => {
    // @ts-expect-error injected
    const r = await window.axe.run(include ? { include: [include] } : document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] },
      resultTypes: ["violations"],
    });
    return r.violations.map((v: AxeViolation) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 6).map((n) => ({ target: n.target, failureSummary: n.failureSummary })),
    }));
  }, opts.include ?? null);
  return (res as AxeViolation[]).filter((v) => v.impact === "serious" || v.impact === "critical");
}

export const fmtAxe = (v: AxeViolation[]) => v.map((x) => `${x.id} (${x.impact}): ${x.help} -> ${x.nodes.map((n) => n.target.join(" ")).join(", ")}`).join("\n");

export async function setTheme(context: BrowserContext, baseURL: string, theme: "light" | "dark") {
  await context.addCookies([{ name: "clipcart-theme", value: theme, url: baseURL }]);
}

export const isDark = (page: Page) => page.evaluate(() => document.documentElement.classList.contains("dark"));

export const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => {
    if (document.documentElement.scrollWidth <= window.innerWidth) return true;
    return Array.from(document.querySelectorAll<HTMLElement>("body *"))
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
      .slice(-5)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 80)} right=${Math.round(el.getBoundingClientRect().right)}`)
      .join(" | ");
  });

/** Collects console errors and page errors (uncaught exceptions). */
export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

/** Scrolls the whole page so lazy images load. */
export async function scrollThrough(page: Page) {
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 500) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 30));
    }
    window.scrollTo(0, 0);
  });
}

/** WCAG contrast of two rgb() strings (alpha composited over `under`). */
export function contrastIn(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const parse = (s: string) => {
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) {
        // color(srgb r g b / a) or oklch etc.: let the canvas normalise it
        const c = document.createElement("canvas").getContext("2d")!;
        c.fillStyle = s;
        const n = c.fillStyle as string;
        if (n.startsWith("#")) return [parseInt(n.slice(1, 3), 16), parseInt(n.slice(3, 5), 16), parseInt(n.slice(5, 7), 16), 1];
        const mm = n.match(/rgba?\(([^)]+)\)/)!;
        const p = mm[1].split(/[ ,/]+/).filter(Boolean).map(Number);
        return [p[0], p[1], p[2], p[3] ?? 1];
      }
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p[3] ?? 1];
    };
    const over = (top: number[], under: number[]) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
    const lum = (c: number[]) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a: number[], b: number[]) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    const els = Array.from(document.querySelectorAll<HTMLElement>(sel));
    return els.map((el) => {
      const fg = parse(getComputedStyle(el).color);
      const bg = parse(getComputedStyle(el).backgroundColor);
      // Worst case over any image: composite the translucent badge over pure white and pure black.
      const onWhite = over(bg, [255, 255, 255, 1]);
      const onBlack = over(bg, [0, 0, 0, 1]);
      return {
        text: el.textContent?.trim() ?? "",
        color: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor,
        min: Math.min(ratio(over(fg, onWhite), onWhite), ratio(over(fg, onBlack), onBlack)),
      };
    });
  }, selector);
}

/** True when the focused element shows a visible focus indicator (outline or box-shadow ring). */
export const focusVisible = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return { ok: false, what: "nothing focused" };
    const cs = getComputedStyle(el);
    const outline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
    const ring = cs.boxShadow && cs.boxShadow !== "none";
    return { ok: !!(outline || ring), what: `${el.tagName.toLowerCase()}[${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40)}] outline=${cs.outlineStyle} ${cs.outlineWidth} shadow=${cs.boxShadow.slice(0, 60)}` };
  });
