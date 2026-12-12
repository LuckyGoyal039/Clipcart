"use client";
import { Megaphone, RotateCcw } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Field } from "@/components/ds/field/field";
import { Input } from "@/components/ds/input/input";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import { Textarea } from "@/components/ds/textarea/textarea";
import { AD_LIMITS, DEFAULT_CTA, adFieldProblem, buildAdScript, type AdTone } from "@/lib/ad-script";
import { AD_ASPECT_OPTIONS, AD_DEFAULTS, AD_TONE_OPTIONS } from "@/lib/ui-config/ad-options";
import { SCRIPT_MAX, SCRIPT_MESSAGES, estimateSpeechSeconds, scriptLength, scriptProblem } from "@/lib/talking-schemas";
import type { VideoAspect } from "@/lib/video-schemas";
import { DEFAULT_VOICE, type VoiceId } from "@/lib/voices";
import type { TalkingValues } from "./talking-form";
import { VoicePicker } from "./voice-picker";

export type AdFormProps = {
  /** The presenter column (the page's character and picture picker). */
  presenter: ReactNode;
  /** A picture is chosen: until then the button stays disabled. */
  presenterReady: boolean;
  /** Receives exactly what POST /api/v1/videos/talking takes besides the source. */
  onSubmit: (values: TalkingValues) => void | Promise<void>;
  busy?: boolean;
  error?: string | null;
  className?: string;
};

type FieldName = "product" | "point0" | "point1" | "point2" | "cta";

/**
 * "Create an ad": product, selling points, call to action and tone build a script from templates (lib/ad-script.ts),
 * shown in an editable textarea. Once the words are edited they stay as typed until "Rebuild from the fields".
 * Presentational: the page posts the talking video.
 */
export function AdForm({ presenter, presenterReady, onSubmit, busy = false, error, className }: AdFormProps) {
  const [product, setProduct] = useState("");
  const [points, setPoints] = useState<string[]>(() => Array.from({ length: AD_DEFAULTS.pointCount }, () => ""));
  const [cta, setCta] = useState("");
  const [tone, setTone] = useState<AdTone>(AD_DEFAULTS.tone);
  const [voice, setVoice] = useState<VoiceId>(DEFAULT_VOICE);
  const [aspect, setAspect] = useState<VideoAspect>(AD_DEFAULTS.aspect);
  const [edited, setEdited] = useState<string | null>(null);
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({});
  const sending = useRef(false);

  const problems: Record<FieldName, string | null> = {
    product: adFieldProblem(product, AD_LIMITS.product, true),
    point0: adFieldProblem(points[0], AD_LIMITS.point, true),
    point1: adFieldProblem(points[1], AD_LIMITS.point, true),
    point2: adFieldProblem(points[2], AD_LIMITS.point, false),
    cta: adFieldProblem(cta, AD_LIMITS.cta, false),
  };
  const shown = (name: FieldName, value: string) => (touched[name] || value.length > 0 ? (problems[name] ?? undefined) : undefined);
  const fieldsOk = Object.values(problems).every((p) => p === null);

  const built = buildAdScript({ product, points, cta, tone });
  const script = edited ?? built;
  const len = scriptLength(script);
  const problem = scriptProblem(script);
  const disabled = !presenterReady || !fieldsOk || problem !== null;

  const touch = (name: FieldName) => () => setTouched((t) => ({ ...t, [name]: true }));
  const setPoint = (i: number, v: string) => setPoints((ps) => ps.map((p, j) => (j === i ? v : p)));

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
    <form onSubmit={submit} className={cn("grid gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]", className)} data-testid="ad-form" noValidate>
      <div className="h-fit md:sticky md:top-20">{presenter}</div>
      <div className="space-y-5">
        <Field label="Product" required hint={`Up to ${AD_LIMITS.product} characters.`} error={shown("product", product)}>
          <Input value={product} onChange={(e) => setProduct(e.target.value)} onBlur={touch("product")} testId="ad-product" placeholder="Sunny Socks" />
        </Field>
        <fieldset className="space-y-3">
          <legend className="text-label uppercase text-muted">Selling points</legend>
          {points.map((value, i) => {
            const name = `point${i}` as FieldName;
            return (
              <Field
                key={name}
                label={i < AD_LIMITS.minPoints ? `Point ${i + 1}` : `Point ${i + 1} (optional)`}
                required={i < AD_LIMITS.minPoints}
                error={shown(name, value)}
              >
                <Input value={value} onChange={(e) => setPoint(i, e.target.value)} onBlur={touch(name)} testId={`ad-point-${i + 1}`} />
              </Field>
            );
          })}
        </fieldset>
        <Field label="Call to action" hint={`Optional. Without one the ad ends with “${DEFAULT_CTA}”.`} error={shown("cta", cta)}>
          <Input value={cta} onChange={(e) => setCta(e.target.value)} onBlur={touch("cta")} testId="ad-cta" placeholder={DEFAULT_CTA} />
        </Field>
        <Field label="Tone">
          <SegmentedControl label="Tone" options={AD_TONE_OPTIONS} value={tone} onValueChange={setTone} testId="ad-tone" />
        </Field>
        <Field
          label="Script"
          required
          hint={`You can edit the words. About ${estimateSpeechSeconds(script)} s.`}
          error={problem ? SCRIPT_MESSAGES[problem] : undefined}
          aside={
            <span className={cn("text-caption tabular-nums", len > SCRIPT_MAX ? "text-bad" : "text-muted")} data-testid="ad-count">
              {len} / {SCRIPT_MAX}
            </span>
          }
        >
          <Textarea value={script} onChange={(e) => setEdited(e.target.value)} dir="auto" rows={6} testId="ad-script" />
        </Field>
        {edited !== null && (
          <Button variant="ghost" size="sm" leadingIcon={RotateCcw} onClick={() => setEdited(null)} testId="ad-script-rebuild">
            Rebuild from the fields
          </Button>
        )}
        <VoicePicker value={voice} onValueChange={setVoice} />
        <Field label="Aspect">
          <SegmentedControl label="Aspect" options={AD_ASPECT_OPTIONS} value={aspect} onValueChange={setAspect} testId="ad-aspect" />
        </Field>
        {error && (
          <Alert tone="bad" testId="ad-error">
            {error}
          </Alert>
        )}
        <Button type="submit" size="lg" leadingIcon={Megaphone} disabled={disabled} loading={busy} testId="ad-submit">
          Make the ad
        </Button>
      </div>
    </form>
  );
}
