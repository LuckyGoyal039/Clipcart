"use client";
import { AlertTriangle, ArrowRight, ChevronDown, LayoutGrid } from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Dropzone, UploadGrid } from "@/components/ds/dropzone/dropzone";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Select } from "@/components/ds/select/select";
import { Switch } from "@/components/ds/switch/switch";
import { Textarea } from "@/components/ds/textarea/textarea";
import { notify } from "@/components/ds/toast/toast";
import { ConsentCheckbox } from "@/components/consent-checkbox";
import {
  SCRIPT_MAX_S,
  SCRIPT_MODEL_LABELS,
  SCRIPT_MODELS,
  SCRIPT_STYLE_MAX,
  SCRIPT_TEXT_MAX,
  type ScriptAspect,
  type ScriptLineProblem,
  type ScriptModel,
} from "@/lib/script-schemas";
import { SCRIPT_IMAGE_MAX_BYTES, SCRIPT_IMAGES_MAX, type ScriptImage } from "./script-uploads";

export const SCRIPT_PLACEHOLDER = [
  "@ a small café, morning",
  "Anna (a woman in her 30s, red coat) waits at a table by the window.",
  "ANNA: You're late again.",
  "Ben (a tall man with a grey beard): The train stopped twice. I'm sorry.",
  "Anna smiles and pushes a cup of coffee across the table.",
  "ANNA: I ordered for you.",
].join("\n");

const ASPECTS: { value: ScriptAspect; label: string; testId: string }[] = [
  { value: "landscape", label: "Landscape 16:9", testId: "script-aspect-landscape" },
  { value: "portrait", label: "Portrait 9:16", testId: "script-aspect-portrait" },
  { value: "square", label: "Square", testId: "script-aspect-square" },
];

const TIPS: [string, string][] = [
  ["NAME: what they say", "A line starting with a name and a colon is dialogue, spoken in that character's voice with moving lips."],
  ["Name (description): …", "Brackets after a name the first time describe the character (“a tall man with a grey beard”): it shapes their picture and voice."],
  ["@ place", "Starts a new place (“@ a rainy street at night”). Screenplay sluglines like “INT. KITCHEN - DAY” work too."],
  ["Any other line", "Action: shown as a wide shot with everyone named in it, and read by the narrator when the narrator is on."],
];

export type ScriptWriterValues = {
  story: string;
  narrator: boolean;
  aspect: ScriptAspect;
  style: string;
  model: ScriptModel;
};

export type ScriptEstimate = { seconds: number; scenes: number; characters: number };

export type ScriptWriterProps = {
  values: ScriptWriterValues;
  onChange: (patch: Partial<ScriptWriterValues>) => void;
  images: ScriptImage[];
  onAddImages: (files: File[]) => void;
  onRemoveImage: (key: string) => void;
  consent: boolean;
  onConsentChange: (v: boolean) => void;
  /** The live plan of the story (null while it is empty). */
  estimate: ScriptEstimate | null;
  /** Problems that stop the video, by line (line 0 = the whole story). */
  problems: ScriptLineProblem[];
  /** A story with no named characters is all narration: the narrator stays on. */
  narratorLocked?: boolean;
  onNext: () => void;
  error?: string | null;
  className?: string;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "about 4 min 20 s · 52 scenes · 3 characters": never more than 12:00 (a longer story is cut, without a warning). */
export function estimateLine(e: ScriptEstimate): string {
  const t = Math.max(0, Math.min(SCRIPT_MAX_S, Math.round(e.seconds)));
  const m = Math.floor(t / 60);
  const s = t % 60;
  const time = m === 0 ? `${s} s` : s === 0 ? `${m} min` : `${m} min ${s} s`;
  return `about ${time} · ${plural(e.scenes, "scene")} · ${plural(e.characters, "character")}`;
}

/**
 * Step 1 of "New video" (Write): the story as plain text (names with a colon speak, "@" lines are places, anything
 * else is action), optional images of the characters (in memory until the cast step uploads them, with the face-use
 * consent), the narrator, the shape and the look. The story is parsed live with the rules the server uses.
 */
export function ScriptWriter({
  values: v,
  onChange,
  images,
  onAddImages,
  onRemoveImage,
  consent,
  onConsentChange,
  estimate,
  problems,
  narratorLocked = false,
  onNext,
  error,
  className,
}: ScriptWriterProps) {
  const empty = v.story.trim() === "";
  const storyProblem = empty ? null : (problems.find((p) => p.line === 0)?.message ?? null);
  const lineProblems = problems.filter((p) => p.line > 0);
  const length = [...v.story].length;
  const imagesBusy = images.some((i) => i.status === "preparing");
  const needsConsent = images.some((i) => i.status === "ready") && !consent;
  const missing = empty
    ? "Write or paste your story first."
    : problems.length > 0
      ? "Fix the lines marked above."
      : imagesBusy
        ? "Preparing the images…"
        : needsConsent
          ? "Confirm you may use these faces."
          : null;

  return (
    <div className={cn("space-y-6", className)} data-testid="script-writer">
      <Card className="space-y-5">
        <Field
          label="Add your story"
          hint="Paste a story or a script. Names with a colon speak (“ANNA: Hello”), “@ place” lines set the scene, every other line is action."
          error={storyProblem ?? undefined}
          aside={
            <span className={cn("text-caption tabular-nums", length > SCRIPT_TEXT_MAX ? "text-bad" : "text-muted")} data-testid="script-count">
              {length.toLocaleString("en-US")} / {SCRIPT_TEXT_MAX.toLocaleString("en-US")}
            </span>
          }
        >
          <Textarea
            value={v.story}
            onChange={(e) => onChange({ story: e.target.value })}
            dir="auto"
            rows={14}
            resize="vertical"
            placeholder={SCRIPT_PLACEHOLDER}
            className="font-mono text-sm"
            testId="script-story"
          />
        </Field>
        <p className="text-sm tabular-nums text-fg" aria-live="polite" data-testid="script-estimate">
          {estimate && !empty ? estimateLine(estimate) : "about 0 s · 0 scenes · 0 characters"}
        </p>
        {lineProblems.length > 0 && (
          <ul className="space-y-1 text-caption text-bad" data-testid="script-problems">
            {lineProblems.slice(0, 20).map((p) => (
              <li key={`${p.line}-${p.message}`} className="flex items-start gap-1.5" data-testid="script-problem">
                <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Line {p.line}: {p.message}
              </li>
            ))}
            {lineProblems.length > 20 && <li>…and {lineProblems.length - 20} more.</li>}
          </ul>
        )}
        <details className="group rounded-xl border border-line bg-surface-2 px-3 py-2" data-testid="script-tips">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded text-sm font-medium text-fg focus-ring [&::-webkit-details-marker]:hidden">
            <ChevronDown aria-hidden className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180" />
            Format tips
          </summary>
          <dl className="mt-2 space-y-2 pb-1">
            {TIPS.map(([k, d]) => (
              <div key={k}>
                <dt className="font-mono text-caption text-fg">{k}</dt>
                <dd className="text-caption text-muted">{d}</dd>
              </div>
            ))}
          </dl>
        </details>
      </Card>

      <Card className="space-y-4">
        <div>
          <h2 className="text-label uppercase text-muted">Add images (optional)</h2>
          <p className="mt-1 text-caption text-muted">
            A picture of each character, up to {SCRIPT_IMAGES_MAX}. Name the file after the character (“Anna.jpg”) or add them in the order they appear.
            Characters without one get an AI portrait made from their description.
          </p>
        </div>
        <Dropzone
          label="Drop images here or browse"
          hint="JPEG, PNG or WebP · one clear face · max 10 MB each"
          accept={["image/jpeg", "image/png", "image/webp"]}
          maxSizeBytes={SCRIPT_IMAGE_MAX_BYTES}
          maxFiles={SCRIPT_IMAGES_MAX}
          count={images.length}
          disabled={images.length >= SCRIPT_IMAGES_MAX}
          inputTestId="script-image-input"
          testId="script-image-dropzone"
          onFiles={(accepted, rejected) => {
            if (accepted.length) onAddImages(accepted);
            if (rejected.length) notify.error(`${plural(rejected.length, "file")} not added`, { description: rejected.map((r) => r.reason).join(" · ") });
          }}
        />
        {images.length > 0 && (
          <>
            <UploadGrid
              testId="script-image-grid"
              className="grid-cols-3 sm:grid-cols-4 md:grid-cols-6"
              onRemove={onRemoveImage}
              items={images.map((i) => ({
                key: i.key,
                name: i.name,
                previewUrl: i.previewUrl,
                status: i.status === "preparing" ? "preparing" : i.status === "failed" ? "error" : "ready",
                error: i.error,
                removable: true,
              }))}
            />
            <ConsentCheckbox checked={consent} onChange={onConsentChange} testId="script-consent" />
          </>
        )}
      </Card>

      <Card className="space-y-5">
        <Switch
          label="Narrator"
          description={
            narratorLocked
              ? "Nobody in this story speaks, so the narrator reads it."
              : "Reads the action lines aloud. Off: action scenes have no voice."
          }
          checked={v.narrator || narratorLocked}
          disabled={narratorLocked}
          onChange={(e) => onChange({ narrator: e.target.checked })}
          testId="script-narrator"
        />
        <Field label="Video model" hint="A longer story is cut at the model's limit.">
          <Select
            options={SCRIPT_MODELS.map((m) => ({ value: m, label: SCRIPT_MODEL_LABELS[m] }))}
            value={v.model}
            onChange={(e) => onChange({ model: e.target.value as ScriptModel })}
            testId="script-model"
          />
        </Field>
        <Field label="Shape">
          <SegmentedControl label="Shape" options={ASPECTS} value={v.aspect} onValueChange={(aspect) => onChange({ aspect })} testId="script-aspect" />
        </Field>
        <Field label="Style (optional)" hint="Added to every picture, e.g. “cinematic, 35mm film, warm light”.">
          <Input value={v.style} onChange={(e) => onChange({ style: e.target.value })} maxLength={SCRIPT_STYLE_MAX} testId="script-style" />
        </Field>
      </Card>

      {error && (
        <Alert tone="bad" testId="script-error">
          {error}
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="lg" trailingIcon={ArrowRight} disabled={missing !== null} onClick={onNext} testId="script-next">
          Next: the cast
        </Button>
        {missing && (
          <p className="text-caption text-muted" data-testid="script-missing">
            {missing}
          </p>
        )}
      </div>
      <p className="text-caption text-muted">
        Want to pick every shot yourself?{" "}
        <Link href="/story" className="inline-flex items-center gap-1 rounded text-fg underline underline-offset-2 focus-ring" data-testid="script-storyboard-link">
          <LayoutGrid aria-hidden className="h-3.5 w-3.5" />
          Pick every shot yourself → storyboard
        </Link>
      </p>
    </div>
  );
}
