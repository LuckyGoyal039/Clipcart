import { describe, expect, it } from "vitest";
import { ariaSort, nextSort, sortRows } from "./sort";

type R = { id: string; score: number | null; name: string };
const rows: R[] = [
  { id: "a", score: 0.4, name: "beta" },
  { id: "b", score: null, name: "Alpha" },
  { id: "c", score: 0.9, name: "alpha" },
  { id: "d", score: 0.4, name: "gamma 10" },
  { id: "e", score: NaN, name: "gamma 9" },
  { id: "f", score: 0.1, name: "" },
];
const ids = (xs: R[]) => xs.map((r) => r.id).join("");

describe("sortRows", () => {
  it("sorts numbers ascending and descending, nulls/NaN last in both", () => {
    expect(ids(sortRows(rows, (r) => r.score, "asc"))).toBe("fadcbe");
    expect(ids(sortRows(rows, (r) => r.score, "desc"))).toBe("cadfbe");
  });
  it("is stable for ties (a before d in both directions)", () => {
    const asc = ids(sortRows(rows, (r) => r.score, "asc"));
    const desc = ids(sortRows(rows, (r) => r.score, "desc"));
    expect(asc.indexOf("a")).toBeLessThan(asc.indexOf("d"));
    expect(desc.indexOf("a")).toBeLessThan(desc.indexOf("d"));
  });
  it("compares strings case-insensitively with natural numbers (9 before 10)", () => {
    expect(ids(sortRows(rows, (r) => r.name, "asc"))).toBe("fbcaed");
  });
  it("does not mutate the input and handles empty / single / no getter", () => {
    const copy = [...rows];
    sortRows(rows, (r) => r.score, "desc");
    expect(rows).toEqual(copy);
    expect(sortRows([], (r: R) => r.score, "asc")).toEqual([]);
    expect(sortRows([rows[0]], (r) => r.score, "asc")).toEqual([rows[0]]);
    expect(ids(sortRows(rows, undefined, "asc"))).toBe("abcdef");
  });
  it("sorts 500 rows in well under 50 ms", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: String(i), score: i % 7 === 0 ? null : Math.sin(i), name: `n${i}` }));
    const t = performance.now();
    const out = sortRows(many, (r) => r.score, "desc");
    expect(performance.now() - t).toBeLessThan(50);
    expect(out).toHaveLength(500);
    expect(out.at(-1)!.score).toBeNull();
  });
});

describe("nextSort / ariaSort", () => {
  it("starts a new column at its first direction and flips the same column", () => {
    expect(nextSort(undefined, "score", "desc")).toEqual({ columnId: "score", direction: "desc" });
    expect(nextSort({ columnId: "score", direction: "desc" }, "score")).toEqual({ columnId: "score", direction: "asc" });
    expect(nextSort({ columnId: "score", direction: "asc" }, "name")).toEqual({ columnId: "name", direction: "asc" });
  });
  it("maps to aria-sort", () => {
    expect(ariaSort(undefined, "x")).toBe("none");
    expect(ariaSort({ columnId: "x", direction: "asc" }, "x")).toBe("ascending");
    expect(ariaSort({ columnId: "x", direction: "desc" }, "x")).toBe("descending");
    expect(ariaSort({ columnId: "y", direction: "desc" }, "x")).toBe("none");
  });
});
