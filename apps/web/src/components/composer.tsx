"use client";
import { Dices, Settings2, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Slider, Textarea, inputClass } from "@/components/ui/field";
import { api, toastError } from "@/lib/api";
import type { Character, Generation, GenerationSettings } from "@/lib/api-types";
import { cn } from "@/lib/cn";
import { LIMITS, MAX_SEED, SIZES } from "@/lib/schemas";

const PRESETS = [
  { label: "Square", w: 1024, h: 1024 },
  { label: "Portrait", w: 896, h: 1152 },
  { label: "Landscape", w: 1152, h: 896 },
  { label: "Tall", w: 768, h: 1216 },
  { label: "Wide", w: 1216, h: 768 },
];

const IDEAS = [
  "studio portrait, soft window light, 85mm photo",
  "walking down a rainy Tokyo street at night, neon reflections",
  "hiking in the Swiss Alps at golden hour, wide shot",
  "as a 1940s film noir detective, black and white",
];

export type ComposerDraft = {
  prompt: string;
  negativePrompt: string;
  seed: string;
  settings: GenerationSettings;
};

export const defaultDraft = (): ComposerDraft => ({
  prompt: "",
  negativePrompt: "",
  seed: "",
  settings: {
    steps: LIMITS.steps.default,
    guidanceScale: LIMITS.guidanceScale.default,
    width: 1024,
    height: 1024,
    identityStrength: LIMITS.identityStrength.default,
    loraStrength: LIMITS.loraStrength.default,
  },
});

export const draftFrom = (g: Generation, keepSeed = true): ComposerDraft => ({
  prompt: g.prompt,
  negativePrompt: g.negativePrompt ?? "",
  seed: keepSeed ? String(g.seed) : "",
  settings: { ...g.settings },
});

export function Composer({
  character,
  draft,
  onDraftChange,
  onCreated,
  disabledReason,
}: {
  character: Character | null;
  draft: ComposerDraft;
  onDraftChange: (d: ComposerDraft) => void;
  onCreated: (g: Generation) => void;
  disabledReason?: string | null;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const set = (p: Partial<ComposerDraft>) => onDraftChange({ ...draft, ...p });
  const setS = (p: Partial<GenerationSettings>) => onDraftChange({ ...draft, settings: { ...draft.settings, ...p } });

  const seedNum = draft.seed.trim() === "" ? null : Number(draft.seed);
  const seedInvalid = seedNum != null && (!Number.isInteger(seedNum) || seedNum < 0 || seedNum > MAX_SEED);
  const notReady = !character ? "Pick a character" : character.readiness.canUseInstantId ? null : character.readiness.state === "analyzing" ? "Photos are still being checked" : "This character needs an accepted photo first";
  const blocked = disabledReason ?? notReady;
  const canSubmit = !blocked && draft.prompt.trim().length > 0 && !seedInvalid && !submitting;

  async function submit() {
    if (!canSubmit || !character) return;
    setSubmitting(true);
    try {
      const g = await api<Generation>("/api/v1/generations", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        json: {
          characterId: character.id,
          baseModel: "sdxl",
          faceMethod: "instantid",
          prompt: draft.prompt,
          ...(draft.negativePrompt.trim() ? { negativePrompt: draft.negativePrompt } : {}),
          ...(seedNum != null ? { seed: seedNum } : {}),
          settings: draft.settings,
        },
      });
      onCreated(g);
    } catch (e) {
      toastError(e);
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void submit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const preset = PRESETS.find((p) => p.w === draft.settings.width && p.h === draft.settings.height);

  return (
    <div className="rounded-3xl border border-line-strong bg-surface p-4 shadow-xl shadow-black/[0.05] dark:shadow-2xl dark:shadow-black/30 md:p-5" data-testid="composer">
      <div className="relative">
        <Textarea
          rows={3}
          value={draft.prompt}
          maxLength={LIMITS.prompt.max}
          onChange={(e) => set({ prompt: e.target.value })}
          placeholder={character ? `Describe a scene for ${character.name}…` : "Describe a scene…"}
          className="border-transparent bg-transparent px-1 text-[15px] focus:border-transparent focus:ring-0"
          data-testid="prompt-input"
          aria-label="Prompt"
        />
        <span className="absolute bottom-1 right-1 font-mono text-[10px] text-subtle">
          {draft.prompt.length}/{LIMITS.prompt.max}
        </span>
      </div>

      {draft.prompt.length === 0 && (
        <div className="mb-3 flex flex-wrap gap-1.5 px-1">
          {IDEAS.map((i) => (
            <button key={i} type="button" onClick={() => set({ prompt: i })} className="rounded-full border border-line px-2.5 py-1 text-[11px] text-muted transition hover:border-line-strong hover:text-fg">
              {i}
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Size">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              role="radio"
              aria-checked={preset === p}
              onClick={() => setS({ width: p.w, height: p.h })}
              className={cn(
                "flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition",
                preset === p ? "border-accent/50 bg-accent/10 text-fg" : "border-line text-muted hover:text-fg",
              )}
              title={`${p.w}×${p.h}`}
            >
              <span className="inline-block rounded-[3px] border border-current" style={{ width: (p.w / 1216) * 12, height: (p.h / 1216) * 12 }} />
              {p.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setAdvanced((a) => !a)}
          className={cn("flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition", advanced ? "border-line-strong bg-surface-2 text-fg" : "border-line text-muted hover:text-fg")}
          data-testid="advanced-toggle"
        >
          <Settings2 className="h-3.5 w-3.5" /> Advanced · {draft.settings.steps} steps · id {draft.settings.identityStrength.toFixed(2)}
        </button>
        <div className="ml-auto flex items-center gap-3">
          {blocked && <span className="text-xs text-warn">{blocked}</span>}
          <Button onClick={submit} disabled={!canSubmit} loading={submitting} data-testid="generate-button" size="md">
            <Sparkles className="h-4 w-4" /> Generate
          </Button>
        </div>
      </div>

      {advanced && (
        <div className="mt-4 grid animate-fade-up gap-5 rounded-2xl border border-line bg-bg-elev p-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <Field label="Negative prompt" hint={`${draft.negativePrompt.length}/${LIMITS.negativePrompt.max}`}>
              <Textarea rows={2} maxLength={LIMITS.negativePrompt.max} value={draft.negativePrompt} onChange={(e) => set({ negativePrompt: e.target.value })} placeholder="blurry, extra fingers, watermark" data-testid="negative-prompt-input" />
            </Field>
          </div>
          <Slider id="steps" label="Steps" min={LIMITS.steps.min} max={LIMITS.steps.max} step={1} value={draft.settings.steps} onChange={(v) => setS({ steps: v })} hint="More steps = more detail, slower. 25-35 is a good range." />
          <Slider id="guidance" label="Guidance" min={LIMITS.guidanceScale.min} max={LIMITS.guidanceScale.max} step={0.5} value={draft.settings.guidanceScale} onChange={(v) => setS({ guidanceScale: v })} format={(v) => v.toFixed(1)} hint="How strictly to follow the prompt. Around 5 works well with InstantID." />
          <Slider id="identity" label="Identity strength" min={LIMITS.identityStrength.min} max={LIMITS.identityStrength.max} step={0.05} value={draft.settings.identityStrength} onChange={(v) => setS({ identityStrength: v })} format={(v) => v.toFixed(2)} hint="How hard InstantID pushes the reference face. Higher = closer face, less freedom." />
          <div className="grid grid-cols-3 gap-3">
            <Field label="Width">
              <select className={cn(inputClass, "h-10 py-0")} value={draft.settings.width} onChange={(e) => setS({ width: Number(e.target.value) })} aria-label="Width">
                {SIZES.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </Field>
            <Field label="Height">
              <select className={cn(inputClass, "h-10 py-0")} value={draft.settings.height} onChange={(e) => setS({ height: Number(e.target.value) })} aria-label="Height">
                {SIZES.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </Field>
            <Field label="Seed">
              <div className="relative">
                <input className={cn(inputClass, "h-10 pr-9 font-mono", seedInvalid && "border-bad")} inputMode="numeric" placeholder="random" value={draft.seed} onChange={(e) => set({ seed: e.target.value.replace(/[^0-9]/g, "") })} aria-label="Seed" data-testid="seed-input" />
                <button type="button" aria-label="Random seed" title="Random seed" onClick={() => set({ seed: String(Math.floor(Math.random() * 2 ** 32)) })} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-fg">
                  <Dices className="h-4 w-4" />
                </button>
              </div>
            </Field>
          </div>
        </div>
      )}
    </div>
  );
}
