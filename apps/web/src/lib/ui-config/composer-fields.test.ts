import { describe, expect, it } from "vitest";
import { ADVANCED_FIELDS, advancedFields, type AdvancedValues } from "./composer-fields";

const base: AdvancedValues = {
  negativePrompt: "",
  steps: 30,
  guidance: 5,
  identity: 0.8,
  loraStrength: 0.9,
  width: "1024",
  height: "1024",
  seed: "",
  numImages: 1,
  promptOnly: false,
  identityHidden: false,
  loraUsable: false,
};
const field = (name: keyof AdvancedValues) => ADVANCED_FIELDS.find((f) => f.name === name)!;
const shown = (name: keyof AdvancedValues, v: Partial<AdvancedValues>) => field(name).visibleWhen?.({ ...base, ...v }) ?? true;
const disabled = (name: keyof AdvancedValues, v: Partial<AdvancedValues>) => field(name).disabledWhen?.({ ...base, ...v }) ?? false;

describe("composer advanced fields: identity and LoRA strength", () => {
  it("InstantID: identity shown and enabled, no LoRA strength", () => {
    expect([shown("identity", {}), disabled("identity", {})]).toEqual([true, false]);
    expect(shown("loraStrength", {})).toBe(false);
  });

  it("prompt_only: identity shown but disabled with the 'Only used by InstantID' hint", () => {
    expect([shown("identity", { promptOnly: true }), disabled("identity", { promptOnly: true })]).toEqual([true, true]);
    expect(advancedFields(true).find((f) => f.name === "identity")!.hint).toBe("Only used by InstantID");
  });

  it("lora (the LoRA alone): identity hidden, LoRA strength shown while the LoRA is usable", () => {
    expect(shown("identity", { identityHidden: true, loraUsable: true })).toBe(false);
    expect(shown("loraStrength", { identityHidden: true, loraUsable: true })).toBe(true);
  });

  it("no usable LoRA (no ready LoRA, or not a LoRA method): the LoRA strength slider is hidden", () => {
    expect(shown("loraStrength", { identityHidden: true, loraUsable: false })).toBe(false);
    expect(shown("loraStrength", { loraUsable: false })).toBe(false);
  });

  it("the LoRA strength slider keeps its e2e ids and the API limits", () => {
    const f = field("loraStrength");
    expect(f).toMatchObject({ kind: "range", id: "lora-strength", testId: "lora-strength", min: 0, max: 1.5 });
  });
});
