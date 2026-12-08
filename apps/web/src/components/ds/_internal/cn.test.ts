import { describe, expect, it } from "vitest";
import { cn } from "./cn";

describe("ds cn()", () => {
  it("keeps a token font size next to a text colour", () => {
    expect(cn("text-label uppercase text-muted")).toBe("text-label uppercase text-muted");
    expect(cn("text-caption", "text-bad")).toBe("text-caption text-bad");
  });
  it("still lets a later size or colour win", () => {
    expect(cn("text-caption text-muted", "text-h3")).toBe("text-muted text-h3");
    expect(cn("text-muted", "text-fg")).toBe("text-fg");
    expect(cn("rounded-card", "rounded-pill")).toBe("rounded-pill");
    expect(cn("shadow-card", "shadow-overlay")).toBe("shadow-overlay");
  });
});
