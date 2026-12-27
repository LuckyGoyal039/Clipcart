import { Card } from "@/components/ds/card/card";
import { ScoreMeter, type ScoreTone } from "@/components/ds/score/score";
import { coherencyBand, type StoryCoherency } from "@/lib/video-types";

const TONE: Record<ReturnType<typeof coherencyBand>, ScoreTone> = { Good: "strong", Fair: "weak", Poor: "different" };

export type StoryCoherencyCardProps = {
  coherency: StoryCoherency;
  className?: string;
};

/**
 * A finished long story's coherency: the worker's 0-100 score with its band (80+ Good, 60-79 Fair, under 60 Poor),
 * how alike the face is across the keyframes, and how many scenes came out weak or fell back to a camera move over
 * the image. Nothing while the story still renders (the score is written at the end).
 */
export function StoryCoherencyCard({ coherency: c, className }: StoryCoherencyCardProps) {
  if (c.score == null) return null;
  const band = coherencyBand(c.score);
  const weak = c.scenes.filter((s) => s.status === "weak").length;
  const fallback = c.scenes.filter((s) => s.status === "fallback").length;
  return (
    <Card padding="sm" className={className} testId="story-coherency" data-band={band}>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-label uppercase text-muted">Coherency</h2>
        <p className="text-sm text-fg">
          <span className="font-mono tabular-nums" data-testid="story-coherency-score">
            {c.score}
          </span>
          <span className="text-muted"> / 100 · {band}</span>
        </p>
      </div>
      <ScoreMeter value={c.score} min={0} max={100} label="Coherency score" tone={TONE[band]} ticks={[60, 80]} showValue={false} />
      <p className="mt-2 text-caption text-muted" data-testid="story-coherency-counts">
        {c.identity != null ? `Same face across scenes ${Math.round(c.identity * 100)}% · ` : ""}
        {weak} weak · {fallback} fallback
      </p>
    </Card>
  );
}
