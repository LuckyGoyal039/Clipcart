import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contrast, parseColor } from "./color";
import { PAIRS } from "./pairs";
import { readBlocks, resolveVar, themeVars, varsOf } from "./parse";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const read = (p: string) => fs.readFileSync(path.join(here, p), "utf8");
const semantic = read("semantic.css");
const palette = read("palette.css");
const scales = read("scales.css");
const globals = read("../../app/globals.css");

describe("token files", () => {
  it("parse: the semantic file has a light and a dark block", () => {
    const t = themeVars(semantic);
    expect(Object.keys(t.light).length).toBeGreaterThan(50);
    expect(t.dark["--fg-subtle"]).toBe("#8a8998");
  });

  it("drift: globals.css imports the tokens and defines no token vars or utilities of its own", () => {
    expect(globals).toMatch(/@import\s+"\.\.\/styles\/tokens\/index\.css";/);
    const g = themeVars(globals);
    expect({ ...g.light, ...g.dark }).toEqual({});
    expect(readBlocks(globals).filter((b) => b.path.at(-1)?.startsWith("@theme"))).toEqual([]);
  });

  it("utilities: every semantic --color-* points at a var that exists in both themes", () => {
    const s = Object.assign({}, ...readBlocks(semantic).filter((b) => b.path.at(-1) === "@theme inline").map((b) => b.vars));
    const t = themeVars(semantic);
    const missing = Object.entries(s as Record<string, string>)
      .map(([k, v]) => [k, /^var\((--[\w-]+)\)$/.exec(v)?.[1]] as const)
      .filter(([, ref]) => !ref || !(ref in t.light) || !(ref in t.dark))
      .map(([k]) => k);
    expect(missing).toEqual([]);
  });

  it("palette: 7 scales x 11 shades, all valid colours, lightness falls from 50 to 950", () => {
    const vars = varsOf(palette, "@theme");
    const scalesNames = ["brand", "gold", "ink", "success", "warning", "danger", "info"];
    const steps = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
    for (const s of scalesNames) {
      let prev = Infinity;
      for (const st of steps) {
        const v = vars[`--color-${s}-${st}`];
        expect(v, `--color-${s}-${st}`).toBeDefined();
        expect(parseColor(v), v).not.toBeNull();
        const l = Number(/oklch\(([\d.]+)/.exec(v)?.[1]);
        expect(l, `${s}-${st} lightness`).toBeLessThan(prev);
        prev = l;
      }
    }
  });

  it("palette anchors keep today's colours", () => {
    const vars = varsOf(palette, "@theme");
    const hex = (n: string) => {
      const c = parseColor(vars[n])!;
      return [c.r, c.g, c.b].map((x) => Math.round(x));
    };
    expect(hex("--color-brand-700")).toEqual([187, 63, 13]);
    expect(hex("--color-brand-400")).toEqual([255, 106, 61]);
    expect(hex("--color-ink-950")).toEqual([8, 8, 11]);
  });

  it("scales: z-index and duration tokens each have a utility", () => {
    const root = varsOf(scales, ":root");
    const z = Object.keys(root).filter((k) => k.startsWith("--z-"));
    const d = Object.keys(root).filter((k) => k.startsWith("--duration-"));
    expect(z.length).toBeGreaterThanOrEqual(8);
    expect(d.length).toBe(3);
    for (const k of [...z, ...d]) {
      const name = k.slice(2);
      expect(scales, `@utility ${name}`).toMatch(new RegExp(`@utility ${name} \\{[^}]*var\\(${k}\\)`));
    }
    const order = z.map((k) => Number(root[k]));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("contrast", () => {
  const t = themeVars(semantic);
  for (const theme of ["light", "dark"] as const) {
    it.each(PAIRS.map((p) => [`${p.fg} on ${p.bg}`, p] as const))(`${theme}: %s`, (_n, p) => {
      const fg = resolveVar(t[theme], p.fg);
      const bg = resolveVar(t[theme], p.bg);
      expect(fg, p.fg).toBeDefined();
      expect(bg, p.bg).toBeDefined();
      const ratio = contrast(fg!, bg!);
      expect(ratio, `${theme} ${p.fg} ${fg} on ${p.bg} ${bg}`).toBeGreaterThanOrEqual(p.min);
    });
  }
});
