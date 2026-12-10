"use client";
import { Clapperboard } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Field } from "@/components/ds/field/field";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Slider } from "@/components/ds/slider/slider";
import { Textarea } from "@/components/ds/textarea/textarea";
import { ASPECT_OPTIONS, DURATION_OPTIONS } from "@/lib/ui-config/video-options";
import { DEFAULT_VIDEO_CAPABILITIES, type VideoCapabilities } from "@/lib/video-capabilities";
import {
  DEFAULT_VIDEO,
  VIDEO_DURATIONS,
  VIDEO_INTENSITY,
  VIDEO_PROMPT_MAX,
  type VideoAspect,
  type VideoCamera,
  type VideoDuration,
} from "@/lib/video-schemas";
import { intensityWord } from "@/lib/video-types";
import { CameraPicker } from "./camera-picker";
import { EMPTY_CANDIDATES, EndFrameField } from "./end-frame-field";
import type { EndFrameCandidates, EndFrameChoice } from "./end-frame-picker";

export type AnimateValues = {
  prompt: string;
  durationS: VideoDuration;
  camera: VideoCamera;
  intensity: number;
  aspect: VideoAspect;
  endFrame: EndFrameChoice | null;
};

export type AnimateFormProps = {
  /** The start image. `id` (image or photo id) is never offered as the end frame. */
  source: { thumbnailUrl: string | null; label: string; loading?: boolean; id?: string | null };
  defaults?: Partial<AnimateValues>;
  onSubmit: (values: AnimateValues) => void | Promise<void>;
  /** What the current video engine can make; the rest is greyed out (V3). */
  capabilities?: VideoCapabilities;
  /** The end frame picker's lists (owned by the page; lazily loaded). */
  endFrame?: EndFrameCandidates;
  /** The request is in flight: the button shows a spinner and ignores clicks. */
  busy?: boolean;
  /** A message from the API (problem detail), shown above the button. */
  error?: string | null;
  /** Why nothing can be animated right now (e.g. the cloud budget is used up): the button stays off and this shows. */
  blockedReason?: string | null;
  className?: string;
};

/** Length in code points (matches the API and Postgres char_length). */
const cpLen = (s: string) => [...s].length;

/**
 * Animate one still image: start -> optional end frame, prompt, camera preset, intensity, duration and aspect.
 * Presentational: the page posts. Options the engine cannot make are disabled; a chosen one it lost falls back.
 */
export function AnimateForm({
  source,
  defaults,
  onSubmit,
  capabilities: caps = DEFAULT_VIDEO_CAPABILITIES,
  endFrame: candidates = EMPTY_CANDIDATES,
  busy = false,
  error,
  blockedReason,
  className,
}: AnimateFormProps) {
  const [prompt, setPrompt] = useState(defaults?.prompt ?? "");
  const [durationPick, setDuration] = useState<VideoDuration>(defaults?.durationS ?? DEFAULT_VIDEO.durationS);
  const [cameraPick, setCamera] = useState<VideoCamera>(defaults?.camera ?? DEFAULT_VIDEO.camera);
  const [intensity, setIntensity] = useState<number>(defaults?.intensity ?? DEFAULT_VIDEO.intensity);
  const [aspectPick, setAspect] = useState<VideoAspect>(defaults?.aspect ?? DEFAULT_VIDEO.aspect);
  const [endPick, setEndFrame] = useState<EndFrameChoice | null>(defaults?.endFrame ?? null);
  const sending = useRef(false);

  // Effective values: an option the engine cannot make (now) falls back instead of being sent. `auto` is always
  // offered (the capability rule guarantees it; a hand-built list without it still gets it).
  const cameras: readonly VideoCamera[] = caps.cameras.includes("auto") ? caps.cameras : ["auto", ...caps.cameras];
  const camera: VideoCamera = cameras.includes(cameraPick) ? cameraPick : "auto";
  const endFrame = caps.endFrame ? endPick : null;
  const durationS: VideoDuration = caps.durations.includes(durationPick)
    ? durationPick
    : ((VIDEO_DURATIONS as readonly number[]).find((d) => caps.durations.includes(d)) as VideoDuration | undefined) ?? durationPick;
  const aspect: VideoAspect = caps.aspects.includes(aspectPick) ? aspectPick : (caps.aspects[0] ?? aspectPick);
  const intensityOff = camera === "static" || !caps.intensity;

  const len = cpLen(prompt);
  const tooLong = len > VIDEO_PROMPT_MAX;
  const blank = prompt.trim().length === 0;
  const disabled = blank || tooLong || Boolean(blockedReason);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled || busy || sending.current) return; // a double click sends once
    sending.current = true;
    try {
      await onSubmit({ prompt, durationS, camera, intensity, aspect, endFrame });
    } finally {
      sending.current = false;
    }
  };

  const durations = DURATION_OPTIONS.map((o) => ({ ...o, disabled: !caps.durations.includes(o.value) }));
  const aspects = ASPECT_OPTIONS.map((o) => ({ ...o, disabled: !caps.aspects.includes(o.value) }));

  return (
    <form onSubmit={submit} className={cn("grid gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]", className)} data-testid="animate-form" noValidate>
      <EndFrameField source={source} enabled={caps.endFrame} value={endFrame} onChange={setEndFrame} candidates={candidates} className="md:sticky md:top-20" />
      <div className="min-w-0 space-y-5">
        <Field
          label="Prompt"
          required
          hint={`Describe the motion. ${len}/${VIDEO_PROMPT_MAX} characters.`}
          error={tooLong ? `Use at most ${VIDEO_PROMPT_MAX} characters.` : undefined}
        >
          <Textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} testId="animate-prompt" placeholder="subtle natural motion" />
        </Field>
        <section className="space-y-2">
          {/* The radiogroup carries the name "Camera" itself; this is the visible label. */}
          <p aria-hidden className="text-label uppercase text-muted">
            Camera
          </p>
          <CameraPicker value={camera} onValueChange={setCamera} supported={cameras} previewSrc={source.thumbnailUrl} intensity={intensityOff ? VIDEO_INTENSITY.default : intensity} />
        </section>
        <Slider
          id="animate-intensity"
          label="Intensity"
          min={VIDEO_INTENSITY.min}
          max={VIDEO_INTENSITY.max}
          step={5}
          value={intensity}
          onValueChange={setIntensity}
          format={(v) => (intensityOff ? "-" : `${v} · ${intensityWord(v)}`)}
          disabled={intensityOff}
          hint={
            camera === "static"
              ? "Static has no camera move."
              : !caps.intensity
                ? "The current video engine ignores intensity."
                : "How strong the camera move is. 50 is the standard strength."
          }
          testId="animate-intensity"
        />
        <Field label="Duration">
          <SegmentedControl label="Duration" options={durations} value={durationS} onValueChange={setDuration} testId="animate-duration" />
        </Field>
        <Field label="Aspect">
          <SegmentedControl label="Aspect" options={aspects} value={aspect} onValueChange={setAspect} testId="animate-aspect" />
        </Field>
        {blockedReason && (
          <Alert tone="warn" testId="animate-blocked">
            {blockedReason}
          </Alert>
        )}
        {error && (
          <Alert tone="bad" testId="animate-error">
            {error}
          </Alert>
        )}
        <Button type="submit" size="lg" leadingIcon={Clapperboard} disabled={disabled} loading={busy} className="w-full md:w-auto" testId="animate-submit">
          Animate
        </Button>
      </div>
    </form>
  );
}
