"use client";
import { MessageSquareText } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Field } from "@/components/ds/field/field";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Textarea } from "@/components/ds/textarea/textarea";
import { TALK_ASPECT_OPTIONS } from "@/lib/ui-config/talking-options";
import { SCRIPT_MAX, SCRIPT_MESSAGES, estimateSpeechSeconds, scriptLength, scriptProblem } from "@/lib/talking-schemas";
import type { VideoAspect } from "@/lib/video-schemas";
import { DEFAULT_VOICE, type VoiceId } from "@/lib/voices";
import { VoicePicker } from "./voice-picker";

export type TalkingValues = { script: string; voice: VoiceId; aspect: VideoAspect };

export type TalkingFormProps = {
  source: { thumbnailUrl: string | null; label: string; loading?: boolean };
  defaults?: Partial<TalkingValues>;
  onSubmit: (values: TalkingValues) => void | Promise<void>;
  /** The request is in flight: the button shows a spinner and ignores clicks. */
  busy?: boolean;
  /** A message from the API (problem detail), shown above the button. */
  error?: string | null;
  className?: string;
};

/**
 * Make one still image talk: a script, a voice and an aspect. Presentational: the page posts.
 *
 * The script is checked with the API's own rules (scriptProblem), so the form refuses what the API would 422,
 * including non-Latin scripts ("English only for now with this voice"). The counter is in code points, and
 * the textarea has no maxLength because that counts UTF-16 units (an emoji would count twice).
 */
export function TalkingForm({ source, defaults, onSubmit, busy = false, error, className }: TalkingFormProps) {
  const [script, setScript] = useState(defaults?.script ?? "");
  const [voice, setVoice] = useState<VoiceId>(defaults?.voice ?? DEFAULT_VOICE);
  const [aspect, setAspect] = useState<VideoAspect>(defaults?.aspect ?? "source");
  const [touched, setTouched] = useState(false);
  const sending = useRef(false);

  const len = scriptLength(script);
  const problem = scriptProblem(script);
  const showProblem = problem !== null && (touched || script.length > 0);
  const disabled = problem !== null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled || busy || sending.current) return; // a double click sends once
    sending.current = true;
    try {
      await onSubmit({ script, voice, aspect });
    } finally {
      sending.current = false;
    }
  };

  return (
    <form onSubmit={submit} className={cn("grid gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]", className)} data-testid="talk-form" noValidate>
      <Card padding="sm" className="h-fit">
        <ImageFrame
          src={source.thumbnailUrl}
          alt={source.label}
          state={source.loading ? "loading" : source.thumbnailUrl ? "ready" : "empty"}
          aspect="square"
          testId="talk-source"
        />
        <p className="mt-2 truncate text-caption text-muted">{source.label}</p>
      </Card>
      <div className="space-y-5">
        <Field
          label="Script"
          required
          hint={`What the photo says, up to about 3 minutes. The voices speak English only for now. About ${estimateSpeechSeconds(script)} s.`}
          error={showProblem ? SCRIPT_MESSAGES[problem] : undefined}
          aside={
            <span className={cn("text-caption tabular-nums", len > SCRIPT_MAX ? "text-bad" : "text-muted")} data-testid="talk-count">
              {len} / {SCRIPT_MAX}
            </span>
          }
        >
          <Textarea
            value={script}
            onChange={(e) => {
              setScript(e.target.value);
              setTouched(true);
            }}
            onBlur={() => setTouched(true)}
            dir="auto"
            rows={5}
            testId="talk-script"
            placeholder="Hi! Thanks for stopping by."
          />
        </Field>
        <VoicePicker value={voice} onValueChange={setVoice} />
        <Field label="Aspect">
          <SegmentedControl label="Aspect" options={TALK_ASPECT_OPTIONS} value={aspect} onValueChange={setAspect} testId="talk-aspect" />
        </Field>
        {error && (
          <Alert tone="bad" testId="talk-error">
            {error}
          </Alert>
        )}
        <Button type="submit" size="lg" leadingIcon={MessageSquareText} disabled={disabled} loading={busy} testId="talk-submit">
          Make it talk
        </Button>
      </div>
    </form>
  );
}
