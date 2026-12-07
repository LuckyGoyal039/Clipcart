import { ScanFace } from "lucide-react";
import { Badge } from "@/components/ui/misc";
import type { GeneratedImage } from "@/lib/api-types";
import { cn } from "@/lib/cn";

type Band = { label: string; tone: "ok" | "warn" | "bad" | "neutral"; meaning: string };

/** ArcFace cosine similarity to plain English. Bands are provisional until the bench calibrates them. */
export function scoreBand(img: Pick<GeneratedImage, "faceDetected" | "scores">): Band {
  const s = img.scores.arcface;
  if (!img.faceDetected || s == null)
    return { label: "No face found", tone: "neutral", meaning: "The face detector found no face in this image, so there is nothing to compare." };
  if (s >= 0.55) return { label: "Strong match", tone: "ok", meaning: "Very likely reads as the same person as the reference photo." };
  if (s >= 0.4) return { label: "Likely same person", tone: "ok", meaning: "Most face-recognition systems would call this the same person." };
  if (s >= 0.25) return { label: "Weak match", tone: "warn", meaning: "Some resemblance, but a face-recognition system would hesitate." };
  return { label: "Looks different", tone: "bad", meaning: "This face reads as a different person from the reference photo." };
}

/** `overlay` (default) is the dark glass pill that sits on top of an image, in both themes. */
export function ScoreBadge({
  image,
  className,
  size = "md",
  overlay = true,
}: {
  image: GeneratedImage;
  className?: string;
  size?: "sm" | "md";
  overlay?: boolean;
}) {
  const band = scoreBand(image);
  const s = image.scores.arcface;
  return (
    <Badge
      tone={band.tone}
      className={cn(overlay ? "dark bg-black/55" : "dark:bg-black/55", size === "md" && "px-2.5 py-1 text-xs", className)}
      title={`Face match (ArcFace): ${s == null ? "n/a" : s.toFixed(2)}. ${band.meaning}`}
      data-testid="score-badge"
    >
      <ScanFace className={size === "md" ? "h-3.5 w-3.5" : "h-3 w-3"} />
      {s != null && <span className="font-mono tabular-nums">{s.toFixed(2)}</span>}
      <span>{band.label}</span>
    </Badge>
  );
}

export function ScoreExplainer({ image }: { image: GeneratedImage }) {
  const band = scoreBand(image);
  const s = image.scores.arcface;
  const pct = s == null ? 0 : Math.max(0, Math.min(1, s)) * 100;
  const color = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", neutral: "bg-subtle" }[band.tone];
  return (
    <div className="rounded-2xl border border-line bg-bg-elev p-4" data-testid="score-explainer">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium uppercase tracking-wider text-muted">Face match</span>
        <ScoreBadge image={image} size="sm" overlay={false} />
      </div>
      <div className="relative mt-4 h-2 rounded-full bg-surface-2">
        <div className={cn("h-full rounded-full transition-all duration-700", color)} style={{ width: `${pct}%` }} />
        {[0.25, 0.4, 0.55].map((t) => (
          <span key={t} className="absolute top-[-3px] h-[14px] w-px bg-line-strong" style={{ left: `${t * 100}%` }} />
        ))}
      </div>
      <div className="mt-1.5 flex justify-between font-mono text-[10px] text-subtle">
        <span>0</span>
        <span>0.4</span>
        <span>1.0</span>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-fg">{band.meaning}</p>
      <p className="mt-2 text-xs leading-relaxed text-muted">
        ArcFace turns a face into a fingerprint of 512 numbers and compares it with the reference photo. 1.0 means
        identical; around 0.4 and above usually means the same person; below 0.25 usually looks like someone else.
      </p>
    </div>
  );
}
