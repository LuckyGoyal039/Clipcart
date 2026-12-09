import { Badge } from "@/components/ds/badge/badge";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { ScoreBadge, type ScoreTone } from "@/components/ds/score/score";
import { fixed } from "@/lib/leaderboard/format";
import type { Sample } from "@/lib/leaderboard/schema";
import type { SampleMatrix } from "@/lib/leaderboard/view";

function tone(s: Sample): { tone: ScoreTone; label: string } {
  if (s.arcface == null) return { tone: "none", label: "no face" };
  return s.pass ? { tone: "strong", label: "pass" } : { tone: "different", label: "fail" };
}

function altText(s: Sample, category: string, column: string): string {
  if (s.faceMethod === "reference") return `Reference photo of synthetic subject ${s.subjectCode}`;
  const t = tone(s);
  const score = s.arcface == null ? "no face found" : `ArcFace ${fixed(s.arcface)}, ${t.label}`;
  return `${category}: ${column} output for subject ${s.subjectCode}, seed ${s.seed}, ${score}`;
}

/**
 * One row per prompt category: the reference photo, then each method's image for the same
 * subject, prompt and seed. Thumbnails only (256 px, committed to the site, served by the CDN).
 */
export function SampleGrid({ matrix }: { matrix: SampleMatrix }) {
  if (matrix.rows.length === 0) return null;
  return (
    <ul className="grid gap-x-8 gap-y-6 lg:grid-cols-2" data-testid="sample-grid" aria-label="Sample images by prompt category">
      {matrix.rows.map((row) => (
        <li key={row.category} data-testid={`samples-${row.category}`}>
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="min-w-0 break-words text-body font-medium text-fg">{row.label}</h3>
            <span className="min-w-0 break-all font-mono text-caption text-muted">
              {row.subjectCode} · {row.promptId}
            </span>
          </div>
          <ul className="grid grid-cols-3 gap-2 sm:gap-3">
            {row.cells.map((c, i) => {
              const col = matrix.columns[i];
              const s = c.sample;
              return (
                <li key={c.column} className="min-w-0 space-y-1.5">
                  {s ? (
                    <ImageFrame
                      src={s.thumbUrl}
                      alt={altText(s, row.label, col.label)}
                      aspect="square"
                      radius="md"
                      loading="lazy"
                      slotProps={{ img: { "data-testid": "sample-img" } }}
                      bottomLeft={
                        s.faceMethod === "reference" ? (
                          <Badge size="sm" className="border-white/15 bg-black/65 text-fg backdrop-blur-md">
                            reference
                          </Badge>
                        ) : (
                          <ScoreBadge overlay size="sm" value={s.arcface} label={tone(s).label} tone={tone(s).tone} />
                        )
                      }
                    />
                  ) : (
                    <ImageFrame src={null} alt="" state="error" aspect="square" radius="md" errorLabel={`${col.label}: no image (the generation failed)`} />
                  )}
                  <p className="truncate text-caption text-muted">{col.label}</p>
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}
