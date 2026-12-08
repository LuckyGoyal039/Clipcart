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
  it("merges the z-index, duration, easing and animation tokens (caller className wins)", () => {
    expect(cn("z-tooltip", "z-modal")).toBe("z-modal");
    expect(cn("z-modal", "z-10")).toBe("z-10");
    expect(cn("z-10", "z-popover")).toBe("z-popover");
    expect(cn("duration-fast", "duration-base")).toBe("duration-base");
    expect(cn("duration-slow", "duration-300")).toBe("duration-300");
    expect(cn("ease-standard", "ease-exit")).toBe("ease-exit");
    expect(cn("ease-in", "ease-emphasized")).toBe("ease-emphasized");
    expect(cn("animate-pop-in", "animate-none")).toBe("animate-none");
    expect(cn("animate-spin", "animate-shimmer")).toBe("animate-shimmer");
  });
});
