import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { chartColor, type ChartSeries } from "../chart-card/chart-card";

export type IntervalBarProps = Omit<ComponentProps<"div">, "children" | "color"> &
  TestIdProp & {
  /** Point estimate; null draws an empty track. */
  value: number | null;
  /** 95 % interval [low, high]; null draws the dot only. */
  ci?: readonly [number, number] | null;
  /** Axis ends in value units (rates: [0, 1]; differences: [-1, 1]). */
  domain?: readonly [number, number];
  /** Chart colour slot 1..8 (var(--chart-N)); default: the accent. */
  color?: ChartSeries["color"];
  /** Reference lines (a threshold, a ceiling), drawn as short ticks. */
  ticks?: { value: number; label?: string }[];
  /** Draw a line at 0 (for differences). */
  zero?: boolean;
  /**
   * Accessible text ("94%, 95% interval 81 to 100%"). Without it the bar is decorative
   * (aria-hidden): put the numbers in text next to it.
   */
  label?: string;
  className?: string;
};

/** Percent along the axis, clamped to the track; never NaN (a broken axis or value lands at 0). */
export function axisPercent(v: number, lo: number, hi: number): number {
  const span = hi - lo;
  const x = ((v - lo) / (Number.isFinite(span) && span !== 0 ? span : 1)) * 100;
  return Number.isFinite(x) ? Math.max(0, Math.min(100, x)) : v > lo ? 100 : 0;
}

const finite = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * A compact value-with-interval mark for table cells: a whisker from low to high and a dot at the
 * value. Server-safe (plain elements, no JS). Colour is never the only carrier: the numbers sit in
 * text beside it.
 */
export function IntervalBar({ value, ci, domain = [0, 1], color, ticks = [], zero, label, className, testId, ...rest }: IntervalBarProps) {
  const [lo, hi] = domain;
  const at = (v: number) => axisPercent(v, lo, hi);
  const fill = color ? chartColor(color) : "var(--accent)";
  const a11y = label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true as const };
  return (
    <div {...a11y} {...testIdAttr(testId)} {...rest} className={cn("relative h-3 w-full min-w-16", className)}>
      <span className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-surface-2 ring-1 ring-inset ring-line" />
      {zero && lo < 0 && hi > 0 && <span className="absolute top-0 h-3 w-px bg-line-control" style={{ left: `${at(0)}%` }} />}
      {ticks.filter((t) => finite(t.value)).map((t) => (
        <span key={t.value} title={t.label} className="absolute top-0 h-3 w-px bg-line-control" style={{ left: `${at(t.value)}%` }} />
      ))}
      {ci && finite(ci[0]) && finite(ci[1]) && (
        <span
          data-part="whisker"
          className="absolute top-1/2 h-1 -translate-y-1/2 rounded-full opacity-45"
          style={{ left: `${at(ci[0])}%`, width: `${Math.max(0.5, at(ci[1]) - at(ci[0]))}%`, background: fill }}
        />
      )}
      {finite(value) && (
        <span
          data-part="dot"
          className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface"
          style={{ left: `${at(value)}%`, background: fill }}
        />
      )}
    </div>
  );
}

/** A value, its interval in smaller text, and the bar under them (the usual table cell). */
export function IntervalCell({
  value,
  interval,
  bar,
  note,
  className,
}: {
  value: ReactNode;
  interval?: ReactNode;
  bar?: ReactNode;
  note?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-end gap-1", className)}>
      <span className="whitespace-nowrap font-mono tabular-nums text-fg">{value}</span>
      {interval && <span className="whitespace-nowrap font-mono text-caption tabular-nums text-muted">{interval}</span>}
      {bar && <div className="w-24">{bar}</div>}
      {note}
    </div>
  );
}
