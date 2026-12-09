import { Card } from "@/components/ds/card/card";
import { ScoreBadge, ScoreMeter, type ScoreTone } from "@/components/ds/score/score";
import type { GeneratedImage } from "@/lib/api-types";

type Band = { label: string; tone: ScoreTone; meaning: string };

/** Threshold ticks drawn on score bars (the band edges below). */
export const SCORE_TICKS = [0.25, 0.4, 0.55];

/** The bands in order, with a typical value each (the landing page's legend). */
export const SCORE_BANDS: { label: string; tone: ScoreTone; example: number }[] = [
  { label: "Strong match", tone: "strong", example: 0.68 },
  { label: "Likely same person", tone: "likely", example: 0.47 },
  { label: "Weak match", tone: "weak", example: 0.32 },
  { label: "Looks different", tone: "different", example: 0.12 },
];

/** ArcFace cosine similarity to plain English. Bands are provisional until the bench calibrates them. */
export function scoreBand(img: Pick<GeneratedImage, "faceDetected" | "scores">): Band {
  const s = img.scores.arcface;
  if (!img.faceDetected || s == null)
    return { label: "No face found", tone: "none", meaning: "The face detector found no face in this image, so there is nothing to compare." };
  if (s >= 0.55) return { label: "Strong match", tone: "strong", meaning: "Very likely reads as the same person as the reference photo." };
  if (s >= 0.4) return { label: "Likely same person", tone: "likely", meaning: "Most face-recognition systems would call this the same person." };
  if (s >= 0.25) return { label: "Weak match", tone: "weak", meaning: "Some resemblance, but a face-recognition system would hesitate." };
  return { label: "Looks different", tone: "different", meaning: "This face reads as a different person from the reference photo." };
}

/** The face-match pill for one image. `overlay` (default) is the dark glass pill that sits on top of a photo in both themes. */
export function ImageScoreBadge({
  image,
  className,
  size = "md",
  overlay = true,
  compact,
}: {
  image: GeneratedImage;
  className?: string;
  size?: "sm" | "md";
  overlay?: boolean;
  /** Small cells: show only the number (the band stays in the tooltip and for screen readers). */
  compact?: boolean;
}) {
  const band = scoreBand(image);
  const s = image.scores.arcface;
  return (
    <ScoreBadge
      value={s}
      label={band.label}
      tone={band.tone}
      overlay={overlay}
      size={size}
      hideLabel={compact && s != null}
      className={className}
      title={`Face match (ArcFace): ${s == null ? "n/a" : s.toFixed(2)}. ${band.meaning}`}
      testId="score-badge"
    />
  );
}

export function ScoreExplainer({ image }: { image: GeneratedImage }) {
  const band = scoreBand(image);
  return (
    <Card testId="score-explainer">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-label uppercase text-muted">Face match</h2>
        <ImageScoreBadge image={image} size="sm" overlay={false} />
      </div>
      <ScoreMeter value={image.scores.arcface} label="Face match (ArcFace)" tone={band.tone} ticks={SCORE_TICKS} className="mt-4" />
      {/* Scale under the track (the track stops before the 2.75rem value readout). */}
      <div aria-hidden className="mr-11 mt-1.5 h-4 font-mono text-caption text-muted">
        <div className="relative h-full">
          <span className="absolute left-0">0</span>
          <span className="absolute left-[40%] -translate-x-1/2">0.4</span>
          <span className="absolute right-0">1.0</span>
        </div>
      </div>
      <p className="mt-3 text-body text-fg">{band.meaning}</p>
      <p className="mt-2 text-caption text-muted">
        ArcFace turns a face into a fingerprint of 512 numbers and compares it with the reference photo. 1.0 means identical; around 0.4
        and above usually means the same person; below 0.25 usually looks like someone else.
      </p>
    </Card>
  );
}
