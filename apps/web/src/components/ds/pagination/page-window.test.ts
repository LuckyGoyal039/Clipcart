import { describe, expect, it } from "vitest";
import { pageWindow } from "./page-window";

describe("pageWindow", () => {
  it.each([
    [1, 1, [1]],
    [1, 5, [1, 2, "gap", 5]],
    [3, 5, [1, 2, 3, 4, 5]],
    [1, 10, [1, 2, "gap", 10]],
    [5, 10, [1, "gap", 4, 5, 6, "gap", 10]],
    [10, 10, [1, "gap", 9, 10]],
    [3, 10, [1, 2, 3, 4, "gap", 10]],
  ] as const)("page %i of %i", (page, count, want) => {
    expect(pageWindow(page, count)).toEqual(want);
  });
  it("clamps bad input", () => {
    expect(pageWindow(0, 0)).toEqual([]);
    expect(pageWindow(99, 3)).toEqual([1, 2, 3]);
    expect(pageWindow(-4, 3)).toEqual([1, 2, 3]);
    expect(pageWindow(NaN, 2)).toEqual([1, 2]);
  });
  it("respects siblings", () => {
    expect(pageWindow(10, 20, 2)).toEqual([1, "gap", 8, 9, 10, 11, 12, "gap", 20]);
  });
});
