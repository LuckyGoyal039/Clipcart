/**
 * Minimal CSS custom-property reader for our own token files (not a general CSS parser).
 * Walks the braces, remembers the selector path, and records every `--name: value;` it meets.
 */
export type Block = { path: string[]; vars: Record<string, string> };

export function readBlocks(css: string): Block[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: Block[] = [];
  const stack: Block[] = [];
  let buf = "";
  for (const ch of src) {
    if (ch === "{") {
      const b: Block = { path: [...(stack.at(-1)?.path ?? []), buf.trim()], vars: {} };
      blocks.push(b);
      stack.push(b);
      buf = "";
    } else if (ch === "}" || ch === ";") {
      const m = /^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(buf);
      if (m && stack.length) stack.at(-1)!.vars[m[1]] = m[2].replace(/\s+/g, " ");
      buf = "";
      if (ch === "}") stack.pop();
    } else buf += ch;
  }
  return blocks;
}

/** Merged vars of every block whose innermost selector matches. */
export function varsOf(css: string, selector: string): Record<string, string> {
  return Object.assign({}, ...readBlocks(css).filter((b) => b.path.at(-1) === selector).map((b) => b.vars));
}

export type Theme = "light" | "dark";

/** Light = `:root`; dark = `:root` overridden by `.dark` (the cascade the browser applies). */
export function themeVars(css: string): Record<Theme, Record<string, string>> {
  const light = varsOf(css, ":root");
  return { light, dark: { ...light, ...varsOf(css, ".dark") } };
}

/** Follows `var(--x)` references (no fallbacks needed in our files). */
export function resolveVar(vars: Record<string, string>, name: string, depth = 0): string | undefined {
  const v = vars[name];
  if (v === undefined || depth > 10) return v;
  const m = /^var\((--[\w-]+)\)$/.exec(v);
  return m ? resolveVar(vars, m[1], depth + 1) : v;
}
