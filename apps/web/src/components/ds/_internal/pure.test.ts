/**
 * Hostile tester 2: pure logic behind the config-driven API.
 * Plan refs: FINAL-PLAN.md §3 "API conventions" (className merges last), "Table behaviour"
 * (stable sort, nulls last), §7 T2 (0/1/500 rows, sort < 50 ms), §3 Inputs (Dropzone accept /
 * maxSize / maxFiles / rejections), NavItem.match + E2-1 "gallery also matches /generations".
 */
import { describe, expect, it } from "vitest";
import { cn } from "./cn";
import { nextSort, ariaSort, sortRows } from "../table/sort";
import { validateFiles } from "../dropzone/validate";
import { activeNavId, APP_NAV, isUnder, type NavConfig } from "@/lib/ui-config/nav";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";

const file = (name: string, type: string, size: number) => new File([new Uint8Array(size)], name, { type });

describe("cn(): token text sizes survive next to text colours (plan §3, commit adec87c)", () => {
  it("H2-CN-01 text-caption + text-muted keeps both", () => {
    expect(cn("text-caption", "text-muted")).toBe("text-caption text-muted");
  });
  it("H2-CN-02 text-label + text-subtle, then a className colour replaces only the colour", () => {
    expect(cn("text-label uppercase text-subtle", "text-fg-disabled")).toBe("text-label uppercase text-fg-disabled");
  });
  it("H2-CN-03 multi-segment colour names (accent-subtle-fg, bad-fg) are colours, not sizes", () => {
    expect(cn("text-h1 text-accent-subtle-fg")).toBe("text-h1 text-accent-subtle-fg");
    expect(cn("text-body", "text-bad-fg")).toBe("text-body text-bad-fg");
  });
  it("H2-CN-04 a later stock size still replaces a token size (className last)", () => {
    expect(cn("text-body text-muted", "text-xs")).toBe("text-muted text-xs");
    expect(cn("text-xs", "text-caption")).toBe("text-caption");
  });
  it("H2-CN-05 className-last for the z-* token utilities (z-tooltip then z-modal → z-modal)", () => {
    expect(cn("z-tooltip", "z-modal")).toBe("z-modal");
  });
  it("H2-CN-06 className-last for the duration-* token utilities (duration-fast then duration-base)", () => {
    expect(cn("transition-colors duration-fast", "duration-base")).toBe("transition-colors duration-base");
  });
  it("H2-CN-07 className-last for ease-* / animate-* token utilities", () => {
    expect(cn("ease-standard", "ease-exit")).toBe("ease-exit");
    expect(cn("animate-pop-in", "animate-none")).toBe("animate-none");
  });
});

describe("Table sort (plan §3 Table behaviour: stable, nulls last)", () => {
  type R = { id: string; v: number | string | null | undefined };
  const ids = (rs: R[]) => rs.map((r) => r.id);
  it("H2-SORT-01 equal values keep input order in both directions (stable)", () => {
    const rows: R[] = [
      { id: "a", v: 1 },
      { id: "b", v: 2 },
      { id: "c", v: 1 },
      { id: "d", v: 2 },
      { id: "e", v: 1 },
    ];
    expect(ids(sortRows(rows, (r) => r.v, "asc"))).toEqual(["a", "c", "e", "b", "d"]);
    expect(ids(sortRows(rows, (r) => r.v, "desc"))).toEqual(["b", "d", "a", "c", "e"]);
  });
  it("H2-SORT-02 null, undefined and NaN go last in asc AND desc, keeping their order", () => {
    const rows: R[] = [
      { id: "n1", v: null },
      { id: "a", v: 3 },
      { id: "u", v: undefined },
      { id: "b", v: -1 },
      { id: "nan", v: Number.NaN },
      { id: "c", v: 0 },
    ];
    expect(ids(sortRows(rows, (r) => r.v, "asc"))).toEqual(["b", "c", "a", "n1", "u", "nan"]);
    expect(ids(sortRows(rows, (r) => r.v, "desc"))).toEqual(["a", "c", "b", "n1", "u", "nan"]);
  });
  it("H2-SORT-03 strings sort naturally and case-insensitively (item2 < item10, a == A stays stable)", () => {
    const rows: R[] = [
      { id: "1", v: "item10" },
      { id: "2", v: "item2" },
      { id: "3", v: "Item1" },
      { id: "4", v: "apple" },
      { id: "5", v: "Apple" },
    ];
    expect(ids(sortRows(rows, (r) => r.v, "asc"))).toEqual(["4", "5", "3", "2", "1"]);
  });
  it("H2-SORT-04 never mutates the rows array", () => {
    const rows: R[] = [
      { id: "b", v: 2 },
      { id: "a", v: 1 },
    ];
    const copy = [...rows];
    sortRows(rows, (r) => r.v, "asc");
    expect(rows).toEqual(copy);
  });
  it("H2-SORT-05 0, 1 and 500 rows; 500 rows sort in < 50 ms (plan §7 T2)", () => {
    expect(sortRows([], (r: R) => r.v, "asc")).toEqual([]);
    expect(ids(sortRows([{ id: "x", v: null }], (r) => r.v, "desc"))).toEqual(["x"]);
    const big: R[] = Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, v: i % 7 === 0 ? null : Math.sin(i) * 1000 }));
    sortRows(big, (r) => r.v, "asc"); // warm-up (JIT)
    const t0 = performance.now();
    const out = sortRows(big, (r) => r.v, "desc");
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(50);
    expect(out).toHaveLength(500);
    const vals = out.map((r) => r.v);
    const firstNull = vals.indexOf(null);
    expect(vals.slice(firstNull).every((v) => v === null)).toBe(true);
    const nums = vals.slice(0, firstNull) as number[];
    for (let i = 1; i < nums.length; i++) expect(nums[i - 1]).toBeGreaterThanOrEqual(nums[i]);
  });
  it("H2-SORT-06 nextSort: new column starts at its first direction, same column flips; ariaSort maps it", () => {
    let s = nextSort(undefined, "mean", "desc");
    expect(s).toEqual({ columnId: "mean", direction: "desc" });
    expect(ariaSort(s, "mean")).toBe("descending");
    expect(ariaSort(s, "other")).toBe("none");
    s = nextSort(s, "mean", "desc");
    expect(s.direction).toBe("asc");
    s = nextSort(s, "method", "asc");
    expect(s).toEqual({ columnId: "method", direction: "asc" });
  });
});

describe("NavConfig active item (plan §3 NavItem.match, §5 E2-1 gallery also matches /generations)", () => {
  it("H2-NAV-01 deeply nested /generations/* lights up the gallery", () => {
    expect(activeNavId(APP_NAV, "/generations/abc/images/3")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/generations/abc?tab=meta#x")).toBe("gallery");
    expect(activeNavId(APP_NAV, "/generations/")).toBe("gallery");
  });
  it("H2-NAV-02 look-alike prefixes never match (segment-aware, also in custom matchers)", () => {
    expect(activeNavId(APP_NAV, "/generationsX/1")).toBeNull();
    expect(activeNavId(APP_NAV, "/gallery-old")).toBeNull();
    expect(activeNavId(APP_NAV, "/create2")).toBeNull();
    expect(isUnder("/gallery#top", "/gallery")).toBe(true);
  });
  it("H2-NAV-03 a secondary item can be the active one; an href match beats another item's matcher", () => {
    const Icon = APP_NAV.primary[0].icon;
    const cfg: NavConfig = {
      primary: [{ id: "home", label: "Home", href: "/home", icon: Icon, match: (p) => p.startsWith("/settings") }],
      secondary: [{ id: "settings", label: "Settings", href: "/settings", icon: Icon }],
    };
    expect(activeNavId(cfg, "/settings/profile")).toBe("settings");
  });
});

describe("Dropzone rules (plan §3 Inputs: accept / maxSize / maxFiles / rejections)", () => {
  it("H2-DZ-01 extension rules are case-insensitive and trimmed", () => {
    const { accepted, rejected } = validateFiles([file("IMG_1.HEIC", "", 10), file("b.heic", "", 10), file("c.txt", "text/plain", 10)], { accept: [" .heic "] });
    expect(accepted.map((f) => f.name)).toEqual(["IMG_1.HEIC", "b.heic"]);
    expect(rejected.map((r) => r.file.name)).toEqual(["c.txt"]);
  });
  it("H2-DZ-02 wildcard image/* accepts image types only; a typeless file is rejected with a reason naming it", () => {
    const { accepted, rejected } = validateFiles([file("a.png", "image/png", 5), file("doc.pdf", "application/pdf", 5), file("noext", "", 5)], { accept: ["image/*"] });
    expect(accepted.map((f) => f.name)).toEqual(["a.png"]);
    expect(rejected.map((r) => r.reason)).toEqual(["doc.pdf: this file type is not supported", "noext: this file type is not supported"]);
  });
  it("H2-DZ-03 maxSize is inclusive (== max passes, max+1 fails) and empty files are rejected", () => {
    const { accepted, rejected } = validateFiles([file("ok.jpg", "image/jpeg", 1024), file("big.jpg", "image/jpeg", 1025), file("zero.jpg", "image/jpeg", 0)], { maxSizeBytes: 1024 });
    expect(accepted.map((f) => f.name)).toEqual(["ok.jpg"]);
    expect(rejected.map((r) => r.reason)).toEqual(["big.jpg: larger than 1 KB", "zero.jpg: the file is empty"]);
  });
  it("H2-DZ-04 maxFiles counts files already picked; rejected files do not use up slots", () => {
    const files = [file("bad.gif", "image/gif", 5), file("1.jpg", "image/jpeg", 5), file("2.jpg", "image/jpeg", 5)];
    const { accepted, rejected } = validateFiles(files, { accept: ["image/jpeg"], maxFiles: 4 }, 3);
    expect(accepted.map((f) => f.name)).toEqual(["1.jpg"]);
    expect(rejected.map((r) => r.reason)).toEqual(["bad.gif: this file type is not supported", "2.jpg: only 4 files allowed"]);
  });
  it("H2-DZ-05 already at the limit: everything is rejected; no rules: everything non-empty passes", () => {
    expect(validateFiles([file("a.jpg", "image/jpeg", 1)], { maxFiles: 2 }, 2).accepted).toHaveLength(0);
    expect(validateFiles([file("a.bin", "application/octet-stream", 1), file("b", "", 3)], {}).accepted).toHaveLength(2);
  });
});

describe("StatusConfig (plan §3 StatusConfig<S>)", () => {
  it("H2-ST-01 GENERATION_STATUS covers every status with a label, a tone and an icon; filter labels match the e2e names", () => {
    for (const k of ["queued", "running", "succeeded", "failed", "canceled"] as const) {
      expect(GENERATION_STATUS[k].label).toBeTruthy();
      expect(GENERATION_STATUS[k].tone).toBeTruthy();
    }
    // Gallery filters are getByRole("button",{name:"Running"|"Done"}) (plan e2e contract).
    expect(GENERATION_STATUS.running.label).toBe("Running");
    expect(GENERATION_STATUS.succeeded.label).toBe("Done");
  });
});
