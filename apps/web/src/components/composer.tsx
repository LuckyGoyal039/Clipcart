"use client";
import { AlertTriangle, ChevronDown, Dices, Settings2, Sparkles } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { cn } from "@/components/ds/_internal/cn";
import type { Option } from "@/components/ds/_internal/types";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { FormFields } from "@/components/ds/form-fields/form-fields";
import { IconButton } from "@/components/ds/icon-button/icon-button";
import { Kbd } from "@/components/ds/kbd/kbd";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Select } from "@/components/ds/select/select";
import { Spinner } from "@/components/ds/spinner/spinner";
import { Textarea } from "@/components/ds/textarea/textarea";
import { ConsentCheckbox } from "@/components/consent-checkbox";
import { PhotoDropzone, QuickPhotoPreview } from "@/components/photo-uploader";
import { QUICK_PHASE_TEXT, useQuickPhoto } from "@/hooks/use-quick-photo";
import { api, toastError } from "@/lib/api";
import type { Character, FaceMethod, Generation, GenerationSettings } from "@/lib/api-types";
import { FACE_METHODS_AVAILABLE, LIMITS, MAX_IMAGES } from "@/lib/schemas";
import {
  advancedFields,
  COUNT_CHOICES,
  effectiveFaceMethod,
  isLoraMethod,
  LAYOUT_PRESETS,
  METHOD_CHOICES,
  seedInvalid,
  type AdvancedValues,
  type MethodChoice,
  type Subject,
} from "@/lib/ui-config/composer-fields";

/** Short chip label → the full prompt it fills in. */
const IDEAS = [
  { label: "Studio portrait", prompt: "studio portrait, soft window light, 85mm photo" },
  { label: "Rainy Tokyo night", prompt: "walking down a rainy Tokyo street at night, neon reflections" },
  { label: "Swiss Alps hike", prompt: "hiking in the Swiss Alps at golden hour, wide shot" },
  { label: "Film noir", prompt: "as a 1940s film noir detective, black and white" },
];

const methodOption = (m: (typeof METHOD_CHOICES)[number]): Option<MethodChoice> => ({
  value: m.id,
  label: (
    <>
      {m.label} <span className="hidden font-normal text-muted @xl:inline">· {m.note}</span>
    </>
  ),
  title: `${m.label}: ${m.note}`,
  testId: `method-${m.id}`,
});
const offered = (id: MethodChoice) => id === "auto" || (FACE_METHODS_AVAILABLE as readonly string[]).includes(id);
const METHOD_OPTIONS = METHOD_CHOICES.filter((m) => !m.lora && offered(m.id)).map(methodOption);
/** M4: the LoRA methods show only when the character has a ready LoRA (readiness.readyLoraId, null while LoRA is off). */
const METHOD_OPTIONS_WITH_LORA = [...METHOD_OPTIONS, ...METHOD_CHOICES.filter((m) => m.lora).map(methodOption)];

const countOption = (c: number): Option<number> => ({ value: c, label: String(c), ariaLabel: `${c} image${c > 1 ? "s" : ""}`, testId: `num-images-${c}` });

export type ComposerDraft = {
  prompt: string;
  negativePrompt: string;
  seed: string;
  /** `auto` unless overridden under Advanced (or copied from a generation by "Make another like this"). */
  faceMethod: MethodChoice;
  numImages: number;
  settings: GenerationSettings;
};

// LoRA methods are kept here; the send falls back to instantid when the character has no ready LoRA.
const asAvailable = (m: string): FaceMethod =>
  (FACE_METHODS_AVAILABLE as readonly string[]).includes(m) || isLoraMethod(m) ? (m as FaceMethod) : "instantid";

export const defaultDraft = (): ComposerDraft => ({
  prompt: "",
  negativePrompt: "",
  seed: "",
  faceMethod: "auto",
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

/** A generation's prompt and settings as a draft. keepSeed=false: a new random seed ("Make another like this", "Try again"). */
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
      <span aria-hidden className="w-20 shrink-0 text-label uppercase text-muted @xl:w-auto">
        {title}
      </span>
      {children}
    </div>
  );
}

export function Composer({
  character,
  subject = "character",
  draft,
  onDraftChange,
  onCreated,
  onCreateError,
  onQuickCharacter,
  disabledReason,
}: {
  /** The saved character (subject "character"); ignored for nobody / one photo. */
  character: Character | null;
  subject?: Subject;
  draft: ComposerDraft;
  onDraftChange: (d: ComposerDraft) => void;
  onCreated: (g: Generation) => void;
  /** Called after a failed create (the toast is shown here already). */
  onCreateError?: (e: unknown) => void;
  /** One photo: the character made behind the scenes, once its photo passed the check (before the image is sent). */
  onQuickCharacter?: (c: Character) => void;
  disabledReason?: string | null;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const quick = useQuickPhoto();
  const panelId = useId();
  const layoutId = useId();
  const set = (p: Partial<ComposerDraft>) => onDraftChange({ ...draft, ...p });
  const setS = (p: Partial<GenerationSettings>) => onDraftChange({ ...draft, settings: { ...draft.settings, ...p } });

  const n = draft.numImages;
  const badSeed = seedInvalid(draft.seed, n);
  const seedNum = draft.seed.trim() === "" ? null : Number(draft.seed);
  const target = subject === "character" ? character : null;
  const loraReady = Boolean(target?.readiness.readyLoraId);
  const method = effectiveFaceMethod(subject, draft.faceMethod, loraReady);
  const promptOnly = method === "prompt_only";
  // The LoRA strength slider shows only while a LoRA method will really run.
  const loraUsable = isLoraMethod(method);
  // The identity slider drives InstantID only: disabled for prompt_only, hidden for the LoRA-alone method
  // (the LoRA strength slider takes its place there).
  const identityHidden = method === "lora";
  // The Advanced override as shown: a LoRA override without a ready LoRA reads as InstantID (what is sent).
  const methodValue: MethodChoice = isLoraMethod(draft.faceMethod) && !loraReady ? "instantid" : draft.faceMethod;

  const notReady =
    subject === "nobody"
      ? null
      : subject === "photo"
        ? quick.missing
        : !character
          ? "Pick a character"
          : character.readiness.canUseInstantId
            ? null
            : character.readiness.state === "analyzing"
              ? "Photos are still being checked"
              : "This character needs an accepted photo first";
  const blocked = disabledReason ?? notReady;
  const canSubmit = !blocked && draft.prompt.trim().length > 0 && !badSeed && !submitting;

  async function submit() {
    if (!canSubmit || (subject === "character" && !character)) return;
    setSubmitting(true);
    try {
      let who: Character | null = target;
      if (subject === "photo") {
        who = await quick.run();
        if (!who) return; // the reason is shown under the photo
        onQuickCharacter?.(who);
      }
      const g = await api<Generation>("/api/v1/generations", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        json: {
          // Nobody: no characterId (plain text-to-image, prompt_only).
          ...(who ? { characterId: who.id } : {}),
          baseModel: "sdxl",
          faceMethod: effectiveFaceMethod(who ? "character" : "nobody", draft.faceMethod, Boolean(who?.readiness.readyLoraId)),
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

  const preset = LAYOUT_PRESETS.find((p) => p.w === draft.settings.width && p.h === draft.settings.height);
  const layoutOptions = [
    ...LAYOUT_PRESETS.map((p) => ({ value: p.label, label: p.label, title: `${p.w}×${p.h}` })),
    ...(preset ? [] : [{ value: "custom", label: `Custom (${draft.settings.width}×${draft.settings.height})`, disabled: true }]),
  ];
  const countOptions = (COUNT_CHOICES.includes(n) ? COUNT_CHOICES : [...COUNT_CHOICES, n].sort((a, b) => a - b)).map(countOption);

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
  const busyText = subject === "photo" && quick.phase !== "idle" ? QUICK_PHASE_TEXT[quick.phase] : null;

  return (
    <div className="@container rounded-panel border border-line bg-surface shadow-raised transition-colors duration-fast focus-within:border-accent" data-testid="composer" data-subject={subject}>
      {subject === "photo" && (
        <div className="space-y-3 border-b border-line px-4 py-4 @xl:px-5" data-testid="quick-photo">
          {quick.item ? (
            <QuickPhotoPreview item={quick.item} onRemove={submitting ? undefined : quick.remove} />
          ) : (
            <PhotoDropzone multiple={false} onFiles={quick.pick} disabled={submitting} />
          )}
          <ConsentCheckbox checked={quick.consent} onChange={quick.setConsent} disabled={submitting} />
          {quick.problem && (
            <Alert tone="bad" title={quick.problem.title} testId="quick-photo-problem">
              {quick.problem.detail}
            </Alert>
          )}
        </div>
      )}

      <div className="relative px-4 pt-4 @xl:px-5 @xl:pt-5">
        <Textarea
          rows={3}
          value={draft.prompt}
          maxLength={LIMITS.prompt.max}
          onChange={(e) => set({ prompt: e.target.value })}
          placeholder={target ? `Describe a scene for ${target.name}…` : "Describe a scene…"}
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
            <li key={i.label} className="min-w-0 max-w-full">
              <button
                type="button"
                onClick={() => set({ prompt: i.prompt })}
                title={i.prompt}
                className="max-w-full truncate rounded-pill border border-line px-2.5 py-0.5 text-caption text-muted transition-colors duration-fast hover:border-line-control hover:text-fg focus-ring"
              >
                {i.label}
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3 space-y-2.5 border-t border-line px-4 py-3 @xl:px-5 @3xl:flex @3xl:flex-wrap @3xl:items-center @3xl:gap-x-6 @3xl:space-y-0">
        <PickerGroup title="How many">
          <SegmentedControl
            label="How many"
            options={countOptions}
            value={n}
            onValueChange={(v) => set({ numImages: v })}
            testId="image-count-picker"
            slotProps={{ item: { className: "min-w-8 font-mono tabular-nums" } }}
          />
        </PickerGroup>
        <div className="flex min-w-0 items-center gap-x-2">
          <label htmlFor={layoutId} className="w-20 shrink-0 text-label uppercase text-muted @xl:w-auto">
            Layout
          </label>
          <Select
            id={layoutId}
            size="sm"
            options={layoutOptions}
            value={preset?.label ?? "custom"}
            onChange={(e) => {
              const p = LAYOUT_PRESETS.find((x) => x.label === e.target.value);
              if (p) setS({ width: p.w, height: p.h });
            }}
            className="w-44"
            testId="layout-select"
          />
        </div>
      </div>

      {advanced && (
        <div id={panelId} className="animate-fade-up space-y-4 border-t border-line px-4 py-4 @xl:px-5">
          {subject !== "nobody" && (
            <div className="space-y-2">
              <p aria-hidden className="text-label uppercase text-muted">
                Method
              </p>
              <SegmentedControl
                label="Face method"
                options={loraReady ? METHOD_OPTIONS_WITH_LORA : METHOD_OPTIONS}
                value={methodValue}
                onValueChange={(v) => set({ faceMethod: v })}
                testId="method-picker"
              />
            </div>
          )}
          <FormFields<AdvancedValues> fields={fields} values={values} onChange={onAdvanced} columns={2} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 @xl:px-5">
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
          Advanced settings
          <ChevronDown aria-hidden className={cn("transition-transform duration-fast", advanced && "rotate-180")} />
        </Button>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-3">
          {busyText ? (
            <span role="status" className="flex min-w-0 items-center gap-1.5 text-caption text-muted" data-testid="quick-photo-status">
              <Spinner size="sm" label="" />
              <span>{busyText}</span>
            </span>
          ) : (
            blocked && (
              <span className="flex min-w-0 items-center gap-1.5 text-caption text-warn">
                <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
                <span>{blocked}</span>
              </span>
            )
          )}
          <Kbd keys={["Ctrl", "Enter"]} className="hidden @2xl:inline-flex" aria-label="Shortcut: Control plus Enter" />
          <Button onClick={submit} disabled={!canSubmit} loading={submitting} testId="generate-button" leadingIcon={Sparkles}>
            {n > 1 ? `Generate ${n}` : "Generate"}
          </Button>
        </div>
      </div>
    </div>
  );
}
