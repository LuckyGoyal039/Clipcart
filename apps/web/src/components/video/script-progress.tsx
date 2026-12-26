import { Image as ImageIcon, Mic, Scissors, Users } from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ds/_internal/cn";
import { Avatar } from "@/components/ds/avatar/avatar";
import { Card } from "@/components/ds/card/card";
import { ScoreMeter, type ScoreTone } from "@/components/ds/score/score";
import { coherencyBand } from "@/lib/video-types";

export type ScriptCount = { done: number; total: number };

export type ScriptProgressCastMember = {
  name: string;
  voiceLabel: string;
  thumbnailUrl: string | null;
  /** Set when the picture is one of the user's characters (the chip links to it). */
  characterId: string | null;
};

export type ScriptProgressProps = {
  /** Live counters while the video is made (null = not started yet: shown as 0 of the planned total). */
  pictures: ScriptCount | null;
  voices: ScriptCount | null;
  scenes: ScriptCount | null;
  /** Show the counters (a queued or running video); a finished one keeps only the cast and the cut note. */
  active: boolean;
  cast: ScriptProgressCastMember[];
  /** The narrator's voice label, or null for no narrator. */
  narrator: string | null;
  /** Where a story longer than 12 minutes was cut, or null. */
  cut: { line: number; lines: number } | null;
  /** The worker's 0-100 score once finished (null before), its weak scene count, and how many scenes got moving lips. */
  score?: number | null;
  weak?: number;
  lipsync?: { synced: number; total: number } | null;
  className?: string;
};

const TONE: Record<ReturnType<typeof coherencyBand>, ScoreTone> = { Good: "strong", Fair: "weak", Poor: "different" };

/** "Story cut at line 214 (12-minute limit)": the note under a story that was too long. */
export const cutNote = (cut: { line: number }) => `Story cut at line ${cut.line} (12-minute limit)`;

const COUNTERS = [
  { id: "pictures", label: "Pictures", icon: ImageIcon },
  { id: "voices", label: "Voices", icon: Mic },
  { id: "scenes", label: "Scenes", icon: Users },
] as const;

/**
 * A story video's cast and progress card: Pictures k/N, Voices k/N and Scenes k/N while it is made (the worker counts
 * them in its live report; voices and pictures are both part of the "Preparing" step), a chip per character with its
 * picture and voice, and "Story cut at line N (12-minute limit)" when the story was too long.
 */
export function ScriptProgress({ pictures, voices, scenes, active, cast, narrator, cut, score = null, weak = 0, lipsync = null, className }: ScriptProgressProps) {
  const counts = { pictures, voices, scenes };
  const band = score != null ? coherencyBand(score) : null;
  if (!active && cast.length === 0 && !narrator && !cut && band == null) return null;
  return (
    <Card padding="sm" className={cn("space-y-3", className)} testId="script-progress">
      {active && (
        <dl className="grid grid-cols-3 gap-2" data-testid="script-counters">
          {COUNTERS.map(({ id, label, icon: Icon }) => {
            const c = counts[id];
            const full = !!c && c.total > 0 && c.done >= c.total;
            return (
              <div key={id} className="min-w-0 rounded-xl bg-surface-2 px-2.5 py-2" data-testid={`script-count-${id}`} data-done={full ? "true" : "false"}>
                <dt className="flex items-center gap-1 text-caption text-muted">
                  <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  {label}
                </dt>
                <dd className="font-mono text-sm tabular-nums text-fg">{c && c.total > 0 ? `${Math.min(c.done, c.total)} / ${c.total}` : "–"}</dd>
              </div>
            );
          })}
        </dl>
      )}
      {cast.length > 0 && (
        <div>
          <h2 className="mb-2 text-label uppercase text-muted">Cast</h2>
          <ul className="flex flex-wrap gap-1.5" data-testid="script-cast-chips">
            {cast.map((m, i) => {
              const chip = (
                <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-surface py-0.5 pl-0.5 pr-2.5 text-xs text-fg">
                  <Avatar name={m.name} src={m.thumbnailUrl} size="xs" decorative />
                  <span className="truncate font-medium" dir="auto">
                    {m.name}
                  </span>
                  <span className="shrink-0 text-muted">· {m.voiceLabel}</span>
                </span>
              );
              return (
                <li key={`${m.name}-${i}`} className="min-w-0 max-w-full" data-testid="script-cast-chip">
                  {m.characterId ? (
                    <Link href={`/characters/${m.characterId}`} className="block rounded-full focus-ring">
                      {chip}
                    </Link>
                  ) : (
                    chip
                  )}
                </li>
              );
            })}
            {narrator && (
              <li className="min-w-0 max-w-full" data-testid="script-cast-chip-narrator">
                <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-dashed border-line px-2.5 py-0.5 text-xs text-fg">
                  <Mic aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted" />
                  Narrator <span className="text-muted">· {narrator}</span>
                </span>
              </li>
            )}
          </ul>
        </div>
      )}
      {score != null && band && (
        <div data-testid="script-score" data-band={band}>
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h2 className="text-label uppercase text-muted">Coherency</h2>
            <p className="text-sm text-fg">
              <span className="font-mono tabular-nums">{score}</span>
              <span className="text-muted"> / 100 · {band}</span>
            </p>
          </div>
          <ScoreMeter value={score} min={0} max={100} label="Coherency score" tone={TONE[band]} ticks={[60, 80]} showValue={false} />
          <p className="mt-2 text-caption text-muted" data-testid="script-score-counts">
            {weak} weak{lipsync ? ` · moving lips in ${lipsync.synced} of ${lipsync.total} scenes` : ""}
          </p>
        </div>
      )}
      {cut && (
        <p className="flex items-center gap-1.5 text-sm text-fg" data-testid="script-cut-note">
          <Scissors aria-hidden className="h-4 w-4 shrink-0 text-muted" />
          {cutNote(cut)}
        </p>
      )}
    </Card>
  );
}
