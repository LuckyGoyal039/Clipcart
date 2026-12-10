"use client";
import { Clapperboard } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Textarea } from "@/components/ds/textarea/textarea";
import { ASPECT_OPTIONS, DURATION_OPTIONS, MOTION_OPTIONS } from "@/lib/ui-config/video-options";
import { DEFAULT_VIDEO, VIDEO_PROMPT_MAX, type VideoAspect, type VideoDuration, type VideoMotion } from "@/lib/video-schemas";

export type AnimateValues = { prompt: string; durationS: VideoDuration; motion: VideoMotion; aspect: VideoAspect };

export type AnimateFormProps = {
  source: { thumbnailUrl: string | null; label: string; loading?: boolean };
  defaults?: Partial<AnimateValues>;
  onSubmit: (values: AnimateValues) => void | Promise<void>;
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

/** Animate one still image: prompt, duration, motion preset and aspect. Presentational: the page posts. */
export function AnimateForm({ source, defaults, onSubmit, busy = false, error, blockedReason, className }: AnimateFormProps) {
  const [prompt, setPrompt] = useState(defaults?.prompt ?? "");
  const [durationS, setDuration] = useState<VideoDuration>(defaults?.durationS ?? DEFAULT_VIDEO.durationS);
  const [motion, setMotion] = useState<VideoMotion>(defaults?.motion ?? DEFAULT_VIDEO.motion);
  const [aspect, setAspect] = useState<VideoAspect>(defaults?.aspect ?? DEFAULT_VIDEO.aspect);
  const sending = useRef(false);

  const len = cpLen(prompt);
  const tooLong = len > VIDEO_PROMPT_MAX;
  const blank = prompt.trim().length === 0;
  const disabled = blank || tooLong || Boolean(blockedReason);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled || busy || sending.current) return; // a double click sends once
    sending.current = true;
    try {
      await onSubmit({ prompt, durationS, motion, aspect });
    } finally {
      sending.current = false;
    }
  };

  return (
    <form onSubmit={submit} className={cn("grid gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]", className)} data-testid="animate-form" noValidate>
      <Card padding="sm" className="h-fit">
        <ImageFrame
          src={source.thumbnailUrl}
          alt={source.label}
          state={source.loading ? "loading" : source.thumbnailUrl ? "ready" : "empty"}
          aspect="square"
          testId="animate-source"
        />
        <p className="mt-2 truncate text-caption text-muted">{source.label}</p>
      </Card>
      <div className="space-y-5">
        <Field
          label="Prompt"
          required
          hint={`Describe the motion. ${len}/${VIDEO_PROMPT_MAX} characters.`}
          error={tooLong ? `Use at most ${VIDEO_PROMPT_MAX} characters.` : undefined}
        >
          <Textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} testId="animate-prompt" placeholder="subtle natural motion" />
        </Field>
        <Field label="Duration">
          <SegmentedControl label="Duration" options={DURATION_OPTIONS} value={durationS} onValueChange={setDuration} testId="animate-duration" />
        </Field>
        <Field label="Motion">
          <SegmentedControl label="Motion" options={MOTION_OPTIONS} value={motion} onValueChange={setMotion} testId="animate-motion" />
        </Field>
        <Field label="Aspect">
          <SegmentedControl label="Aspect" options={ASPECT_OPTIONS} value={aspect} onValueChange={setAspect} testId="animate-aspect" />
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
        <Button type="submit" size="lg" leadingIcon={Clapperboard} disabled={disabled} loading={busy} testId="animate-submit">
          Animate
        </Button>
      </div>
    </form>
  );
}
