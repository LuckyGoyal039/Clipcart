"use client";
/**
 * The Face match game: two photos in, one "how alike" score out. Upload both (resized in the browser), start the
 * compare, poll it every 2 s. The score is the ArcFace cosine the bench uses, shown as a % with the same band label as
 * generated images (components/score.tsx scoreBand). The photos are deleted on the server once scored.
 */
import { RotateCcw, ScanFace } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ds/alert/alert";
import { Button } from "@/components/ds/button/button";
import { Card } from "@/components/ds/card/card";
import { Checkbox } from "@/components/ds/checkbox/checkbox";
import { Dropzone } from "@/components/ds/dropzone/dropzone";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { ScoreBadge, type ScoreTone } from "@/components/ds/score/score";
import { Spinner } from "@/components/ds/spinner/spinner";
import { PHOTO_ACCEPT } from "@/components/photo-uploader";
import { scoreBand } from "@/components/score";
import { ApiProblem, api } from "@/lib/api";
import type { FaceCompare, FaceCompareUploads } from "@/lib/api-types";
import { preparePhoto } from "@/lib/resize";
import { SignUpNotice, useGuest } from "@/components/guest";

type Side = "a" | "b";
type Picked = { file: File; url: string };
type Phase = "pick" | "uploading" | "comparing" | "done" | "failed";

const POLL_MS = 2000;

/** One plain sentence for the result. */
export function explainFaceCompare(r: Pick<FaceCompare, "score" | "faceA" | "faceB">): string {
  if (r.score == null) {
    if (!r.faceA && !r.faceB) return "We could not find a clear face in either photo, so there is nothing to compare.";
    return `We could not find a clear face in photo ${r.faceA ? "B" : "A"}, so there is nothing to compare.`;
  }
  const sentence: Record<ScoreTone, string> = {
    strong: "A face-recognition model reads these two faces as the same person.",
    likely: "Most face-recognition systems would call these two faces the same person.",
    weak: "There is some resemblance, but a face-recognition system would hesitate to call them the same person.",
    different: "A face-recognition model reads these as two different people.",
    none: "We could not find a clear face to compare.",
  };
  return sentence[bandOf(r.score).tone];
}

const bandOf = (score: number | null) =>
  scoreBand({ faceDetected: score != null, scores: { arcface: score, facenet: null, identityPass: null, clip: null } });

/** The % shown: the cosine as a percentage, never below 0. */
export const percentOf = (score: number) => Math.round(Math.max(0, score) * 100);

const FAILED: Record<string, string> = {
  TIMEOUT: "No worker picked this up in time. Try again.",
  BUDGET_EXHAUSTED: "The cloud budget is used up for now. Try again later.",
  SERVICE_PAUSED: "Face match is paused by the site owner right now. Try again later.",
  VALIDATION_FAILED: "A photo could not be read. Pick both photos again.",
};

function problemText(e: unknown): string {
  if (e instanceof ApiProblem) return `${e.problem.detail ?? e.problem.title} (${e.code})`;
  return e instanceof Error ? e.message : "Something went wrong.";
}

function PhotoSlot({ side, picked, disabled, onPick }: { side: Side; picked: Picked | null; disabled: boolean; onPick: (f: File) => void }) {
  const label = `Photo ${side.toUpperCase()}`;
  return (
    <div className="space-y-2">
      <h2 className="text-label uppercase text-muted">{label}</h2>
      {picked ? (
        <div className="space-y-2">
          <ImageFrame src={picked.url} alt={`${label} preview`} aspect="square" testId={`face-match-preview-${side}`} />
          <Dropzone
            label={`Change ${label.toLowerCase()}`}
            accept={PHOTO_ACCEPT}
            multiple={false}
            disabled={disabled}
            inputTestId={`face-match-input-${side}`}
            testId={`face-match-dropzone-${side}`}
            className="[&>div]:py-3"
            onFiles={(accepted) => accepted[0] && onPick(accepted[0])}
          />
        </div>
      ) : (
        <Dropzone
          label={`Drop ${label.toLowerCase()} here or browse`}
          hint="JPEG, PNG or WebP · one face works best"
          accept={PHOTO_ACCEPT}
          multiple={false}
          disabled={disabled}
          inputTestId={`face-match-input-${side}`}
          testId={`face-match-dropzone-${side}`}
          onFiles={(accepted) => accepted[0] && onPick(accepted[0])}
        />
      )}
    </div>
  );
}

export function FaceMatch() {
  const [photos, setPhotos] = useState<Record<Side, Picked | null>>({ a: null, b: null });
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState<Phase>("pick");
  const [result, setResult] = useState<FaceCompare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const urls = useRef<string[]>([]);
  const guest = useGuest();

  useEffect(() => {
    const list = urls.current; // the same array for the component's life (reset empties it in place)
    return () => list.forEach((u) => URL.revokeObjectURL(u));
  }, []);

  // Poll the compare until it is done or failed.
  const compareId = result?.id;
  const live = result?.status === "waiting" || result?.status === "running";
  useEffect(() => {
    if (!compareId || !live) return;
    let stop = false;
    const t = setTimeout(async () => {
      try {
        const next = await api<FaceCompare>(`/api/v1/face-compares/${compareId}`);
        if (stop) return;
        setResult(next);
        if (next.status === "done") setPhase("done");
        if (next.status === "failed") setPhase("failed");
      } catch {
        if (!stop) setResult((r) => (r ? { ...r } : r)); // a network blip: poll again
      }
    }, POLL_MS);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [compareId, live, result]);

  const pick = (side: Side, file: File) => {
    const url = URL.createObjectURL(file);
    urls.current.push(url);
    setPhotos((p) => ({ ...p, [side]: { file, url } }));
    setError(null);
  };

  const busy = phase === "uploading" || phase === "comparing";
  const ready = !!photos.a && !!photos.b && consent && !busy;

  const compare = async () => {
    if (!photos.a || !photos.b || !consent) return;
    setPhase("uploading");
    setError(null);
    try {
      const [a, b] = await Promise.all([preparePhoto(photos.a.file), preparePhoto(photos.b.file)]);
      const tickets = await api<FaceCompareUploads>("/api/v1/face-compares/uploads", {
        method: "POST",
        json: { a: { contentType: a.contentType, sizeBytes: a.blob.size }, b: { contentType: b.contentType, sizeBytes: b.blob.size } },
      });
      await Promise.all(
        ([
          [tickets.a, a.blob],
          [tickets.b, b.blob],
        ] as const).map(async ([t, blob]) => {
          const res = await fetch(t.uploadUrl, { method: "PUT", headers: t.headers, body: blob });
          if (!res.ok) throw new Error(`Upload failed (storage returned ${res.status}).`);
        }),
      );
      const started = await api<FaceCompare>("/api/v1/face-compares", {
        method: "POST",
        json: { keyA: tickets.a.key, keyB: tickets.b.key, consent: true },
      });
      setResult(started);
      setPhase(started.status === "done" ? "done" : started.status === "failed" ? "failed" : "comparing");
    } catch (e) {
      setPhase("pick");
      setError(problemText(e));
    }
  };

  const reset = () => {
    urls.current.forEach((u) => URL.revokeObjectURL(u));
    urls.current.length = 0;
    setPhotos({ a: null, b: null });
    setConsent(false);
    setResult(null);
    setError(null);
    setPhase("pick");
  };

  // Guests ("Try it free") get one image; the game needs an account.
  if (guest) return <SignUpNotice what="play Face match" />;

  if ((phase === "done" || phase === "failed") && result) {
    return <ResultCard result={result} photos={photos} onReset={reset} />;
  }

  return (
    <Card testId="face-match-form" className="space-y-6">
      <div className="grid gap-6 sm:grid-cols-2">
        <PhotoSlot side="a" picked={photos.a} disabled={busy} onPick={(f) => pick("a", f)} />
        <PhotoSlot side="b" picked={photos.b} disabled={busy} onPick={(f) => pick("b", f)} />
      </div>
      <Checkbox
        label="I have permission to use both photos"
        description="Both photos are deleted as soon as they are scored."
        checked={consent}
        disabled={busy}
        onChange={(e) => setConsent(e.currentTarget.checked)}
        testId="face-match-consent"
      />
      {error && (
        <Alert tone="bad" title="Could not compare" testId="face-match-error">
          {error}
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button leadingIcon={ScanFace} disabled={!ready} loading={busy} onClick={compare} testId="face-match-compare">
          Compare
        </Button>
        {busy && (
          <span className="flex items-center gap-2 text-caption text-muted" role="status" data-testid="face-match-status">
            <Spinner size="sm" label="" />
            {phase === "uploading" ? "Uploading the photos…" : "Comparing the faces…"}
          </span>
        )}
      </div>
    </Card>
  );
}

function ResultCard({ result, photos, onReset }: { result: FaceCompare; photos: Record<Side, Picked | null>; onReset: () => void }) {
  const failed = result.status === "failed";
  const band = bandOf(result.score);
  return (
    <Card testId="face-match-result" data-status={result.status} className="space-y-6">
      <div className="grid grid-cols-2 gap-4">
        {(["a", "b"] as const).map((side) => (
          <ImageFrame key={side} src={photos[side]?.url} alt={`Photo ${side.toUpperCase()}`} aspect="square" state={photos[side] ? "ready" : "empty"} />
        ))}
      </div>
      {failed ? (
        <Alert tone="bad" title="This compare did not finish" testId="face-match-error">
          {FAILED[result.error ?? ""] ?? "Something went wrong comparing these photos."} ({result.error ?? "INTERNAL"})
        </Alert>
      ) : (
        <div className="space-y-3 text-center" aria-live="polite">
          <p className="text-display font-semibold tabular-nums text-fg" data-testid="face-match-percent">
            {result.score == null ? "–" : `${percentOf(result.score)}%`}
          </p>
          <ScoreBadge value={null} label={band.label} tone={band.tone} testId="face-match-band" />
          <p className="mx-auto max-w-prose text-body text-fg" data-testid="face-match-explain">
            {explainFaceCompare(result)}
          </p>
        </div>
      )}
      <div className="flex justify-center">
        <Button variant="secondary" leadingIcon={RotateCcw} onClick={onReset} testId="face-match-reset">
          Try another pair
        </Button>
      </div>
    </Card>
  );
}
