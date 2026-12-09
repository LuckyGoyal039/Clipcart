import { Alert } from "@/components/ds/alert/alert";
import { Stat, StatRow } from "@/components/ds/stat/stat";
import { fixed, int, pct, pctRange, range } from "@/lib/leaderboard/format";
import type { BenchmarkRun } from "@/lib/leaderboard/schema";
import { headline, notices, passNote, rankMethods, tauWidthText } from "@/lib/leaderboard/view";

/** The headline (paired difference), four key numbers and every warning that applies. */
export function LeaderboardOverview({ run }: { run: BenchmarkRun }) {
  const methods = rankMethods(run);
  const head = headline(run);
  const note = passNote(run);
  const list = notices(run);
  return (
    <div className="space-y-4">
      {head && (
        <p className="max-w-3xl text-h3 font-normal text-fg" data-testid="headline">
          {head}
        </p>
      )}
      <StatRow>
        {methods.slice(0, 2).map((m) => (
          <Stat key={m.key} label={`${m.label}, pass rate`} value={pct(m.row.identityPassRate)} hint={`${m.row.identityPassRateCi95 ? `95% interval ${pctRange(m.row.identityPassRateCi95)}` : "no interval (under 3 subjects)"}${note ? ` · ${note}` : ""}`} testId={`stat-pass-${m.key}`} />
        ))}
        <Stat
          label={run.threshold.calibrationStatus === "provisional" ? "Threshold τ, provisional" : "Threshold τ"}
          value={fixed(run.threshold.arcface)}
          hint={`ArcFace, 1% false match · [${range(run.threshold.arcfaceCi95)}]${run.threshold.calibrationStatus === "provisional" ? ` · interval wider than the gate (${tauWidthText(run)})` : ""}`}
        />
        <Stat label="People × images" value={`${int(run.subjectCount)} × ${int(run.imageCount)}`} hint={`${run.subjectMode === "synthetic" ? "synthetic subjects" : "synthetic and consented"}`} />
      </StatRow>
      {list.length > 0 && (
        <ul className="grid gap-3 lg:grid-cols-2" aria-label="Notes on this run" data-testid="run-notices">
          {list.map((n) => (
            <li key={n.id} data-testid={`notice-${n.id}`}>
              <Alert tone={n.tone} title={n.title} live="none" className="h-full">
                {n.body}
              </Alert>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
