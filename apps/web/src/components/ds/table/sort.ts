/** Pure sorting for Table (unit-tested in sort.test.ts). */
export type SortDirection = "asc" | "desc";
export type SortState = { columnId: string; direction: SortDirection };
export type SortValue = number | string | null | undefined;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function isMissing(v: SortValue) {
  return v === null || v === undefined || (typeof v === "number" && Number.isNaN(v));
}

/** Compares two sort values ascending. Missing values are NOT handled here (see sortRows). */
export function compareValues(a: Exclude<SortValue, null | undefined>, b: Exclude<SortValue, null | undefined>): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a), String(b));
}

/**
 * Stable sort by one column. Missing values (null / undefined / NaN) always go last, in both
 * directions, and keep their original order. Returns a new array; never mutates `rows`.
 */
export function sortRows<T>(rows: readonly T[], getValue: ((row: T) => SortValue) | undefined, direction: SortDirection): T[] {
  if (!getValue) return [...rows];
  const sign = direction === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, v: getValue(row) }))
    .sort((x, y) => {
      const mx = isMissing(x.v);
      const my = isMissing(y.v);
      if (mx || my) return mx === my ? x.index - y.index : mx ? 1 : -1;
      const c = compareValues(x.v as string | number, y.v as string | number) * sign;
      return c !== 0 ? c : x.index - y.index;
    })
    .map((e) => e.row);
}

/** What a header click does: a new column starts at its first direction; the same column flips. */
export function nextSort(current: SortState | undefined, columnId: string, firstDirection: SortDirection = "asc"): SortState {
  if (!current || current.columnId !== columnId) return { columnId, direction: firstDirection };
  return { columnId, direction: current.direction === "asc" ? "desc" : "asc" };
}

/** aria-sort value for a header cell. */
export function ariaSort(current: SortState | undefined, columnId: string): "ascending" | "descending" | "none" {
  if (!current || current.columnId !== columnId) return "none";
  return current.direction === "asc" ? "ascending" : "descending";
}
