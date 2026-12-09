import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { chartColor, type ChartSeries } from "../chart-card/chart-card";
import { axisPercent } from "./interval-bar";

export type IntervalPoint = { series: string; value: number | null; ci?: readonly [number, number] | null };
export type IntervalGroup = { key: string; label: string; points: IntervalPoint[] };

export type IntervalChartProps = Omit<ComponentProps<"div">, "children"> &
  TestIdProp & {
  groups: IntervalGroup[];
  /** Series in drawing order; `key` matches IntervalPoint.series. */
  series: ChartSeries[];
  domain: readonly [number, number];
  /** Axis tick values (default: 5 even steps over the domain). */
  ticks?: number[];
  format?: (v: number) => string;
  /** A labelled reference line (e.g. the pass threshold). */
  marker?: { value: number; label: string } | null;
  className?: string;
};


/**
 * Dot-and-whisker chart body: one row per group (category), one mark per series (method), on a
 * shared horizontal axis. Pure HTML/CSS (server-safe, crisp at any width, themed by tokens), meant
 * to sit inside ChartCard, which supplies the title, the legend and the screen-reader table, so
 * this body is aria-hidden.
 */
export function IntervalChart({ groups, series, domain, ticks, format = (v) => String(v), marker, className, testId, ...rest }: IntervalChartProps) {
  const [lo, hi] = domain;
  const at = (v: number) => axisPercent(v, lo, hi);
  const span = Number.isFinite(hi - lo) && hi !== lo ? hi - lo : 1;
  const axis = (ticks ?? Array.from({ length: 5 }, (_, i) => lo + (span * i) / 4)).filter((t) => Number.isFinite(t));
  const colorOf = new Map(series.map((s) => [s.key, chartColor(s.color)]));
  return (
    <div aria-hidden {...testIdAttr(testId)} {...rest} className={cn("grid grid-cols-[minmax(4.5rem,7rem)_1fr] gap-x-3 text-caption", className)}>
      {/* plot rows */}
      {groups.map((g) => (
        <div key={g.key} className="contents" data-group={g.key}>
          <div className="flex items-center justify-end border-b border-line py-2 text-right text-muted">
            <span className="truncate">{g.label}</span>
          </div>
          <div className="relative flex flex-col justify-center gap-1.5 border-b border-line py-2.5">
            <Grid axis={axis} at={at} marker={marker} />
            {series.map((s) => {
              const p = g.points.find((x) => x.series === s.key);
              const color = colorOf.get(s.key)!;
              return (
                <div key={s.key} className="relative h-2.5" data-series={s.key}>
                  {p?.ci && Number.isFinite(p.ci[0]) && Number.isFinite(p.ci[1]) && (
                    <span
                      className="absolute top-1/2 h-0.5 -translate-y-1/2"
                      style={{ left: `${at(p.ci[0])}%`, width: `${Math.max(0.4, at(p.ci[1]) - at(p.ci[0]))}%`, background: color }}
                    >
                      <span className="absolute -top-1 left-0 h-2.5 w-0.5" style={{ background: color }} />
                      <span className="absolute -top-1 right-0 h-2.5 w-0.5" style={{ background: color }} />
                    </span>
                  )}
                  {p?.value != null && Number.isFinite(p.value) && (
                    <span
                      className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface"
                      style={{ left: `${at(p.value)}%`, background: color }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
      {/* axis */}
      <div />
      <div className="relative mt-1.5 h-5 font-mono tabular-nums text-muted">
        {axis.map((t, i) => (
          <span
            key={t}
            className={cn(
              "absolute top-0",
              i === 0 ? "translate-x-0" : i === axis.length - 1 ? "-translate-x-full" : "-translate-x-1/2",
              // Every other inner label only from sm up, so narrow axes never crowd.
              i > 0 && i < axis.length - 1 && i % 2 === 1 && "hidden sm:inline",
            )}
            style={{ left: `${at(t)}%` }}
          >
            {format(t)}
          </span>
        ))}
      </div>
      {marker && (
        <>
          <div />
          <div className="relative h-5 text-muted">
            <span className="absolute top-0 -translate-x-1/2 whitespace-nowrap font-mono" style={{ left: `${at(marker.value)}%` }}>
              ┆ {marker.label}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

function Grid({ axis, at, marker }: { axis: number[]; at: (v: number) => number; marker?: { value: number } | null }) {
  return (
    <>
      {axis.map((t) => (
        <span key={t} className="absolute inset-y-0 w-px bg-line" style={{ left: `${at(t)}%` }} />
      ))}
      {marker && <span className="absolute inset-y-0 border-l border-dashed border-line-control" style={{ left: `${at(marker.value)}%` }} />}
    </>
  );
}
