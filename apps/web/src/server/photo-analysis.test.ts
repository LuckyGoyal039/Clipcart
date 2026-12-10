import { describe, expect, it } from "vitest";
import { FACE_METHODS } from "@/db/schema";
import { needsReference } from "./photo-analysis";

// The worker loads the reference photo for every generation (and fails with missing_reference without one), so
// the web must refuse every face method on a character with no accepted photo, the LoRA-alone method included.
describe("needsReference", () => {
  it.each(FACE_METHODS)("%s needs an accepted reference photo", (m) => {
    expect(needsReference(m)).toBe(true);
  });

  it("is false for anything that is not a face method", () => {
    expect(needsReference("LORA")).toBe(false);
    expect(needsReference("")).toBe(false);
  });
});
