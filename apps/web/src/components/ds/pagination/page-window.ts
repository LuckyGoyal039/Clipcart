/** Page numbers to show: first, last, current ± siblings, with "gap" markers. Pure (unit-tested). */
export type PageItem = number | "gap";

export function pageWindow(page: number, pageCount: number, siblings = 1): PageItem[] {
  const count = Math.max(0, Math.floor(pageCount));
  if (count === 0) return [];
  const cur = Math.min(Math.max(1, Math.floor(page) || 1), count);
  const set = new Set<number>([1, count]);
  for (let p = cur - siblings; p <= cur + siblings; p++) if (p >= 1 && p <= count) set.add(p);
  const pages = [...set].sort((a, b) => a - b);
  const out: PageItem[] = [];
  pages.forEach((p, i) => {
    if (i > 0) {
      const gap = p - pages[i - 1];
      if (gap === 2) out.push(p - 1);
      else if (gap > 2) out.push("gap");
    }
    out.push(p);
  });
  return out;
}
