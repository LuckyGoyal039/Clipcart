/**
 * Column config for the leaderboard's method table (Table<BenchRow>): one row per method, then the
 * reference rows (a real photo's score = ceiling; each method against other people = floor).
 * Adding, removing or reordering a metric is a change here only; the table just renders the config.
 * Reference rows have no sort value, so they stay under the methods in every sort order.
 */
import { AlertTriangle, Trophy } from "lucide-react";
import { Badge, Chip, Tag } from "@/components/ds/badge/badge";
import { chartColor } from "@/components/ds/chart-card/chart-card";
import { IntervalBar, IntervalCell } from "@/components/ds/interval/interval-bar";
import type { Column } from "@/components/ds/table/table";
import { fixed, int, isLocalGpu, pct, pctRange, range, seconds, spokenFixed, spokenPct, usd } from "@/lib/leaderboard/format";
import type { BenchRow, MethodView } from "@/lib/leaderboard/view";

export type BenchColumnContext = {
  /** The pass threshold (drawn as a tick on the ArcFace bar). */
  tau: number;
  /** Mean score of a real held-out photo (drawn as a second tick). */
  ceiling: number | null;
  costBasis: string;
  /** Set when τ may be lenient on generated images: every pass rate carries this note. */
  passNote?: string | null;
};

const Caption = ({ children }: { children: React.ReactNode }) => <span className="text-caption text-muted">{children}</span>;
const Dash = () => (
  // relative: keeps the sr-only text inside the table's scroll area (it is absolutely positioned).
  <span className="relative font-mono text-muted">
    <span aria-hidden>—</span>
    <span className="sr-only">not applicable</span>
  </span>
);
type M = Extract<BenchRow, { kind: "method" }>;
/** Method rows only: reference rows get a dash and no sort value. */
const onlyMethod =
  <V,>(fn: (m: M) => V, fallback: V) =>
  (r: BenchRow): V =>
    r.kind === "method" ? fn(r) : fallback;

function refName(r: Exclude<BenchRow, { kind: "method" }>) {
  return (
    <div className="flex min-w-36 items-center gap-2.5">
      <span aria-hidden className="h-6 w-6 shrink-0" />
      <div className="flex flex-col items-start gap-1">
        <span className="text-body text-fg">{r.label}</span>
        <Tag size="sm">reference</Tag>
      </div>
    </div>
  );
}

function methodName(m: MethodView) {
  return (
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
  );
}

export function benchColumns(ctx: BenchColumnContext): Column<BenchRow>[] {
  const ticks = [{ value: ctx.tau, label: `τ ${ctx.tau.toFixed(2)}` }, ...(ctx.ceiling != null ? [{ value: ctx.ceiling, label: `ceiling ${ctx.ceiling.toFixed(2)}` }] : [])];
  return [
    {
      id: "method",
      header: "Method",
      sticky: true,
      sortValue: onlyMethod((m) => m.label, null),
      cell: (r) => (r.kind === "method" ? methodName(r) : refName(r)),
    },
    {
      id: "pass",
      header: "Identity pass",
      mobileLabel: "Identity pass rate",
      numeric: true,
      sortValue: onlyMethod((m) => m.row.identityPassRate, null),
      cell: (r) =>
        r.kind === "floor" ? (
          // The floor's "pass rate": how often outputs match OTHER people at τ.
          <IntervalCell value={pct(r.falseMatch, 1)} interval="false match" />
        ) : r.kind === "ceiling" ? (
          <Dash />
        ) : (
          passCell(r, ctx)
        ),
    },
    {
      id: "arcface",
      header: "ArcFace",
      mobileLabel: "ArcFace mean",
      numeric: true,
      sortValue: onlyMethod((m) => m.row.arcfaceMean, null),
      cell: (r) =>
        r.kind === "method" ? (
          <IntervalCell
            value={fixed(r.row.arcfaceMean)}
            interval={range(r.row.arcfaceMeanCi95)}
            bar={<IntervalBar value={r.row.arcfaceMean} ci={r.row.arcfaceMeanCi95} color={r.slot} ticks={ticks} label={`ArcFace mean ${spokenFixed(r.row.arcfaceMean, r.row.arcfaceMeanCi95)}`} />}
            note={<Caption>lift {r.row.identityLift == null ? "—" : `${r.row.identityLift >= 0 ? "+" : "−"}${Math.abs(r.row.identityLift).toFixed(2)}`}</Caption>}
          />
        ) : (
          <IntervalCell
            value={fixed(r.arcface)}
            bar={<IntervalBar value={r.arcface} color={r.kind === "floor" ? r.slot : undefined} ticks={ticks} label={`${r.label}: ArcFace ${fixed(r.arcface)}`} />}
          />
        ),
    },
    {
      id: "sface",
      header: "SFace",
      mobileLabel: "SFace mean",
      numeric: true,
      hideBelow: "lg",
      sortValue: onlyMethod((m) => m.row.sfaceMean, null),
      cell: onlyMethod((m) => <IntervalCell value={fixed(m.row.sfaceMean)} interval={range(m.row.sfaceMeanCi95)} note={<Caption>pass {pct(m.row.sfacePassRate)}</Caption>} />, <Dash />),
    },
    {
      id: "detect",
      header: "Face found",
      mobileLabel: "Face-detect rate",
      numeric: true,
      hideBelow: "lg",
      sortValue: onlyMethod((m) => m.row.faceDetectRate, null),
      cell: onlyMethod((m) => <IntervalCell value={pct(m.row.faceDetectRate)} interval={pctRange(m.row.faceDetectRateCi95)} />, <Dash />),
    },
    {
      id: "clip",
      header: "CLIP",
      mobileLabel: "CLIP score",
      numeric: true,
      sortValue: onlyMethod((m) => m.row.clipMean, null),
      cell: onlyMethod((m) => <IntervalCell value={fixed(m.row.clipMean, 1)} interval={range(m.row.clipMeanCi95, 1)} />, <Dash />),
    },
    {
      id: "pose",
      header: "Pose copy",
      mobileLabel: "Pose-copy rate",
      numeric: true,
      firstDirection: "asc",
      sortValue: onlyMethod((m) => m.row.poseCopyRate, null),
      cell: onlyMethod((m) => (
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
      ), <Dash />),
    },
    {
      id: "diversity",
      header: "Diversity",
      numeric: true,
      hideBelow: "lg",
      sortValue: onlyMethod((m) => m.row.diversity, null),
      cell: onlyMethod((m) => <IntervalCell value={fixed(m.row.diversity)} />, <Dash />),
    },
    {
      id: "speed",
      header: "s/img",
      mobileLabel: "Seconds per image",
      numeric: true,
      hideBelow: "md",
      firstDirection: "asc",
      sortValue: onlyMethod((m) => m.row.secondsPerImage, null),
      cell: onlyMethod((m) => <IntervalCell value={seconds(m.row.secondsPerImage)} interval={`p90 ${seconds(m.row.secondsPerImageP90)}`} />, <Dash />),
    },
    {
      id: "cost",
      header: "$/img",
      mobileLabel: "Dollars per image",
      numeric: true,
      hideBelow: "lg",
      firstDirection: "asc",
      sortValue: onlyMethod((m) => m.row.costPerImageUsd, null),
      cell: onlyMethod((m) => (
        <IntervalCell value={usd(m.row.costPerImageUsd)} interval={isLocalGpu(ctx.costBasis) && (m.row.costPerImageUsd ?? 0) === 0 ? "not billed" : undefined} />
      ), <Dash />),
    },
    {
      id: "n",
      header: "n",
      mobileLabel: "Images (n)",
      numeric: true,
      hideBelow: "md",
      sortValue: onlyMethod((m) => m.row.n, null),
      cell: onlyMethod((m) => <IntervalCell value={int(m.row.n)} interval={m.row.failedCount ? `${m.row.failedCount} failed` : undefined} />, <Dash />),
    },
  ];
}

function passCell(m: M, ctx: BenchColumnContext) {
  return (
    <IntervalCell
      value={pct(m.row.identityPassRate)}
      interval={<span aria-label={`95% interval ${pctRange(m.row.identityPassRateCi95)}`}>{pctRange(m.row.identityPassRateCi95)}</span>}
      bar={<IntervalBar value={m.row.identityPassRate} ci={m.row.identityPassRateCi95} color={m.slot} label={`Identity pass rate ${spokenPct(m.row.identityPassRate, m.row.identityPassRateCi95)}`} />}
      note={
        <>
          {m.row.copiesReference && (
            <Caption>
              no-copy {pct(m.row.identityPassRateNoCopy)} <span className="whitespace-nowrap">({pctRange(m.row.identityPassRateNoCopyCi95)})</span>
            </Caption>
          )}
          {ctx.passNote && (
            <span className="max-w-32 text-right text-caption text-warn" data-testid={`pass-note-${m.key}`}>
              {ctx.passNote}
            </span>
          )}
        </>
      }
    />
  );
}
