/**
 * Column config for the leaderboard's method table (Table<MethodView>). Adding, removing or
 * reordering a metric is a change here only; the table component just renders the config.
 */
import { AlertTriangle, Trophy } from "lucide-react";
import { Badge, Chip, Tag } from "@/components/ds/badge/badge";
import { chartColor } from "@/components/ds/chart-card/chart-card";
import { IntervalBar, IntervalCell } from "@/components/ds/interval/interval-bar";
import type { Column } from "@/components/ds/table/table";
import { fixed, int, isLocalGpu, pct, pctRange, range, seconds, spokenFixed, spokenPct, usd } from "@/lib/leaderboard/format";
import type { MethodView } from "@/lib/leaderboard/view";

export type BenchColumnContext = {
  /** The pass threshold (drawn as a tick on the ArcFace bar). */
  tau: number;
  /** Mean score of a real held-out photo (drawn as a second tick). */
  ceiling: number | null;
  costBasis: string;
};

const Caption = ({ children }: { children: React.ReactNode }) => <span className="text-caption text-muted">{children}</span>;

export function benchColumns(ctx: BenchColumnContext): Column<MethodView>[] {
  const ticks = [{ value: ctx.tau, label: `τ ${ctx.tau.toFixed(2)}` }, ...(ctx.ceiling != null ? [{ value: ctx.ceiling, label: `ceiling ${ctx.ceiling.toFixed(2)}` }] : [])];
  return [
    {
      id: "method",
      header: "Method",
      sticky: true,
      sortValue: (m) => m.label,
      cell: (m) => (
        <div className="flex min-w-36 items-center gap-2.5">
          <span
            className={
              m.rank === 1
                ? "grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent-subtle font-mono text-caption text-accent-subtle-fg"
                : "grid h-6 w-6 shrink-0 place-items-center rounded-full bg-surface-2 font-mono text-caption text-muted"
            }
          >
            <span className="sr-only">Rank {m.rank}</span>
            {m.rank === 1 ? <Trophy aria-hidden className="h-3.5 w-3.5" /> : <span aria-hidden>{m.rank}</span>}
          </span>
          <div className="flex flex-col items-start gap-1">
            <Chip leading={<span aria-hidden className="h-2 w-2 rounded-full" style={{ background: chartColor(m.slot) }} />} className="font-semibold text-fg">
              {m.label}
            </Chip>
            {m.isBaseline && <Tag size="sm">baseline</Tag>}
          </div>
        </div>
      ),
    },
    {
      id: "pass",
      header: "Identity pass",
      mobileLabel: "Identity pass rate",
      numeric: true,
      sortValue: (m) => m.row.identityPassRate,
      cell: (m) => (
        <IntervalCell
          value={pct(m.row.identityPassRate)}
          interval={<span aria-label={`95% interval ${pctRange(m.row.identityPassRateCi95)}`}>{pctRange(m.row.identityPassRateCi95)}</span>}
          bar={<IntervalBar value={m.row.identityPassRate} ci={m.row.identityPassRateCi95} color={m.slot} label={`Identity pass rate ${spokenPct(m.row.identityPassRate, m.row.identityPassRateCi95)}`} />}
          note={
            m.row.copiesReference ? (
              <Caption>
                no-copy {pct(m.row.identityPassRateNoCopy)} <span className="whitespace-nowrap">({pctRange(m.row.identityPassRateNoCopyCi95)})</span>
              </Caption>
            ) : undefined
          }
        />
      ),
    },
    {
      id: "arcface",
      header: "ArcFace",
      mobileLabel: "ArcFace mean",
      numeric: true,
      sortValue: (m) => m.row.arcfaceMean,
      cell: (m) => (
        <IntervalCell
          value={fixed(m.row.arcfaceMean)}
          interval={range(m.row.arcfaceMeanCi95)}
          bar={<IntervalBar value={m.row.arcfaceMean} ci={m.row.arcfaceMeanCi95} color={m.slot} ticks={ticks} label={`ArcFace mean ${spokenFixed(m.row.arcfaceMean, m.row.arcfaceMeanCi95)}`} />}
          note={<Caption>floor {fixed(m.row.floor)}</Caption>}
        />
      ),
    },
    {
      id: "sface",
      header: "SFace",
      mobileLabel: "SFace mean",
      numeric: true,
      hideBelow: "lg",
      sortValue: (m) => m.row.sfaceMean,
      cell: (m) => <IntervalCell value={fixed(m.row.sfaceMean)} interval={range(m.row.sfaceMeanCi95)} note={<Caption>pass {pct(m.row.sfacePassRate)}</Caption>} />,
    },
    {
      id: "detect",
      header: "Face found",
      mobileLabel: "Face-detect rate",
      numeric: true,
      hideBelow: "lg",
      sortValue: (m) => m.row.faceDetectRate,
      cell: (m) => <IntervalCell value={pct(m.row.faceDetectRate)} interval={pctRange(m.row.faceDetectRateCi95)} />,
    },
    {
      id: "clip",
      header: "CLIP",
      mobileLabel: "CLIP score",
      numeric: true,
      sortValue: (m) => m.row.clipMean,
      cell: (m) => <IntervalCell value={fixed(m.row.clipMean, 1)} interval={range(m.row.clipMeanCi95, 1)} />,
    },
    {
      id: "pose",
      header: "Pose copy",
      mobileLabel: "Pose-copy rate",
      numeric: true,
      firstDirection: "asc",
      sortValue: (m) => m.row.poseCopyRate,
      cell: (m) => (
        <IntervalCell
          value={pct(m.row.poseCopyRate)}
          interval={pctRange(m.row.poseCopyRateCi95)}
          note={
            m.row.copiesReference ? (
              <Badge tone="warn" icon={AlertTriangle} testId={`copies-badge-${m.key}`}>
                copies pose
              </Badge>
            ) : (
              <Caption>profile {pct(m.row.poseCopyRateProfile)}</Caption>
            )
          }
        />
      ),
    },
    {
      id: "diversity",
      header: "Diversity",
      numeric: true,
      hideBelow: "lg",
      sortValue: (m) => m.row.diversity,
      cell: (m) => <IntervalCell value={fixed(m.row.diversity)} />,
    },
    {
      id: "speed",
      header: "s/img",
      mobileLabel: "Seconds per image",
      numeric: true,
      hideBelow: "md",
      firstDirection: "asc",
      sortValue: (m) => m.row.secondsPerImage,
      cell: (m) => <IntervalCell value={seconds(m.row.secondsPerImage)} interval={`p90 ${seconds(m.row.secondsPerImageP90)}`} />,
    },
    {
      id: "cost",
      header: "$/img",
      mobileLabel: "Dollars per image",
      numeric: true,
      hideBelow: "lg",
      firstDirection: "asc",
      sortValue: (m) => m.row.costPerImageUsd,
      cell: (m) => (
        <IntervalCell value={usd(m.row.costPerImageUsd)} interval={isLocalGpu(ctx.costBasis) && (m.row.costPerImageUsd ?? 0) === 0 ? "not billed" : undefined} />
      ),
    },
    {
      id: "n",
      header: "n",
      mobileLabel: "Images (n)",
      numeric: true,
      hideBelow: "md",
      sortValue: (m) => m.row.n,
      cell: (m) => <IntervalCell value={int(m.row.n)} interval={m.row.failedCount ? `${m.row.failedCount} failed` : undefined} />,
    },
  ];
}
