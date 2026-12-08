import { describe, expect, it } from "vitest";
import { formatBytes, validateFiles } from "./validate";

const f = (name: string, type: string, size = 10) => new File([new Uint8Array(size)], name, { type });

describe("validateFiles", () => {
  it("accepts by MIME, wildcard and extension (case-insensitive)", () => {
    const r = validateFiles([f("a.JPG", "image/jpeg"), f("b.heic", ""), f("c.png", "image/png")], { accept: ["image/jpeg", ".heic"] });
    expect(r.accepted.map((x) => x.name)).toEqual(["a.JPG", "b.heic"]);
    expect(r.rejected[0].reason).toMatch(/c.png: this file type is not supported/);
    expect(validateFiles([f("x.webp", "image/webp")], { accept: ["image/*"] }).accepted).toHaveLength(1);
  });
  it("rejects files over the size limit and empty files", () => {
    const r = validateFiles([f("big.jpg", "image/jpeg", 2048), f("empty.jpg", "image/jpeg", 0)], { maxSizeBytes: 1024 });
    expect(r.rejected.map((x) => x.reason)).toEqual(["big.jpg: larger than 1 KB", "empty.jpg: the file is empty"]);
  });
  it("caps the total count, counting files already picked", () => {
    const r = validateFiles([f("1.jpg", "image/jpeg"), f("2.jpg", "image/jpeg"), f("3.jpg", "image/jpeg")], { maxFiles: 4 }, 2);
    expect(r.accepted).toHaveLength(2);
    expect(r.rejected[0].reason).toBe("3.jpg: only 4 files allowed");
  });
  it("with no rules accepts any non-empty file", () => {
    expect(validateFiles([f("a.bin", "")], {}).accepted).toHaveLength(1);
    expect(validateFiles([], {}).accepted).toEqual([]);
  });
});

describe("formatBytes", () => {
  it.each([
    [512, "512 B"],
    [2048, "2 KB"],
    [5 * 1024 * 1024, "5.0 MB"],
    [25 * 1024 * 1024, "25 MB"],
  ])("%i → %s", (n, s) => expect(formatBytes(n)).toBe(s));
});
