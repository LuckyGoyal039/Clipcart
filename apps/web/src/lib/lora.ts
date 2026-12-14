/**
 * M4 LoRA constants shared by the UI and the API. The numbers come from lora-presets.json, which must equal
 * ai_worker/core/src/clipcart_core/lora/presets.py (ai_worker/core/tests/test_lora_presets.py checks it).
 */
import raw from "./lora-presets.json";

export type LoraPresetName = "quick" | "standard";
export type LoraPreset = {
  steps: number;
  resolution: number;
  rank: number;
  alpha: number;
  learningRate: number;
  warmupSteps: number;
  softDeadlineS: number;
  estMinutes: number;
  /** Expected cost (estimate) and the worst case this preset reserves of DAILY_BUDGET_USD, as money strings. */
  estUsd: string;
  reserveUsd: string;
};

export const LORA_CONFIG = raw as unknown as {
  trigger: string;
  minAccepted: number;
  minTrain: number;
  maxTrain: number;
  trainingsPerDay: number;
  defaultPreset: LoraPresetName;
  presets: Record<LoraPresetName, LoraPreset>;
};

export const LORA_PRESETS = ["quick", "standard"] as const satisfies readonly LoraPresetName[];
export const LORA_METHODS = ["lora", "lora_instantid"] as const;
export type LoraMethod = (typeof LORA_METHODS)[number];
export const isLoraMethod = (m: string): m is LoraMethod => (LORA_METHODS as readonly string[]).includes(m);
