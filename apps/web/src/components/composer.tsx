"use client";
import { AlertTriangle, ChevronDown, Dices, Settings2, Sparkles } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import type { Option } from "@/components/ds/_internal/types";
import { Button } from "@/components/ds/button/button";
import { FormFields } from "@/components/ds/form-fields/form-fields";
import { IconButton } from "@/components/ds/icon-button/icon-button";
import { Kbd } from "@/components/ds/kbd/kbd";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Textarea } from "@/components/ds/textarea/textarea";
import { api, toastError } from "@/lib/api";
import type { Character, FaceMethod, Generation, GenerationSettings } from "@/lib/api-types";
import { FACE_METHODS_AVAILABLE, LIMITS, MAX_IMAGES, type AvailableFaceMethod } from "@/lib/schemas";
import { advancedFields, seedInvalid, type AdvancedValues } from "@/lib/ui-config/composer-fields";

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

const METHODS: { id: AvailableFaceMethod; label: string; note: string }[] = [
  { id: "instantid", label: "InstantID", note: "locks the face" },
  { id: "prompt_only", label: "Prompt only", note: "no face lock, a baseline to compare" },
];
/** M4: shown only when the character has a ready LoRA (readiness.readyLoraId, which is null while LoRA is off). */
const LORA_METHODS: { id: FaceMethod; label: string; note: string }[] = [
  { id: "lora", label: "LoRA", note: "the trained LoRA alone" },
  { id: "lora_instantid", label: "LoRA + InstantID", note: "trained LoRA and face lock" },
];
const isLora = (m: string) => m === "lora" || m === "lora_instantid";
const methodOption = (m: { id: FaceMethod; label: string; note: string }): Option<FaceMethod> => ({
  value: m.id,
  label: (
    <>
      {m.label} <span className="hidden font-normal text-muted @xl:inline">· {m.note}</span>
    </>
  ),
  title: `${m.label}: ${m.note}`,
  testId: `method-${m.id}`,
});
const METHOD_OPTIONS = METHODS.filter((m) => (FACE_METHODS_AVAILABLE as readonly string[]).includes(m.id)).map(methodOption);
const METHOD_OPTIONS_WITH_LORA = [...METHOD_OPTIONS, ...LORA_METHODS.map(methodOption)];
const COUNT_OPTIONS: Option<number>[] = Array.from({ length: MAX_IMAGES }, (_, i) => i + 1).map((c) => ({
  value: c,
  label: String(c),
  ariaLabel: `${c} image${c > 1 ? "s" : ""}`,
  testId: `num-images-${c}`,
}));
const SIZE_OPTIONS: Option<string>[] = PRESETS.map((p) => ({
  value: p.label,
  title: `${p.w}×${p.h}`,
  label: (
    <>
      {/* A tiny frame with the preset's shape. */}
      <span aria-hidden className="inline-block rounded-sm border border-current" style={{ width: (p.w / 1216) * 12, height: (p.h / 1216) * 12 }} />
      {p.label}
    </>
  ),
}));

export type ComposerDraft = {
  prompt: string;
  negativePrompt: string;
  seed: string;
  faceMethod: FaceMethod;
  numImages: number;
  settings: GenerationSettings;
};

// LoRA methods are kept here; the composer falls back to instantid when the character has no ready LoRA.
const asAvailable = (m: string): FaceMethod =>
  (FACE_METHODS_AVAILABLE as readonly string[]).includes(m) || isLora(m) ? (m as FaceMethod) : "instantid";

export const defaultDraft = (): ComposerDraft => ({
  prompt: "",
  negativePrompt: "",
  seed: "",
  faceMethod: "instantid",
  numImages: 1,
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
  faceMethod: asAvailable(g.faceMethod),
  numImages: Math.min(MAX_IMAGES, Math.max(1, g.numImages || 1)),
  settings: { ...g.settings },
});

/** A labelled row of chips. The label is visible text; the group's accessible name comes from SegmentedControl. */
function PickerGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
      <span aria-hidden className="w-16 shrink-0 text-label uppercase text-muted @xl:w-auto">
        {title}
      </span>
      {children}
    </div>
  );
}

export function Composer({
  character,
  draft,
  onDraftChange,
  onCreated,
  onCreateError,
  disabledReason,
}: {
  character: Character | null;
  draft: ComposerDraft;
  onDraftChange: (d: ComposerDraft) => void;
  onCreated: (g: Generation) => void;
  /** Called after a failed create (the toast is shown here already). */
  onCreateError?: (e: unknown) => void;
  disabledReason?: string | null;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const panelId = useId();
  const set = (p: Partial<ComposerDraft>) => onDraftChange({ ...draft, ...p });
  const setS = (p: Partial<GenerationSettings>) => onDraftChange({ ...draft, settings: { ...draft.settings, ...p } });

  const n = draft.numImages;
  const badSeed = seedInvalid(draft.seed, n);
  const seedNum = draft.seed.trim() === "" ? null : Number(draft.seed);
  const promptOnly = draft.faceMethod === "prompt_only";
  const loraReady = Boolean(character?.readiness.readyLoraId);
  // A LoRA is usable only when a LoRA method is picked AND the character has a ready LoRA. The LoRA strength
  // slider and its summary follow this, so a stale LoRA method never shows a slider for a LoRA that cannot run.
  const loraUsable = isLora(draft.faceMethod) && loraReady;
  // The identity slider drives InstantID only: disabled for prompt_only, hidden for the LoRA-alone method
  // (the LoRA strength slider takes its place there).
  const identityHidden = draft.faceMethod === "lora";
  const noIdentity = promptOnly || identityHidden;
  // A LoRA method with no ready LoRA (another character, or LoRA switched off): back to InstantID.
  useEffect(() => {
    if (isLora(draft.faceMethod) && !loraReady) onDraftChange({ ...draft, faceMethod: "instantid" });
  }, [draft.faceMethod, loraReady]); // eslint-disable-line react-hooks/exhaustive-deps
  const notReady = !character
    ? "Pick a character"
    : character.readiness.canUseInstantId
      ? null
      : character.readiness.state === "analyzing"
        ? "Photos are still being checked"
        : "This character needs an accepted photo first";
  const blocked = disabledReason ?? notReady;
  const canSubmit = !blocked && draft.prompt.trim().length > 0 && !badSeed && !submitting;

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
          faceMethod: draft.faceMethod,
          numImages: n,
          prompt: draft.prompt,
          ...(draft.negativePrompt.trim() ? { negativePrompt: draft.negativePrompt } : {}),
          ...(seedNum != null ? { seed: seedNum } : {}),
          settings: draft.settings,
        },
      });
      onCreated(g);
    } catch (e) {
      toastError(e);
      onCreateError?.(e);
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
  const values: AdvancedValues = {
    negativePrompt: draft.negativePrompt,
    steps: draft.settings.steps,
    guidance: draft.settings.guidanceScale,
    identity: draft.settings.identityStrength,
    loraStrength: draft.settings.loraStrength,
    width: String(draft.settings.width),
    height: String(draft.settings.height),
    seed: draft.seed,
    numImages: n,
    promptOnly,
    identityHidden,
    loraUsable,
  };
  function onAdvanced<K extends keyof AdvancedValues>(name: K, v: AdvancedValues[K]) {
    if (name === "negativePrompt") set({ negativePrompt: String(v) });
    else if (name === "seed") set({ seed: String(v).replace(/[^0-9]/g, "") });
    else if (name === "steps") setS({ steps: Number(v) });
    else if (name === "guidance") setS({ guidanceScale: Number(v) });
    else if (name === "identity") setS({ identityStrength: Number(v) });
    else if (name === "loraStrength") setS({ loraStrength: Number(v) });
    else if (name === "width") setS({ width: Number(v) });
    else if (name === "height") setS({ height: Number(v) });
  }
  const fields = advancedFields(promptOnly).map((f) =>
    f.name === "seed" && f.kind === "text"
      ? {
          ...f,
          trailing: () => (
            <IconButton icon={Dices} label="Random seed" size="sm" onClick={() => set({ seed: String(Math.floor(Math.random() * 2 ** 32)) })} />
          ),
        }
      : f,
  );

  return (
    <div className="@container rounded-panel border border-line bg-surface shadow-raised" data-testid="composer">
      <div className="focus-ring-within relative rounded-t-panel px-4 pt-4 @xl:px-5 @xl:pt-5">
        <Textarea
          rows={3}
          value={draft.prompt}
          maxLength={LIMITS.prompt.max}
          onChange={(e) => set({ prompt: e.target.value })}
          placeholder={character ? `Describe a scene for ${character.name}…` : "Describe a scene…"}
          className="border-transparent bg-transparent px-1 text-base hover:border-transparent focus-visible:outline-none"
          testId="prompt-input"
          aria-label="Prompt"
        />
        <span aria-hidden className="absolute bottom-1 right-5 font-mono text-caption text-muted">
          {draft.prompt.length}/{LIMITS.prompt.max}
        </span>
      </div>

      {draft.prompt.length === 0 && (
        <ul aria-label="Prompt ideas" className="flex flex-wrap gap-1.5 px-4 pb-1 pt-2 @xl:px-5">
          {IDEAS.map((i) => (
            <li key={i} className="min-w-0 max-w-full">
              <button
                type="button"
                onClick={() => set({ prompt: i })}
                className="max-w-full truncate rounded-pill border border-line bg-bg-elev px-3 py-1 text-caption text-muted transition-colors duration-fast hover:border-line-control hover:text-fg focus-ring"
              >
                {i}
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3 space-y-2.5 border-t border-line px-4 py-3 @xl:px-5 @3xl:flex @3xl:flex-wrap @3xl:items-center @3xl:gap-x-6 @3xl:space-y-0">
        <PickerGroup title="Method">
          <SegmentedControl label="Face method" options={loraReady ? METHOD_OPTIONS_WITH_LORA : METHOD_OPTIONS} value={draft.faceMethod} onValueChange={(v) => set({ faceMethod: v })} testId="method-picker" />
        </PickerGroup>
        <PickerGroup title="Images">
          <SegmentedControl
            label="Images"
            options={COUNT_OPTIONS}
            value={n}
            onValueChange={(v) => set({ numImages: v })}
            testId="image-count-picker"
            slotProps={{ item: { className: "min-w-8 font-mono tabular-nums" } }}
          />
        </PickerGroup>
        <PickerGroup title="Size">
          <SegmentedControl
            label="Size"
            options={SIZE_OPTIONS}
            value={preset?.label}
            onValueChange={(v) => {
              const p = PRESETS.find((x) => x.label === v)!;
              setS({ width: p.w, height: p.h });
            }}
          />
        </PickerGroup>
      </div>

      {advanced && (
        <div id={panelId} className="animate-fade-up border-t border-line bg-bg-elev px-4 py-4 @xl:px-5">
          <FormFields<AdvancedValues> fields={fields} values={values} onChange={onAdvanced} columns={2} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 rounded-b-panel border-t border-line bg-surface-sunken px-4 py-3 @xl:px-5">
        <Button
          variant="ghost"
          size="sm"
          leadingIcon={Settings2}
          onClick={() => setAdvanced((a) => !a)}
          aria-expanded={advanced}
          aria-controls={advanced ? panelId : undefined}
          className={cn(advanced && "bg-surface-2 text-fg")}
          testId="advanced-toggle"
        >
          Advanced · {draft.settings.steps} steps · id {noIdentity ? "—" : draft.settings.identityStrength.toFixed(2)}
          {loraUsable ? ` · LoRA ${draft.settings.loraStrength.toFixed(2)}` : ""}
          <ChevronDown aria-hidden className={cn("transition-transform duration-fast", advanced && "rotate-180")} />
        </Button>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-3">
          {blocked && (
            <span className="flex min-w-0 items-center gap-1.5 text-caption text-warn">
              <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
              <span>{blocked}</span>
            </span>
          )}
          <Kbd keys={["Ctrl", "Enter"]} className="hidden @sm:inline-flex" aria-label="Shortcut: Control plus Enter" />
          <Button onClick={submit} disabled={!canSubmit} loading={submitting} testId="generate-button" leadingIcon={Sparkles}>
            {n > 1 ? `Generate ${n}` : "Generate"}
          </Button>
        </div>
      </div>
    </div>
  );
}
