import { ArrowRightLeft } from "lucide-react";
import { Badge } from "@/components/ds/badge/badge";
import { Card, CardHeader } from "@/components/ds/card/card";
import { IntervalBar } from "@/components/ds/interval/interval-bar";
import { methodLabel } from "@/lib/leaderboard/format";
import type { DiffView } from "@/lib/leaderboard/view";

const VERDICT = {
  a_better: { tone: "ok", text: (d: DiffView) => `${methodLabel(d.a)} ahead` },
  b_better: { tone: "info", text: (d: DiffView) => `${methodLabel(d.b)} ahead` },
  unclear: { tone: "neutral", text: () => "No clear difference" },
  no_interval: { tone: "neutral", text: () => "No interval (under 3 subjects)" },
} as const;

/**
 * Paired differences (method a − method b), computed inside the same bootstrap draws, so the
 * interval is for the difference itself, not two overlapping intervals.
 */
export function PairedDiffs({ diffs, passNote }: { diffs: DiffView[]; passNote?: string | null }) {
  if (diffs.length === 0) return null;
  const a = methodLabel(diffs[0].a);
  const b = methodLabel(diffs[0].b);
  return (
    <Card padding="lg" testId="paired-diffs">
      <CardHeader
        title={`${a} − ${b}, paired`}
        description="Same people, prompts and seeds for both methods. Each difference and its 95% interval comes from the same bootstrap draws; an interval that crosses zero means this run cannot tell the two apart."
        actions={<ArrowRightLeft aria-hidden className="h-4 w-4 text-muted" />}
      />
      <ul className="divide-y divide-line">
        {diffs.map((d) => {
          const v = VERDICT[d.verdict];
          return (
            <li key={d.metric} className="grid gap-x-6 gap-y-2 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[minmax(10rem,14rem)_1fr_auto] sm:items-center" data-testid={`diff-${d.metric}`}>
              <div className="min-w-0">
                <p className="text-body font-medium text-fg">{d.label}</p>
                <p className="font-mono text-caption tabular-nums text-muted">
                  <span className="text-body text-fg">{d.valueText}</span>
                  {d.ci95 && <span className="whitespace-nowrap"> [{d.ciText}]</span>}
                </p>
                {passNote && (d.metric === "identityPassRate" || d.metric === "identityPassRateNoCopy") && (
                  <p className="text-caption text-warn">{passNote}</p>
                )}
              </div>
              <IntervalBar value={d.value} ci={d.ci95} domain={d.domain} zero color={d.verdict === "b_better" ? 2 : 1} label={d.sentence} />
              <Badge tone={v.tone} size="md" className="justify-self-start sm:justify-self-end">
                {v.text(d)}
              </Badge>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
